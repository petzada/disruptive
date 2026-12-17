// Login do Claude do bot pelo canal de máquina e pelo socket de controle (#350).
import { afterEach, expect, test } from "bun:test";

import { CONTROL_PATH, createControlHandler } from "./control.ts";
import { CredentialStore } from "./credentials.ts";
import { type ClaudeLoginRequest, createMachineSocket, type MachineSocketData } from "./socket.ts";
import type { MachineSupervisor } from "./supervisor.ts";

const BOT = "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9";
const URL_OK = "https://claude.ai/oauth/authorize?code=true&state=abc";
const CODE = "codigo-sentinela#estado";

let stopCurrent: (() => void) | undefined;
afterEach(() => {
  stopCurrent?.();
  stopCurrent = undefined;
});

async function start() {
  const store = new CredentialStore();
  const logs: string[] = [];
  const socket = createMachineSocket({
    store,
    heartbeatMs: 5_000,
    helloTimeoutMs: 2_000,
    log: (l, m, f) => logs.push(JSON.stringify({ l, m, ...f })),
  });
  const server = Bun.serve<MachineSocketData>({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, srv) => socket.upgrade(req, srv) ?? new Response(null, { status: 404 }),
    websocket: socket.websocket,
  });
  stopCurrent = () => void server.stop(true);
  const { instanceId, credential } = store.issue(BOT);
  store.activate(instanceId, "127.0.0.1");
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/api/machines/connect`);
  const messages: Record<string, unknown>[] = [];
  const waiting: ((m: Record<string, unknown>) => void)[] = [];
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(String(e.data)) as Record<string, unknown>;
    const w = waiting.shift();
    if (w) w(m);
    else messages.push(m);
  });
  await new Promise((resolve) => ws.addEventListener("open", resolve));
  const next = () =>
    messages.length > 0
      ? Promise.resolve(messages.shift() as Record<string, unknown>)
      : new Promise<Record<string, unknown>>((r) => waiting.push(r));
  ws.send(JSON.stringify({ v: 1, type: "hello", instanceId, credential, lastAck: 0 }));
  expect((await next()).type).toBe("ready");
  return { store, socket, ws, next, instanceId, logs };
}

test("canal: start pede a URL ao runner e code entrega o código, só na instância ativa", async () => {
  const h = await start();
  const started = h.socket.claudeLogin(h.instanceId, { action: "start" });
  const frame = await h.next();
  expect(frame).toEqual({ v: 1, type: "claude.login.start", id: expect.any(String) });
  // Um segundo pedido enquanto o primeiro espera: unavailable, sem quadro novo.
  expect(await h.socket.claudeLogin(h.instanceId, { action: "start" })).toEqual({ state: "unavailable" });
  h.ws.send(JSON.stringify({ v: 1, type: "claude.login.state", id: frame.id, state: "awaiting_code", url: URL_OK }));
  expect(await started).toEqual({ state: "awaiting_code", url: URL_OK });

  const done = h.socket.claudeLogin(h.instanceId, { action: "code", code: CODE });
  const codeFrame = await h.next();
  expect(codeFrame).toEqual({ v: 1, type: "claude.login.code", id: expect.any(String), code: CODE });
  // Resposta de outro pedido é ignorada.
  h.ws.send(JSON.stringify({ v: 1, type: "claude.login.state", id: crypto.randomUUID(), state: "failed" }));
  h.ws.send(JSON.stringify({ v: 1, type: "claude.login.state", id: codeFrame.id, state: "ok" }));
  expect(await done).toEqual({ state: "ok" });
  expect(h.logs.join("\n")).not.toContain(CODE);

  // Revogada no meio: a resposta é descartada.
  const revoked = h.socket.claudeLogin(h.instanceId, { action: "start" });
  const last = await h.next();
  h.store.revoke(h.instanceId);
  h.ws.send(JSON.stringify({ v: 1, type: "claude.login.state", id: last.id, state: "awaiting_code", url: URL_OK }));
  expect(await revoked).toEqual({ state: "unavailable" });
  expect(await h.socket.claudeLogin(crypto.randomUUID(), { action: "start" })).toEqual({ state: "unavailable" });
  h.ws.close();
});

test("canal: URL fora da Anthropic fecha o socket (quadro inválido) e o pedido fica unavailable", async () => {
  const h = await start();
  const started = h.socket.claudeLogin(h.instanceId, { action: "start" });
  const frame = await h.next();
  h.ws.send(
    JSON.stringify({
      v: 1,
      type: "claude.login.state",
      id: frame.id,
      state: "awaiting_code",
      url: "https://evil.example/oauth",
    }),
  );
  expect(await started).toEqual({ state: "unavailable" });
});

test("controle: claude.login.start e claude.login.code com o código validado, nada mais", async () => {
  const requests: ClaudeLoginRequest[] = [];
  const supervisor = {
    status: (botId: string) => ({ botId, state: "connected", instanceId: "inst-1" }),
  } as unknown as MachineSupervisor;
  const handler = createControlHandler(supervisor, undefined, async (instanceId, request) => {
    expect(instanceId).toBe("inst-1");
    requests.push(request);
    return request.action === "start" ? { state: "awaiting_code", url: URL_OK } : { state: "ok" };
  });
  const post = (body: unknown) =>
    handler(new Request(`http://machine${CONTROL_PATH}`, { method: "POST", body: JSON.stringify(body) }));

  const s = await post({ op: "claude.login.start", botId: BOT });
  expect(await s.json()).toEqual({ state: "awaiting_code", url: URL_OK });
  const c = await post({ op: "claude.login.code", botId: BOT, code: CODE });
  expect(await c.json()).toEqual({ state: "ok" });
  expect(requests).toEqual([{ action: "start" }, { action: "code", code: CODE }]);

  for (const body of [
    { op: "claude.login.code", botId: BOT },
    { op: "claude.login.code", botId: BOT, code: "curto" },
    { op: "claude.login.code", botId: BOT, code: `${CODE} x` },
    { op: "claude.login.start", botId: BOT, code: CODE },
    { op: "claude.login.code", botId: "x", code: CODE },
  ]) {
    expect((await post(body)).status).toBe(400);
  }
  expect(requests).toHaveLength(2);

  const offline = createControlHandler(
    { status: (botId: string) => ({ botId, state: "stopped" }) } as unknown as MachineSupervisor,
    undefined,
    async () => ({ state: "ok" }),
  );
  const res = await offline(
    new Request(`http://machine${CONTROL_PATH}`, {
      method: "POST",
      body: JSON.stringify({ op: "claude.login.start", botId: BOT }),
    }),
  );
  expect(await res.json()).toEqual({ state: "unavailable" });
});
