// Login do Claude do bot pelo app e falha `login_required` tipada (#350).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  decodeBotCreated,
  decodeMessageAccepted,
  decodeRunView,
} from "../../../../packages/contracts/src/bots/bots.ts";
import { createApp } from "../app.ts";
import { AttemptLimiter } from "../auth/limiter.ts";
import type { SqlClient } from "../db/client.ts";
import { PairingCodeHasher } from "../devices/pairing.ts";
import { RealtimeHub } from "../events/hub.ts";
import { MachineChannel } from "../machine/channel.ts";
import type { ClaudeLoginResult, ServerSessionFrame } from "../machine/contracts.ts";
import { SessionCoordinator } from "../sessions/coordinator.ts";
import { TurnJudges } from "../sessions/judges/supervisor.ts";
import { call, captureLogs, login, ORIGIN, pairDevice, setupDatabase } from "../testing/devices.ts";
import { testHasher } from "../testing/hasher.ts";
import { passiveJudgeEvaluator, TurnBridge } from "./bridge.ts";

const URL_OK = "https://claude.ai/oauth/authorize?code=true&state=abc";
const CODE = "codigo-sentinela#estado-sentinela";

async function waitFor<T>(probe: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error("timeout");
    await Bun.sleep(5);
  }
}

describe("login do Claude do bot (#350)", () => {
  let client: SqlClient;
  let hub: RealtimeHub;
  let channel: MachineChannel;
  let bridge: TurnBridge;
  let coordinator: SessionCoordinator;
  let judges: TurnJudges;
  let app: ReturnType<typeof createApp>;
  let token: string;
  let calls: { botId: string; code?: string }[];
  let next: ClaudeLoginResult | (() => Promise<ClaudeLoginResult>);

  beforeAll(async () => {
    ({ client } = await setupDatabase());
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  beforeEach(async () => {
    await client.exec(`
      DELETE FROM message;
      DELETE FROM conversation;
      DELETE FROM bot_turn;
      DELETE FROM bot_session;
      DELETE FROM bot_project;
      DELETE FROM bot;
      DELETE FROM event_ticket;
      DELETE FROM pairing_challenge;
      DELETE FROM device;
      DELETE FROM web_session;
      DELETE FROM workspace_event;
      DELETE FROM workspace_event_seq;
    `);
    hub = new RealtimeHub();
    channel = new MachineChannel();
    bridge = new TurnBridge(client, hub);
    coordinator = new SessionCoordinator(client, channel, { onRunStarted: (run) => bridge.onRunStarted(run) });
    bridge.attach(coordinator);
    judges = new TurnJudges(coordinator, passiveJudgeEvaluator);
    calls = [];
    next = { state: "awaiting_code", url: URL_OK };
    const limiter = new AttemptLimiter();
    app = createApp({
      isReady: async () => true,
      auth: { client, hasher: testHasher, webOrigin: ORIGIN, limiter },
      devices: { client, hub, webOrigin: ORIGIN, limiter, codeHasher: new PairingCodeHasher() },
      bots: { client, hub, webOrigin: ORIGIN, coordinator, judges, bridge },
      claudeLogin: {
        client,
        webOrigin: ORIGIN,
        login: async (botId, code) => {
          calls.push(code === undefined ? { botId } : { botId, code });
          return typeof next === "function" ? next() : next;
        },
      },
    });
    token = (await pairDevice(app, await login(app), "Desktop teste")).token;
  });

  afterEach(async () => {
    judges.dispose();
    bridge.dispose();
    await bridge.settled();
  });

  async function createBot(name = "Ana") {
    const res = await call(app, "POST", "/api/v1/bots", {
      bearer: token,
      body: {
        name,
        face: { color: "violet", accessory: "glasses" },
        description: "",
        instructions: "Responda.",
        brain: { kind: "claude", model: "claude-sonnet-5-5" },
      },
    });
    expect(res.status).toBe(201);
    return decodeBotCreated(await res.json());
  }

  test("inicia o login, devolve só a URL da Anthropic e entrega o código ao bot certo", async () => {
    const bot = await createBot();
    const logs = captureLogs();
    try {
      const start = await call(app, "POST", `/api/v1/bots/${bot.id}/login`, { bearer: token, body: {} });
      expect(start.status).toBe(200);
      expect(start.headers.get("cache-control")).toBe("no-store");
      expect(await start.json()).toEqual({ state: "awaiting_code", url: URL_OK });

      next = { state: "ok" };
      const done = await call(app, "POST", `/api/v1/bots/${bot.id}/login/code`, {
        bearer: token,
        body: { code: CODE },
      });
      expect(done.status).toBe(200);
      expect(await done.json()).toEqual({ state: "ok" });
      expect(calls).toEqual([{ botId: bot.id }, { botId: bot.id, code: CODE }]);
    } finally {
      logs.restore();
    }
    // O código nunca vai para log, auditoria nem evento.
    expect(logs.lines.join("\n")).not.toContain(CODE);
    const audit = await client.query<{ action: string; result: string; target: string; purpose: string }>(
      "SELECT action, result, target, purpose FROM audit_log WHERE bot_id = $1 ORDER BY seq",
      [bot.id],
    );
    expect(audit).toEqual([
      { action: "bot.claude_login", result: "succeeded", target: `bot:${bot.id}`, purpose: "claude_login" },
    ]);
    expect(JSON.stringify(audit)).not.toContain(CODE);
    const events = await client.query<{ data: unknown }>("SELECT data FROM workspace_event");
    expect(JSON.stringify(events)).not.toContain(CODE);
  });

  test("entrada inválida, bot de fora, sem dispositivo e runner fora do ar", async () => {
    const bot = await createBot();
    const path = `/api/v1/bots/${bot.id}/login`;
    for (const body of [{ code: "curto" }, { code: `${CODE}\nmais` }, { code: CODE, extra: 1 }, {}, "x"]) {
      const res = await call(app, "POST", `${path}/code`, { bearer: token, body });
      expect(res.status).toBe(400);
    }
    expect((await call(app, "POST", path, { bearer: token, body: { action: "x" } })).status).toBe(400);
    expect((await call(app, "POST", "/api/v1/bots/nao-e-uuid/login", { bearer: token, body: {} })).status).toBe(400);
    expect((await call(app, "POST", `/api/v1/bots/${crypto.randomUUID()}/login`, { bearer: token })).status).toBe(404);
    expect((await call(app, "POST", path, { body: {} })).status).toBe(401);
    expect((await call(app, "POST", path, { bearer: token, origin: "https://outro.test", body: {} })).status).toBe(403);
    expect(calls).toEqual([]);

    next = { state: "unavailable" };
    const down = await call(app, "POST", path, { bearer: token, body: {} });
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ error: { code: "unavailable", requestId: expect.any(String) } });

    next = { state: "failed" };
    const refused = await call(app, "POST", `${path}/code`, { bearer: token, body: { code: CODE } });
    expect(await refused.json()).toEqual({ state: "failed" });
  });

  test("um pedido por bot de cada vez", async () => {
    const bot = await createBot();
    let release: (r: ClaudeLoginResult) => void = () => {};
    next = () => new Promise((resolve) => (release = resolve));
    const first = call(app, "POST", `/api/v1/bots/${bot.id}/login`, { bearer: token, body: {} });
    await waitFor(() => calls.length === 1);
    const second = await call(app, "POST", `/api/v1/bots/${bot.id}/login`, { bearer: token, body: {} });
    expect(second.status).toBe(409);
    release({ state: "awaiting_code", url: URL_OK });
    expect((await first).status).toBe(200);
  });

  test("turno que falha por login_required fica tipado na execução e no evento; outras falhas não", async () => {
    const bot = await createBot();
    const instanceId = crypto.randomUUID();
    const received: ServerSessionFrame[] = [];
    let seq = 0;
    channel.attach(bot.id, instanceId, 0, (frame) => {
      received.push(frame);
      channel.acknowledge(instanceId, frame.seq);
    });
    const fail = async (code: string) => {
      const res = await call(app, "POST", `/api/v1/conversations/${bot.conversationId}/messages`, {
        bearer: token,
        body: { clientMessageId: crypto.randomUUID(), text: "Oi" },
      });
      const { runId } = decodeMessageAccepted(await res.json());
      const start = await waitFor(() => received.find((f) => f.type === "session.start" && f.runId === runId));
      seq += 1;
      channel.runnerFrame(instanceId, {
        v: 1,
        id: crypto.randomUUID(),
        seq,
        type: "failed",
        runId,
        sessionId: start.sessionId,
        payload: { code },
      });
      return waitFor(async () => {
        const view = decodeRunView(await (await call(app, "GET", `/api/v1/runs/${runId}`, { bearer: token })).json());
        return view.state === "failed" ? view : undefined;
      });
    };

    const login = await fail("login_required");
    expect(login.failure).toBe("login_required");
    const other = await fail("brain_exited");
    expect(other.failure).toBeUndefined();

    await bridge.settled();
    const events = await client.query<{ data: { runId: string; state: string; failure?: string } }>(
      "SELECT data FROM workspace_event WHERE type = 'run.changed' ORDER BY seq",
    );
    const failed = events.map((e) => e.data).filter((d) => d.state === "failed");
    expect(failed.map((d) => [d.runId, d.failure])).toEqual([
      [login.id, "login_required"],
      [other.id, undefined],
    ]);
  });
});
