import { describe, expect, test } from "bun:test";
import * as devices from "../../../../packages/contracts/src/bots/devices.ts";
import * as events from "../../../../packages/contracts/src/bots/events.ts";
import { AUTH_TIMEOUT_MS, CLOSE_UNAUTHORIZED, EVENTS_PATH } from "../events/socket.ts";
import { DEVICE_LABEL_MAX_LENGTH, normalizeDeviceLabel, PAIRING_MAX_ATTEMPTS, PAIRING_TTL_MS } from "./pairing.ts";
import { encodeDeviceCursor, LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT } from "./routes.ts";
import { EVENT_TICKET_TTL_MS } from "./store.ts";

// O servidor não importa o pacote de contratos (a imagem não leva o Effect); estes testes garantem que os dois
// lados falam a mesma coisa.
describe("contrato de dispositivos e eventos", () => {
  test("constantes iguais às do contrato", () => {
    expect(PAIRING_TTL_MS).toBe(devices.PAIRING_TTL_MS);
    expect(PAIRING_MAX_ATTEMPTS).toBe(devices.PAIRING_MAX_ATTEMPTS);
    expect(DEVICE_LABEL_MAX_LENGTH).toBe(devices.DEVICE_LABEL_MAX_LENGTH);
    expect(LIST_DEFAULT_LIMIT).toBe(devices.LIST_DEFAULT_LIMIT);
    expect(LIST_MAX_LIMIT).toBe(devices.LIST_MAX_LIMIT);
    expect(EVENT_TICKET_TTL_MS).toBe(events.EVENT_TICKET_TTL_MS);
    expect(AUTH_TIMEOUT_MS).toBe(events.EVENT_AUTH_TIMEOUT_MS);
    expect(CLOSE_UNAUTHORIZED).toBe(events.EVENT_CLOSE_UNAUTHORIZED);
    expect(EVENTS_PATH).toBe(events.EVENTS_PATH);
  });

  test("nome do dispositivo normalizado igual dos dois lados", () => {
    for (const value of ["  Notebook  ", "", "   ", "a".repeat(60), "a".repeat(61), "x\ty", 42, null, "Celular"]) {
      expect(normalizeDeviceLabel(value)).toBe(devices.normalizeDeviceLabel(value));
    }
  });

  test("respostas do servidor decodificam no schema do contrato", () => {
    const id = crypto.randomUUID();
    expect(() => devices.decodePairingCreated({ code: "01234567", expiresAt: new Date().toISOString() })).not.toThrow();
    expect(() => devices.decodePairingCreated({ code: 1234567, expiresAt: "x" })).toThrow();
    expect(() => devices.decodePairingCreated({ code: "1234567", expiresAt: "x" })).toThrow();
    expect(() => devices.decodeDeviceCreated({ deviceId: id, token: "t" })).not.toThrow();
    expect(() =>
      devices.decodeDeviceList({ items: [{ id, label: "A", kind: "pwa" }], nextCursor: encodeDeviceCursor(id) }),
    ).not.toThrow();
    expect(() => devices.decodeDeviceList({ items: [{ id, label: "A", kind: "phone" }], nextCursor: null })).toThrow();
    expect(() => devices.decodeDeviceCreateRequest({ code: "12345678", label: "A", kind: "desktop" })).not.toThrow();
    expect(() => events.decodeEventTicket({ ticket: "t", expiresAt: new Date().toISOString() })).not.toThrow();
    expect(() => events.decodeEventAuthFrame({ type: "auth", ticket: "t", afterSeq: 3 })).not.toThrow();
    expect(() => events.decodeEventAuthFrame({ type: "auth", ticket: "t", afterSeq: -1 })).toThrow();
    expect(() =>
      events.decodeEventServerFrame({ v: 1, type: "resync.required", data: { throughSeq: 0 } }),
    ).not.toThrow();
    expect(() =>
      events.decodeEventServerFrame({
        v: 1,
        eventId: id,
        seq: 1,
        type: "device.revoked",
        at: new Date().toISOString(),
        data: { deviceId: id },
      }),
    ).not.toThrow();
    expect(() =>
      events.decodeEventServerFrame({ v: 1, eventId: id, seq: 1, type: "device.revoked", at: "x", data: {} }),
    ).toThrow();
    expect(() =>
      events.decodeEventServerFrame({
        v: 2,
        eventId: id,
        seq: 1,
        type: "device.revoked",
        at: "x",
        data: { deviceId: id },
      }),
    ).toThrow();
  });

  test("QR local {version:1, origin, code}: só origem HTTPS canônica e código de oito dígitos", () => {
    const text = devices.encodePairingQr("https://bots.exemplo.test", "00123456");
    expect(JSON.parse(text)).toEqual({ version: 1, origin: "https://bots.exemplo.test", code: "00123456" });
    expect(devices.decodePairingQr(text)).toEqual({
      version: 1,
      origin: "https://bots.exemplo.test",
      code: "00123456",
    });
    expect(() => devices.encodePairingQr("http://bots.exemplo.test", "00123456")).toThrow();
    expect(() => devices.encodePairingQr("https://bots.exemplo.test/caminho", "00123456")).toThrow();
    expect(() => devices.encodePairingQr("https://bots.exemplo.test", "123")).toThrow();
    for (const bad of [
      "nada",
      JSON.stringify({ version: 2, origin: "https://bots.exemplo.test", code: "00123456" }),
      JSON.stringify({ version: 1, origin: "https://usuario:senha@bots.exemplo.test", code: "00123456" }),
      JSON.stringify({ version: 1, origin: "https://bots.exemplo.test", code: "00123456", token: "x" }),
      JSON.stringify({ version: 1, origin: "javascript:alert(1)", code: "00123456" }),
      "x".repeat(600),
    ]) {
      expect(devices.decodePairingQr(bad)).toBeNull();
    }
  });

  test("QR como link do PWA (#351): fragmento com o código, leitores aceitam também o JSON antigo", () => {
    const link = devices.encodePairingLink("https://bots.exemplo.test", "00123456");
    expect(link).toBe("https://bots.exemplo.test/bots/#pair=00123456");
    expect(devices.decodePairingLink(link)).toEqual({ origin: "https://bots.exemplo.test", code: "00123456" });
    expect(devices.decodePairingText(link)).toEqual({ origin: "https://bots.exemplo.test", code: "00123456" });
    expect(devices.decodePairingText("https://bots.exemplo.test:8443/bots#pair=00123456")).toEqual({
      origin: "https://bots.exemplo.test:8443",
      code: "00123456",
    });
    expect(devices.decodePairingText(devices.encodePairingQr("https://bots.exemplo.test", "00123456"))).toEqual({
      origin: "https://bots.exemplo.test",
      code: "00123456",
    });
    expect(() => devices.encodePairingLink("http://bots.exemplo.test", "00123456")).toThrow();
    expect(() => devices.encodePairingLink("https://bots.exemplo.test", "123")).toThrow();
    for (const bad of [
      "http://bots.exemplo.test/bots/#pair=00123456",
      "https://usuario:senha@bots.exemplo.test/bots/#pair=00123456",
      "https://bots.exemplo.test/#pair=00123456",
      "https://bots.exemplo.test/bots/dm/x#pair=00123456",
      "https://bots.exemplo.test/bots/?pair=00123456",
      "https://bots.exemplo.test/bots/?x=1#pair=00123456",
      "https://bots.exemplo.test/bots/#pair=0012345",
      "https://bots.exemplo.test/bots/#pair=00123456&token=x",
      "https://bots.exemplo.test/bots/",
      "javascript:alert(1)//#pair=00123456",
      `https://bots.exemplo.test/bots/#pair=00123456${"x".repeat(600)}`,
    ]) {
      expect(devices.decodePairingText(bad)).toBeNull();
    }
    expect(devices.pairingCodeFromFragment("#pair=00123456")).toBe("00123456");
    expect(devices.pairingCodeFromFragment("#pair=abc")).toBeNull();
    expect(devices.pairingCodeFromFragment("")).toBeNull();
  });

  test("reconexão espera de 1 a 30 s, crescendo, com variação", () => {
    expect(events.reconnectDelayMs(1, () => 0)).toBe(1000);
    expect(events.reconnectDelayMs(2, () => 0)).toBe(2000);
    expect(events.reconnectDelayMs(5, () => 0)).toBe(16_000);
    expect(events.reconnectDelayMs(6, () => 0)).toBe(30_000);
    expect(events.reconnectDelayMs(1000, () => 0)).toBe(30_000);
    for (let attempt = 1; attempt < 50; attempt++) {
      const delay = events.reconnectDelayMs(attempt, () => 0.999);
      expect(delay).toBeGreaterThanOrEqual(1000);
      expect(delay).toBeLessThanOrEqual(30_000);
    }
  });

  test("cursor do cliente descarta repetidos e acusa lacuna", () => {
    const at = new Date().toISOString();
    const frame = (seq: number, eventId = `e${seq}`) =>
      events.decodeEventServerFrame({ v: 1, eventId, seq, type: "device.revoked", at, data: { deviceId: "d" } });
    const cursor = new events.EventCursor(1);
    expect(cursor.step(frame(2)).kind).toBe("apply");
    expect(cursor.step(frame(2)).kind).toBe("duplicate");
    expect(cursor.step(frame(1)).kind).toBe("duplicate");
    expect(cursor.step(frame(4))).toEqual({ kind: "gap", expectedSeq: 3 });
    expect(cursor.afterSeq).toBe(2);
    expect(
      cursor.step(events.decodeEventServerFrame({ v: 1, type: "resync.required", data: { throughSeq: 9 } })),
    ).toEqual({
      kind: "resync",
      throughSeq: 9,
    });
    expect(cursor.step(frame(10)).kind).toBe("apply");
  });
});
