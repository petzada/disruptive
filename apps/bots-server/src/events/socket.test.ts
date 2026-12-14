import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { decodeEventServerFrame, EventCursor } from "../../../../packages/contracts/src/bots/events.ts";
import type { SqlClient } from "../db/client.ts";
import { startServer } from "../server.ts";
import {
  call,
  captureLogs,
  EVIL_ORIGIN,
  login,
  makeDeviceApp,
  ORIGIN,
  pairDevice,
  resetDevices,
  setupDatabase,
  type TestApp,
} from "../testing/devices.ts";
import { appendEvent } from "./log.ts";
import { CLOSE_UNAUTHORIZED, createEventSocket, type EventSocketData, parseAuthFrame } from "./socket.ts";

// WebSocket real: Bun.serve numa porta livre do loopback e o cliente WebSocket do Bun.

interface Client {
  ws: WebSocket;
  frames: Array<Record<string, unknown>>;
  closed: Promise<{ code: number; reason: string }>;
  opened: Promise<void>;
  /** Espera até haver `n` quadros (ou falha no tempo). */
  waitFrames(n: number, timeoutMs?: number): Promise<Array<Record<string, unknown>>>;
}

describe("WebSocket de eventos", () => {
  let client: SqlClient;
  let app: TestApp;
  let hub: ReturnType<typeof makeDeviceApp>["hub"];
  let server: Server<EventSocketData>;
  let cookie: string;
  let logs: ReturnType<typeof captureLogs>;
  let secrets: string[];
  let sockets: WebSocket[];

  beforeAll(async () => {
    ({ client } = await setupDatabase());
  }, 60_000);
  afterAll(async () => {
    await client.close();
  });

  beforeEach(async () => {
    await resetDevices(client);
    logs = captureLogs();
    ({ app, hub } = makeDeviceApp(client));
    const events = createEventSocket({ client, hub, webOrigin: ORIGIN, authTimeoutMs: 300 });
    server = startServer({ app, events, port: 0, hostname: "127.0.0.1" });
    cookie = await login(app);
    secrets = [cookie.split("=")[1] ?? ""];
    sockets = [];
  });
  afterEach(async () => {
    for (const ws of sockets) ws.close();
    await server.stop(true);
    logs.restore();
    const all = logs.lines.join("\n");
    for (const secret of secrets) if (secret.length > 0) expect(all).not.toContain(secret);
    expect(all).not.toContain("127.0.0.1");
  });

  async function pair(label = "Notebook de teste") {
    const device = await pairDevice(app, cookie, label);
    secrets.push(device.token);
    return device;
  }

  async function ticketFor(token: string): Promise<string> {
    const res = await call(app, "POST", "/api/v1/events/tickets", { bearer: token });
    if (res.status !== 201) throw new Error(`ticket ${res.status}`);
    const { ticket } = (await res.json()) as { ticket: string };
    secrets.push(ticket);
    return ticket;
  }

  function connect(headers: Record<string, string> = {}): Client {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/api/v1/events`, { headers } as unknown as string[]);
    sockets.push(ws);
    const frames: Array<Record<string, unknown>> = [];
    const listeners = new Set<() => void>();
    ws.addEventListener("message", (event) => {
      frames.push(JSON.parse(String(event.data)) as Record<string, unknown>);
      for (const listener of listeners) listener();
    });
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason }));
    });
    const opened = new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("ws error")));
    });
    return {
      ws,
      frames,
      closed,
      opened,
      waitFrames: (n, timeoutMs = 2000) =>
        new Promise((resolve, reject) => {
          const check = () => {
            if (frames.length >= n) {
              listeners.delete(check);
              clearTimeout(timer);
              resolve(frames);
            }
          };
          const timer = setTimeout(() => {
            listeners.delete(check);
            reject(new Error(`esperava ${n} quadros, chegaram ${frames.length}`));
          }, timeoutMs);
          listeners.add(check);
          check();
        }),
    };
  }

  async function open(token: string, afterSeq?: number): Promise<Client> {
    const ticket = await ticketFor(token);
    const c = connect();
    await c.opened;
    c.ws.send(JSON.stringify(afterSeq === undefined ? { type: "auth", ticket } : { type: "auth", ticket, afterSeq }));
    return c;
  }

  const revoke = (deviceId: string) => call(app, "DELETE", `/api/v1/devices/${deviceId}`, { cookie, origin: ORIGIN });

  test("sem cursor: resync.required com o ponto atual, depois eventos em ordem no envelope v1", async () => {
    const a = await pair("Notebook A");
    const b = await pair("Notebook B");
    const c = await pair("Notebook C");
    expect((await revoke(c.deviceId)).status).toBe(204);

    const live = await open(a.token);
    const [resync] = await live.waitFrames(1);
    expect(resync).toEqual({ v: 1, type: "resync.required", data: { throughSeq: 1 } });

    expect((await revoke(b.deviceId)).status).toBe(204);
    const frames = await live.waitFrames(2);
    const event = frames[1] ?? {};
    expect(event).toEqual({
      v: 1,
      eventId: expect.any(String),
      seq: 2,
      type: "device.revoked",
      at: expect.any(String),
      data: { deviceId: b.deviceId },
    });
    // O contrato decodifica os dois quadros, e o cursor do cliente aplica o evento.
    const cursor = new EventCursor();
    expect(cursor.step(decodeEventServerFrame(resync)).kind).toBe("resync");
    expect(cursor.step(decodeEventServerFrame(event)).kind).toBe("apply");
    expect(cursor.step(decodeEventServerFrame(event)).kind).toBe("duplicate");
    expect(cursor.afterSeq).toBe(2);
  });

  test("reconexão com afterSeq repete só o que faltou; cursor à frente ou podado pede resync", async () => {
    const a = await pair("Notebook A");
    const ws = (await client.query<{ workspace_id: string }>("SELECT workspace_id FROM device LIMIT 1"))[0]
      ?.workspace_id as string;
    for (let i = 0; i < 4; i++) {
      await client.transaction((tx) => appendEvent(tx, ws, "connection.changed", { provider: `p${i}`, state: "ok" }));
    }

    const replay = await open(a.token, 2);
    const frames = await replay.waitFrames(2);
    expect(frames.map((f) => f.seq)).toEqual([3, 4]);
    await Bun.sleep(50);
    expect(replay.frames).toHaveLength(2);

    const ahead = await open(a.token, 9);
    expect((await ahead.waitFrames(1))[0]).toEqual({ v: 1, type: "resync.required", data: { throughSeq: 4 } });

    const upToDate = await open(a.token, 4);
    await Bun.sleep(50);
    expect(upToDate.frames).toHaveLength(0);

    // Poda: o evento 2 sumiu, então quem parou no 1 recarrega.
    await client.query("DELETE FROM workspace_event WHERE seq <= 2");
    const stale = await open(a.token, 1);
    expect((await stale.waitFrames(1))[0]).toEqual({ v: 1, type: "resync.required", data: { throughSeq: 4 } });
    const fine = await open(a.token, 2);
    expect((await fine.waitFrames(2)).map((f) => f.seq)).toEqual([3, 4]);
  });

  test("nenhum evento antes da autenticação, e sem primeiro quadro em tempo fecha com 4401", async () => {
    const a = await pair("Notebook A");
    const b = await pair("Notebook B");
    const silent = connect();
    await silent.opened;
    expect((await revoke(b.deviceId)).status).toBe(204);
    const closed = await silent.closed;
    expect(closed.code).toBe(CLOSE_UNAUTHORIZED);
    expect(silent.frames).toHaveLength(0);
    // Mesmo autenticado depois, outro canal recebe o evento normalmente.
    const live = await open(a.token, 0);
    expect((await live.waitFrames(1))[0]?.type).toBe("device.revoked");
  });

  test("ticket inválido, repetido, vencido ou quadro fora do contrato fecham com 4401", async () => {
    const a = await pair();
    const bad = connect();
    await bad.opened;
    bad.ws.send(JSON.stringify({ type: "auth", ticket: "A".repeat(43) }));
    expect((await bad.closed).code).toBe(CLOSE_UNAUTHORIZED);

    const ticket = await ticketFor(a.token);
    const first = connect();
    await first.opened;
    first.ws.send(JSON.stringify({ type: "auth", ticket, afterSeq: 0 }));
    await Bun.sleep(100);
    expect(first.ws.readyState).toBe(WebSocket.OPEN);
    const reuse = connect();
    await reuse.opened;
    reuse.ws.send(JSON.stringify({ type: "auth", ticket }));
    expect((await reuse.closed).code).toBe(CLOSE_UNAUTHORIZED);

    const expired = await ticketFor(a.token);
    await client.query(
      "UPDATE event_ticket SET created_at = now() - interval '1 minute', expires_at = now() - interval '1 second' WHERE consumed_at IS NULL",
    );
    const late = connect();
    await late.opened;
    late.ws.send(JSON.stringify({ type: "auth", ticket: expired }));
    expect((await late.closed).code).toBe(CLOSE_UNAUTHORIZED);

    const other = await ticketFor(a.token);
    const wrongShape = connect();
    await wrongShape.opened;
    wrongShape.ws.send(JSON.stringify({ type: "auth", ticket: other, afterSeq: -1 }));
    expect((await wrongShape.closed).code).toBe(CLOSE_UNAUTHORIZED);
  });

  test("corrida: o mesmo ticket em dois canais simultâneos autentica só um", async () => {
    const a = await pair();
    const ticket = await ticketFor(a.token);
    const one = connect();
    const two = connect();
    await Promise.all([one.opened, two.opened]);
    one.ws.send(JSON.stringify({ type: "auth", ticket, afterSeq: 0 }));
    two.ws.send(JSON.stringify({ type: "auth", ticket, afterSeq: 0 }));
    const winner = await Promise.race([
      one.closed.then(() => "two"),
      two.closed.then(() => "one"),
      Bun.sleep(2000).then(() => "nenhum"),
    ]);
    expect(winner === "one" || winner === "two").toBe(true);
    await Bun.sleep(50);
    expect(hub.count(a.deviceId)).toBe(1);
  });

  test("revogar fecha na hora o canal aberto do dispositivo com 4401 e não toca nos outros", async () => {
    const a = await pair("Notebook A");
    const b = await pair("Notebook B");
    const ca = await open(a.token, 0);
    const cb = await open(b.token, 0);
    await Bun.sleep(100);
    expect(hub.count(a.deviceId)).toBe(1);
    // Ticket emitido antes da revogação também morre.
    const pending = await ticketFor(a.token);

    expect((await revoke(a.deviceId)).status).toBe(204);
    const closed = await ca.closed;
    expect(closed.code).toBe(CLOSE_UNAUTHORIZED);
    expect(ca.frames.filter((f) => f.type === "device.revoked")).toHaveLength(0);
    expect(hub.count(a.deviceId)).toBe(0);

    const late = connect();
    await late.opened;
    late.ws.send(JSON.stringify({ type: "auth", ticket: pending }));
    expect((await late.closed).code).toBe(CLOSE_UNAUTHORIZED);

    // B segue aberto e recebe o aviso.
    const frames = await cb.waitFrames(1);
    expect(frames[0]).toEqual(expect.objectContaining({ type: "device.revoked", data: { deviceId: a.deviceId } }));
    expect(cb.ws.readyState).toBe(WebSocket.OPEN);
  });

  test("um dispositivo que se revoga perde o próprio canal", async () => {
    const a = await pair();
    const ca = await open(a.token, 0);
    await Bun.sleep(100);
    expect((await call(app, "DELETE", `/api/v1/devices/${a.deviceId}`, { bearer: a.token })).status).toBe(204);
    expect((await ca.closed).code).toBe(CLOSE_UNAUTHORIZED);
  });

  test("upgrade de navegador de outra origem é recusado; mesma origem e nativo passam", async () => {
    const a = await pair();
    const res = await fetch(`http://127.0.0.1:${server.port}/api/v1/events`, {
      headers: {
        Origin: EVIL_ORIGIN,
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("forbidden");

    const browser = connect({ Origin: ORIGIN });
    await browser.opened;
    browser.ws.send(JSON.stringify({ type: "auth", ticket: await ticketFor(a.token), afterSeq: 0 }));
    await Bun.sleep(100);
    expect(browser.ws.readyState).toBe(WebSocket.OPEN);

    // GET comum (sem upgrade) no caminho dos eventos não abre nada.
    expect((await fetch(`http://127.0.0.1:${server.port}/api/v1/events`)).status).toBe(404);
  });
});

describe("quadro de autenticação", () => {
  test("aceita só {type:'auth', ticket, afterSeq?} com afterSeq inteiro seguro e não negativo", () => {
    expect(parseAuthFrame(JSON.stringify({ type: "auth", ticket: "t" }))).toEqual({ ticket: "t" });
    expect(parseAuthFrame(JSON.stringify({ type: "auth", ticket: "t", afterSeq: 0 }))).toEqual({
      ticket: "t",
      afterSeq: 0,
    });
    for (const bad of [
      "{",
      "[]",
      JSON.stringify({ type: "hello", ticket: "t" }),
      JSON.stringify({ type: "auth" }),
      JSON.stringify({ type: "auth", ticket: 1 }),
      JSON.stringify({ type: "auth", ticket: "t", afterSeq: 1.5 }),
      JSON.stringify({ type: "auth", ticket: "t", afterSeq: "1" }),
      JSON.stringify({ type: "auth", ticket: "t", afterSeq: 2 ** 60 }),
      JSON.stringify({ type: "auth", ticket: "t", extra: 1 }),
      "x".repeat(5000),
    ]) {
      expect(parseAuthFrame(bad)).toBeNull();
    }
    expect(parseAuthFrame(Buffer.from("{}"))).toBeNull();
  });
});
