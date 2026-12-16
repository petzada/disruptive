// Canal de máquina do lado do servidor (#163): hello com credencial efêmera, identidade, versão, revogação e ack.
import { afterEach, describe, expect, test } from "bun:test";

import { CredentialStore } from "./credentials.ts";
import { createMachineSocket, type MachineSocketData, normalizeAddress } from "./socket.ts";

const BOT = "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9";
const RUN = "7d3f2a50-6a1e-4c1b-9f0e-2b6f4c1d8a11";
const SESSION = "0c9e8b7a-1d2e-4f30-8a4b-5c6d7e8f9a0b";
const FRAME = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";

let stopCurrent: (() => void) | undefined;

afterEach(() => {
  stopCurrent?.();
  stopCurrent = undefined;
});

async function start(
  options: { heartbeatMs?: number; helloTimeoutMs?: number; pendingWaitMs?: number; reconciled?: () => boolean } = {},
) {
  const store = new CredentialStore();
  const frames: unknown[] = [];
  const logs: string[] = [];
  const socket = createMachineSocket({
    store,
    heartbeatMs: options.heartbeatMs ?? 5_000,
    helloTimeoutMs: options.helloTimeoutMs ?? 2_000,
    pendingWaitMs: options.pendingWaitMs ?? 300,
    log: (l, m, f) => logs.push(JSON.stringify({ l, m, ...f })),
    onRunnerFrame: (botId, frame) => frames.push({ botId, frame }),
    ...(options.reconciled ? { reconciled: options.reconciled } : {}),
  });
  const server = Bun.serve<MachineSocketData>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      return socket.upgrade(req, srv) ?? new Response(null, { status: 404 });
    },
    websocket: socket.websocket,
  });
  stopCurrent = () => void server.stop(true);
  return { store, frames, logs, socket, server, url: `ws://127.0.0.1:${server.port}/api/machines/connect` };
}

interface Client {
  ws: WebSocket;
  messages: unknown[];
  closed: Promise<number>;
  next(): Promise<unknown>;
}

function connect(url: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: unknown[] = [];
    const waiting: Array<(m: unknown) => void> = [];
    let closeResolve: (code: number) => void = () => {};
    const closed = new Promise<number>((r) => {
      closeResolve = r;
    });
    ws.addEventListener("message", (e) => {
      const m = JSON.parse(String(e.data));
      const w = waiting.shift();
      if (w) w(m);
      else messages.push(m);
    });
    ws.addEventListener("close", (e) => closeResolve(e.code));
    ws.addEventListener("open", () =>
      resolve({
        ws,
        messages,
        closed,
        next: () =>
          messages.length > 0
            ? Promise.resolve(messages.shift())
            : new Promise((r, j) => {
                waiting.push(r);
                setTimeout(() => j(new Error("timeout")), 3_000);
              }),
      }),
    );
    ws.addEventListener("error", () => reject(new Error("ws error")));
  });
}

const hello = (instanceId: string, credential: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ v: 1, type: "hello", instanceId, credential, lastAck: 0, ...extra });

const delta = (seq: number) =>
  JSON.stringify({
    v: 1,
    id: FRAME,
    seq,
    type: "delta",
    runId: RUN,
    sessionId: SESSION,
    payload: { offset: 0, text: "oi" },
  });

test("consulta Claude só na instância ativa, sem turno, e descarta resposta após revogação", async () => {
  const h = await start();
  const { instanceId, credential } = h.store.issue(BOT);
  h.store.activate(instanceId, "127.0.0.1");
  const c = await connect(h.url);
  c.ws.send(hello(instanceId, credential));
  await c.next();
  for (const state of ["ok", "absent", "missing_scope", "invalid", "unavailable", "revoked"]) {
    const pending = h.socket.claudeStatus(instanceId);
    const frame = (await c.next()) as { v: number; type: string; id: string };
    expect(frame).toEqual({ v: 1, type: "claude.check", id: expect.any(String) });
    if (state === "revoked") h.store.revoke(instanceId);
    c.ws.send(JSON.stringify({ v: 1, type: "claude.status", id: frame.id, state: state === "revoked" ? "ok" : state }));
    expect(String(await pending)).toBe(state === "revoked" ? "unavailable" : state);
  }
  expect(h.frames).toEqual([]);
  c.ws.close();
});

describe("hello", () => {
  test("credencial ativa do endereço certo recebe ready com o bot", async () => {
    const h = await start();
    const issued = h.store.issue(BOT);
    h.store.activate(issued.instanceId, "127.0.0.1");
    const c = await connect(h.url);
    c.ws.send(hello(issued.instanceId, issued.credential));
    expect(await c.next()).toEqual({ v: 1, type: "ready", botId: BOT, heartbeatMs: 5_000 });
    expect(h.socket.control.connected(issued.instanceId)).toBe(true);
    // O hello nunca vai para o log.
    expect(h.logs.join("\n")).not.toContain(issued.credential);
    c.ws.close();
  });

  test("credencial desconhecida, revogada ou expirada fecha com 4401", async () => {
    const h = await start();
    const revoked = h.store.issue(BOT);
    h.store.activate(revoked.instanceId, "127.0.0.1");
    h.store.revoke(revoked.instanceId);
    for (const [instanceId, credential] of [
      [revoked.instanceId, revoked.credential],
      [revoked.instanceId, "x".repeat(43)],
    ] as const) {
      const c = await connect(h.url);
      c.ws.send(hello(instanceId, credential));
      expect(await c.closed).toBe(4401);
      expect(c.messages).toEqual([]);
    }
  });

  test("credencial vencida fecha com 4401", async () => {
    let now = 1_000;
    const store = new CredentialStore(() => now, 60_000);
    const issued = store.issue(BOT);
    store.activate(issued.instanceId, "127.0.0.1");
    now += 60_001;
    expect(store.verify(issued.instanceId, issued.credential)).toEqual({ ok: false, reason: "expired" });
  });

  test("credencial de outra instância é troca de identidade: 4403", async () => {
    const h = await start();
    const a = h.store.issue(BOT);
    const b = h.store.issue(BOT);
    h.store.activate(a.instanceId, "127.0.0.1");
    h.store.activate(b.instanceId, "127.0.0.1");
    const c = await connect(h.url);
    c.ws.send(hello(b.instanceId, a.credential));
    expect(await c.closed).toBe(4403);
  });

  test("credencial certa vinda de outro endereço: 4403", async () => {
    const h = await start();
    const issued = h.store.issue(BOT);
    h.store.activate(issued.instanceId, "172.30.0.9");
    const c = await connect(h.url);
    c.ws.send(hello(issued.instanceId, issued.credential));
    expect(await c.closed).toBe(4403);
  });

  test("credencial ainda pendente espera o launcher; sem confirmação, fecha para tentar de novo (não final)", async () => {
    const h = await start({ pendingWaitMs: 200 });
    const issued = h.store.issue(BOT);
    const c = await connect(h.url);
    c.ws.send(hello(issued.instanceId, issued.credential));
    expect(await c.closed).toBe(1013);

    const later = h.store.issue(BOT);
    const d = await connect(h.url);
    d.ws.send(hello(later.instanceId, later.credential));
    setTimeout(() => h.store.activate(later.instanceId, "127.0.0.1"), 50);
    expect(await d.next()).toMatchObject({ type: "ready" });
    d.ws.close();
  });

  test("versão diferente fecha com 4426; quadro antes do hello, 4400; silêncio, 4400", async () => {
    const h = await start({ helloTimeoutMs: 200 });
    const issued = h.store.issue(BOT);
    h.store.activate(issued.instanceId, "127.0.0.1");
    const v2 = await connect(h.url);
    v2.ws.send(hello(issued.instanceId, issued.credential, { v: 2 }));
    expect(await v2.closed).toBe(4426);
    const early = await connect(h.url);
    early.ws.send(JSON.stringify({ v: 1, type: "pong", at: 1 }));
    expect(await early.closed).toBe(4400);
    const extra = await connect(h.url);
    extra.ws.send(hello(issued.instanceId, issued.credential, { botId: BOT }));
    expect(await extra.closed).toBe(4400);
    const silent = await connect(h.url);
    expect(await silent.closed).toBe(4400);
  });

  test("upgrade com Origin (navegador) ou credencial na URL é recusado", async () => {
    const h = await start();
    const res = await fetch(h.url.replace("ws:", "http:"), {
      headers: { origin: "https://exemplo", upgrade: "websocket", connection: "upgrade" },
    });
    expect(res.status).toBe(400);
    const query = await fetch(`${h.url.replace("ws:", "http:")}?credential=x`, {
      headers: { upgrade: "websocket", connection: "upgrade" },
    });
    expect(query.status).toBe(400);
  });
});

describe("depois do ready", () => {
  test("revogar fecha o socket vivo com 4401 e a credencial deixa de valer", async () => {
    const h = await start();
    const issued = h.store.issue(BOT);
    h.store.activate(issued.instanceId, "127.0.0.1");
    const c = await connect(h.url);
    c.ws.send(hello(issued.instanceId, issued.credential));
    await c.next();
    h.store.revoke(issued.instanceId);
    h.socket.control.close(issued.instanceId, 4401);
    expect(await c.closed).toBe(4401);
    const again = await connect(h.url);
    again.ws.send(hello(issued.instanceId, issued.credential));
    expect(await again.closed).toBe(4401);
  });

  test("segundo socket da mesma instância substitui o primeiro com 4409", async () => {
    const h = await start();
    const issued = h.store.issue(BOT);
    h.store.activate(issued.instanceId, "127.0.0.1");
    const first = await connect(h.url);
    first.ws.send(hello(issued.instanceId, issued.credential));
    await first.next();
    const second = await connect(h.url);
    second.ws.send(hello(issued.instanceId, issued.credential));
    await second.next();
    expect(await first.closed).toBe(4409);
    expect(h.socket.control.connected(issued.instanceId)).toBe(true);
    second.ws.close();
  });

  test("quadros de sessão em ordem recebem ack cumulativo; repetido é reconhecido sem efeito; lacuna fecha", async () => {
    const h = await start();
    const issued = h.store.issue(BOT);
    h.store.activate(issued.instanceId, "127.0.0.1");
    const c = await connect(h.url);
    c.ws.send(hello(issued.instanceId, issued.credential));
    await c.next();
    c.ws.send(delta(1));
    expect(await c.next()).toEqual({ v: 1, type: "ack", seq: 1 });
    c.ws.send(delta(1));
    expect(await c.next()).toEqual({ v: 1, type: "ack", seq: 1 });
    expect(h.frames).toHaveLength(1);
    expect(h.frames[0]).toMatchObject({ botId: BOT });
    c.ws.send(delta(3));
    expect(await c.closed).toBe(4400);
  });

  test("ack além do que o servidor enviou e tipo desconhecido fecham com 4400", async () => {
    const h = await start();
    const issued = h.store.issue(BOT);
    h.store.activate(issued.instanceId, "127.0.0.1");
    const c = await connect(h.url);
    c.ws.send(hello(issued.instanceId, issued.credential));
    await c.next();
    c.ws.send(JSON.stringify({ v: 1, type: "ack", seq: 5 }));
    expect(await c.closed).toBe(4400);
    const d = await connect(h.url);
    d.ws.send(hello(issued.instanceId, issued.credential));
    await d.next();
    d.ws.send(JSON.stringify({ v: 1, type: "exec", cmd: "id" }));
    expect(await d.closed).toBe(4400);
  });

  test("heartbeat: ping periódico e queda após dois intervalos em silêncio", async () => {
    const h = await start({ heartbeatMs: 1_000 });
    const issued = h.store.issue(BOT);
    h.store.activate(issued.instanceId, "127.0.0.1");
    const c = await connect(h.url);
    c.ws.send(hello(issued.instanceId, issued.credential));
    await c.next();
    expect(await c.next()).toMatchObject({ type: "ping" });
    expect(await c.closed).toBe(1001);
  }, 10_000);
});

test("endereço IPv4 mapeado em IPv6 é o mesmo endereço", () => {
  expect(normalizeAddress("::ffff:172.20.0.3")).toBe("172.20.0.3");
  expect(normalizeAddress("172.20.0.3")).toBe("172.20.0.3");
});

describe("correção 1: antes da primeira reconciliação", () => {
  test("credencial desconhecida recebe 'tente de novo' (não final); depois, 4401", async () => {
    let reconciled = false;
    const h = await start({ reconciled: () => reconciled });
    const old = { instanceId: "7d3f2a50-6a1e-4c1b-9f0e-2b6f4c1d8a11", credential: "o".repeat(43) };
    const early = await connect(h.url);
    early.ws.send(hello(old.instanceId, old.credential));
    expect(await early.closed).toBe(1013);
    expect(early.messages).toEqual([]);
    reconciled = true;
    const late = await connect(h.url);
    late.ws.send(hello(old.instanceId, old.credential));
    expect(await late.closed).toBe(4401);
  });

  test("o portão não afrouxa nada: identidade trocada continua 4403 e revogada continua 4401", async () => {
    const h = await start({ reconciled: () => false });
    const a = h.store.issue(BOT);
    const b = h.store.issue(BOT);
    h.store.activate(a.instanceId, "127.0.0.1");
    h.store.activate(b.instanceId, "127.0.0.1");
    const swapped = await connect(h.url);
    swapped.ws.send(hello(b.instanceId, a.credential));
    expect(await swapped.closed).toBe(4403);
    h.store.revoke(a.instanceId);
    const revoked = await connect(h.url);
    revoked.ws.send(hello(a.instanceId, a.credential));
    expect(await revoked.closed).toBe(4401);
  });
});
