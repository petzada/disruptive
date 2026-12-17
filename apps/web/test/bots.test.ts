import { afterEach, describe, expect, test } from "bun:test";

import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const { normalizeCode, normalizeOrigin, parsePairingText, formatCode } = await import("../src/lib/bots/input.ts");
const { createBotsController } = await import("../src/lib/bots/store.ts");
const { nativeBots, toBotsError } = await import("../src/lib/bots/native.ts");
const { fakeNative, mountDevices, ORIGIN, OTHER_ID, SELF_ID } = await import("./fixtures/devices.tsx");

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
});

const bodyText = () => document.body.textContent ?? "";
const button = (text: string) => {
  const found = Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.trim() === text);
  if (found === undefined) throw new Error(`missing button "${text}"`);
  return found;
};
const field = (id: string) => {
  const found = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[id^="${id}"]`);
  if (found === null) throw new Error(`missing field ${id}`);
  return found;
};
const type = (id: string, value: string) => {
  const input = field(id);
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
};
const submit = () => {
  const form = document.querySelector("form");
  form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
};

describe("o que a pessoa digita para conectar", () => {
  test("endereço: só a origem HTTPS exata, host sem esquema ganha https", () => {
    expect(normalizeOrigin("bots.example.ts.net")).toBe(ORIGIN);
    expect(normalizeOrigin(" https://bots.example.ts.net/ ")).toBe(ORIGIN);
    expect(normalizeOrigin("https://bots.example.ts.net:8443")).toBe("https://bots.example.ts.net:8443");
    expect(normalizeOrigin("http://bots.example.ts.net")).toBeNull();
    expect(normalizeOrigin("https://bots.example.ts.net/api")).toBeNull();
    expect(normalizeOrigin("https://bots.example.ts.net/?x=1")).toBeNull();
    expect(normalizeOrigin("https://bots.example.ts.net#x")).toBeNull();
    expect(normalizeOrigin("https://user:pass@bots.example.ts.net")).toBeNull();
    expect(normalizeOrigin("javascript:alert(1)")).toBeNull();
    expect(normalizeOrigin("")).toBeNull();
  });

  test("código: oito dígitos, com espaço ou hífen", () => {
    expect(normalizeCode("1234 5678")).toBe("12345678");
    expect(normalizeCode("1234-5678")).toBe("12345678");
    expect(normalizeCode("1234567")).toBeNull();
    expect(normalizeCode("abcd5678")).toBeNull();
    expect(formatCode("12345678")).toBe("1234 5678");
  });

  test("QR: só o conteúdo do contrato, sem campo a mais nem origem insegura", () => {
    expect(parsePairingText(JSON.stringify({ version: 1, origin: ORIGIN, code: "12345678" }))).toEqual({
      origin: ORIGIN,
      code: "12345678",
    });
    expect(parsePairingText(JSON.stringify({ version: 1, origin: ORIGIN, code: "12345678", token: "x" }))).toBeNull();
    expect(parsePairingText(JSON.stringify({ version: 1, origin: "http://evil.test", code: "12345678" }))).toBeNull();
    expect(parsePairingText(JSON.stringify({ version: 2, origin: ORIGIN, code: "12345678" }))).toBeNull();
    expect(parsePairingText("não é json")).toBeNull();
  });

  test("QR como link do PWA (#351): o desktop lê origem e código do link", () => {
    expect(parsePairingText(` ${ORIGIN}/bots/#pair=12345678 `)).toEqual({ origin: ORIGIN, code: "12345678" });
    expect(parsePairingText("http://bots.example.ts.net/bots/#pair=12345678")).toBeNull();
    expect(parsePairingText(`${ORIGIN}/bots/?pair=12345678`)).toBeNull();
    expect(parsePairingText(`${ORIGIN}/outro/#pair=12345678`)).toBeNull();
  });
});

describe("ponte nativa", () => {
  test("erro fora do contrato vira protocol; o resto passa com o código", () => {
    expect(toBotsError({ code: "expired" })).toEqual({ code: "expired" });
    expect(toBotsError({ code: "rate_limited", retryAfterMs: 2000 })).toEqual({
      code: "rate_limited",
      retryAfterMs: 2000,
    });
    expect(toBotsError({ code: "segredo-vazado" })).toEqual({ code: "protocol" });
    expect(toBotsError(new Error("Bearer abc"))).toEqual({ code: "protocol" });
  });

  test("o webview só manda origem, código e nome; nunca recebe nem envia token", async () => {
    const invoked: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const bots = nativeBots(async () => ({
      invoke: async <T>(command: string, args?: Record<string, unknown>) => {
        invoked.push(args === undefined ? { command } : { command, args });
        if (command === "bots_devices") return { items: [], nextCursor: null } as T;
        return { paired: true, origin: ORIGIN, deviceId: SELF_ID, link: { state: "connecting" } } as T;
      },
      listen: async () => () => {},
    }));
    const status = await bots.pair({ origin: ORIGIN, code: "12345678", label: "PC" });
    expect(Object.keys(status).sort()).toEqual(["deviceId", "link", "origin", "paired"]);
    await bots.devices();
    expect(invoked).toEqual([
      { command: "bots_pair", args: { origin: ORIGIN, code: "12345678", label: "PC" } },
      { command: "bots_devices", args: {} },
    ]);
    expect(JSON.stringify(invoked)).not.toMatch(/token|authorization|bearer/i);
  });

  test("lista de dispositivos fora do contrato é recusada", async () => {
    const bots = nativeBots(async () => ({
      invoke: async <T>() => ({ items: [{ id: 1 }], nextCursor: null }) as T,
      listen: async () => () => {},
    }));
    await expect(bots.devices()).rejects.toEqual({ code: "protocol" });
  });
});

describe("controlador da ligação com a VPS", () => {
  test("fora do desktop fica indisponível, sem chamar nada", async () => {
    const controller = createBotsController(undefined);
    await controller.start();
    flush();
    expect(controller.state.status).toBe("unavailable");
  });

  test("reabrir com pareamento liga o canal; VPS fora não derruba nada", async () => {
    const fake = fakeNative({ paired: true, link: { state: "offline", retryInMs: 4000 } });
    const controller = createBotsController(fake.native);
    await controller.start();
    flush();
    expect(controller.state.status).toBe("paired");
    expect(controller.state.origin).toBe(ORIGIN);
    expect(controller.state.link).toEqual({ state: "offline", retryInMs: 4000 });
    expect(fake.calls.map((call) => call.command)).toEqual(["status", "connect"]);
    fake.pushLink({ state: "online" });
    flush();
    expect(controller.state.link).toEqual({ state: "online" });
    controller.dispose();
    expect(fake.listeners()).toBe(0);
  });

  test("revogação pela VPS volta à tela de conexão e marca revogado", async () => {
    const fake = fakeNative({ paired: true });
    const controller = createBotsController(fake.native);
    await controller.start();
    flush();
    await controller.loadDevices();
    flush();
    expect(controller.state.devices).toHaveLength(2);
    fake.pushLink({ state: "revoked" });
    flush();
    expect(controller.state.status).toBe("unpaired");
    expect(controller.state.revoked).toBe(true);
    expect(controller.state.devices).toHaveLength(0);
    expect(controller.state.origin).toBeUndefined();
  });

  test("device.revoked de outro aparelho tira só ele da lista; quadro fora do contrato é ignorado", async () => {
    const fake = fakeNative({ paired: true });
    const controller = createBotsController(fake.native);
    await controller.start();
    flush();
    await controller.loadDevices();
    flush();
    fake.pushEvent({ v: 1, type: "device.revoked", data: { deviceId: OTHER_ID } });
    flush();
    expect(controller.state.devices).toHaveLength(2);
    fake.pushEvent({
      v: 1,
      eventId: "e1",
      seq: 1,
      type: "device.revoked",
      at: new Date().toISOString(),
      data: { deviceId: OTHER_ID },
    });
    flush();
    expect(controller.state.devices.map((device) => device.id)).toEqual([SELF_ID]);
  });

  test("desconectar com a VPS fora avisa que a revogação não foi confirmada", async () => {
    const fake = fakeNative({ paired: true });
    fake.native.unpairResult = { remoteRevoked: false };
    const controller = createBotsController(fake.native);
    await controller.start();
    flush();
    await controller.unpair();
    flush();
    expect(controller.state.status).toBe("unpaired");
    expect(controller.state.remoteUnconfirmed).toBe(true);
    expect(controller.state.revoked).toBe(false);
  });

  const revokedFrame = (deviceId: string, seq: number) => ({
    v: 1,
    eventId: `e${seq}`,
    seq,
    type: "device.revoked",
    at: new Date().toISOString(),
    data: { deviceId },
  });
  const flushAll = async () => {
    await settle();
    flush();
  };

  test("resync.required recarrega a lista sem trazer de volta quem foi revogado no meio", async () => {
    const fake = fakeNative({ paired: true });
    const controller = createBotsController(fake.native);
    await controller.start();
    await controller.loadDevices();
    flush();
    fake.native.holdDevices = true;
    fake.pushEvent({ v: 1, type: "resync.required", data: { throughSeq: 40 } });
    flush();
    expect(fake.held()).toBe(1);
    // Revogado enquanto a recarga estava no ar; a resposta ainda o traz.
    fake.pushEvent(revokedFrame(OTHER_ID, 41));
    fake.answer();
    await flushAll();
    expect(controller.state.devices.map((device) => device.id)).toEqual([SELF_ID]);
    expect(controller.state.devicesStatus).toBe("ready");
  });

  test("resync sem a lista aberta não chama a VPS", async () => {
    const fake = fakeNative({ paired: true });
    const controller = createBotsController(fake.native);
    await controller.start();
    fake.pushEvent({ v: 1, type: "resync.required", data: { throughSeq: 1 } });
    await flushAll();
    expect(fake.calls.some((call) => call.command === "devices")).toBe(false);
  });

  test("a VPS voltar com a ADE aberta recarrega a lista", async () => {
    const fake = fakeNative({ paired: true });
    const controller = createBotsController(fake.native);
    await controller.start();
    await controller.loadDevices();
    flush();
    fake.pushLink({ state: "offline", retryInMs: 2000 });
    flush();
    const before = fake.calls.filter((call) => call.command === "devices").length;
    fake.pushLink({ state: "online" });
    await flushAll();
    expect(fake.calls.filter((call) => call.command === "devices").length).toBe(before + 1);
  });

  test("resposta atrasada depois de desconectar não recoloca aparelhos", async () => {
    const fake = fakeNative({ paired: true });
    const controller = createBotsController(fake.native);
    await controller.start();
    fake.native.holdDevices = true;
    void controller.loadDevices();
    flush();
    await controller.unpair();
    flush();
    fake.answer();
    await flushAll();
    expect(controller.state.status).toBe("unpaired");
    expect(controller.state.devices).toHaveLength(0);
    expect(controller.state.devicesStatus).toBe("idle");
  });

  test("resposta atrasada do pareamento anterior não entra no novo", async () => {
    const fake = fakeNative({ paired: true });
    const controller = createBotsController(fake.native);
    await controller.start();
    fake.native.holdDevices = true;
    void controller.loadDevices();
    flush();
    fake.pushLink({ state: "revoked" });
    flush();
    await controller.pair({ origin: ORIGIN, code: "12345678", label: "PC" });
    flush();
    expect(fake.held()).toBe(2);
    // A resposta nova chega primeiro; a antiga, com outro aparelho, chega depois e é descartada.
    fake.answer({ items: [{ id: SELF_ID, label: "Este PC", kind: "desktop" }], nextCursor: null }, 1);
    await flushAll();
    fake.answer();
    await flushAll();
    expect(controller.state.devices.map((device) => device.id)).toEqual([SELF_ID]);
  });

  test("revogar um aparelho durante a carga não o traz de volta", async () => {
    const fake = fakeNative({ paired: true });
    const controller = createBotsController(fake.native);
    await controller.start();
    fake.native.holdDevices = true;
    void controller.loadDevices();
    flush();
    expect(await controller.revoke(OTHER_ID)).toBeUndefined();
    fake.answer();
    await flushAll();
    expect(controller.state.devices.map((device) => device.id)).toEqual([SELF_ID]);
  });

  test("falha ao ler o cofre vira estado de falha, sem lançar", async () => {
    const controller = createBotsController(fakeNative({ failStatus: true }).native);
    await controller.start();
    flush();
    expect(controller.state.status).toBe("failed");
  });
});

describe("Ajustes › Dispositivos", () => {
  test("sem pareamento: formulário; o código só sai depois de confirmar a origem exata", async () => {
    const fake = fakeNative();
    const mounted = mountDevices(fake.native);
    unmount = mounted.unmount;
    await mounted.ready;
    await settle();
    const controller = mounted.controller;
    await settle();
    expect(bodyText()).toContain("Conectar à VPS");

    type("dev-origin", "bots.example.ts.net");
    type("dev-code", "1234 5678");
    submit();
    await settle();
    expect(document.querySelector('[data-testid="confirm-origin"]')?.textContent).toBe(ORIGIN);
    expect(fake.calls.some((call) => call.command === "pair")).toBe(false);

    button("Conectar").click();
    await waitFor(() => controller.state.status === "paired");
    const pair = fake.calls.find((call) => call.command === "pair");
    expect(pair?.args).toEqual({ origin: ORIGIN, code: "12345678", label: "Computador com Windows" });
    await waitFor(() => bodyText().includes("Aparelhos pareados"));
  });

  test("endereço http ou código curto mostram erro e não chegam ao nativo", async () => {
    const fake = fakeNative();
    const mounted = mountDevices(fake.native);
    unmount = mounted.unmount;
    await mounted.ready;
    await settle();
    await settle();
    type("dev-origin", "http://bots.example.ts.net");
    type("dev-code", "123");
    submit();
    await settle();
    expect(bodyText()).toContain("Use um endereço HTTPS");
    expect(bodyText()).toContain("O código tem oito dígitos.");
    expect(document.querySelector('[data-testid="confirm-origin"]')).toBeNull();
    expect(fake.calls.some((call) => call.command === "pair")).toBe(false);
  });

  test("colar o QR preenche endereço e código, e ainda pede confirmação", async () => {
    const fake = fakeNative();
    const mounted = mountDevices(fake.native);
    unmount = mounted.unmount;
    await mounted.ready;
    await settle();
    await settle();
    type("dev-qr", JSON.stringify({ version: 1, origin: ORIGIN, code: "87654321" }));
    await settle();
    expect(field("dev-origin").value).toBe(ORIGIN);
    expect(field("dev-code").value).toBe("8765 4321");
    submit();
    await settle();
    expect(document.querySelector('[data-testid="confirm-origin"]')?.textContent).toBe(ORIGIN);
    expect(fake.calls.some((call) => call.command === "pair")).toBe(false);
  });

  test("código vencido some do campo e explica o que fazer", async () => {
    const fake = fakeNative();
    fake.native.pairResult = { code: "expired" };
    const mounted = mountDevices(fake.native);
    unmount = mounted.unmount;
    await mounted.ready;
    await settle();
    const controller = mounted.controller;
    await settle();
    type("dev-origin", ORIGIN);
    type("dev-code", "12345678");
    submit();
    await settle();
    button("Conectar").click();
    await waitFor(() => bodyText().includes("O código venceu."));
    expect(field("dev-code").value).toBe("");
    expect(controller.state.status).toBe("unpaired");
  });

  test("pareado: lista com Tirar acesso só para os outros; revogado volta ao formulário com aviso", async () => {
    const fake = fakeNative({ paired: true });
    const mounted = mountDevices(fake.native);
    unmount = mounted.unmount;
    await mounted.ready;
    await settle();
    await waitFor(() => bodyText().includes("Celular"));
    expect(bodyText()).toContain(ORIGIN);
    expect(bodyText()).toContain("este computador");
    const revokes = Array.from(document.querySelectorAll("button")).filter(
      (item) => item.textContent?.trim() === "Tirar acesso",
    );
    expect(revokes).toHaveLength(1);
    expect(revokes[0]?.getAttribute("aria-label")).toBe("Tirar acesso de Celular");

    fake.pushLink({ state: "revoked" });
    await settle();
    expect(bodyText()).toContain("O acesso deste computador foi retirado na VPS.");
    expect(bodyText()).toContain("Conectar à VPS");
  });

  test("VPS fora: avisa que a ADE segue funcionando", async () => {
    const fake = fakeNative({ paired: true, link: { state: "offline", retryInMs: 8000 } });
    const mounted = mountDevices(fake.native);
    unmount = mounted.unmount;
    await mounted.ready;
    await settle();
    await settle();
    expect(bodyText()).toContain("sem resposta, tenta de novo em 8 s");
    expect(bodyText()).toContain("a ADE segue funcionando");
  });

  test("em inglês, sem chave crua na tela", async () => {
    const mounted = mountDevices(fakeNative({ paired: true }).native, "en");
    unmount = mounted.unmount;
    await mounted.ready;
    await settle();
    await waitFor(() => bodyText().includes("Paired devices"));
    expect(bodyText()).not.toMatch(/settings\.devices|bots\.(link|errors)/);
  });
});
