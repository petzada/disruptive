import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApp } from "../app.ts";
import { createApprovalService } from "../approvals/service.ts";
import { verifyAuditChain } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import { RealtimeHub } from "../events/hub.ts";
import { MachineChannel } from "../machine/channel.ts";
import type { RunnerSessionFrame, ServerSessionFrame } from "../machine/contracts.ts";
import { CredentialStore } from "../machine/credentials.ts";
import { captureLogs, login, makeDeviceApp, ORIGIN, pairDevice, setupDatabase } from "../testing/devices.ts";
import { createToolGateway } from "../tools/gateway.ts";
import type { VaultSocket } from "../vault/client.ts";
import { vaultResolver } from "../vault/resolve.ts";
import { createKeyRequestService, type KeyRequestCard } from "./index.ts";

const SENTINEL = `sk-sentinel-${crypto.randomUUID()}`;

function runnerToolFrame(
  runId: string,
  sessionId: string,
  callId: string,
  name: string,
  args: Record<string, unknown>,
  seq = 1,
): RunnerSessionFrame {
  return {
    v: 1,
    id: crypto.randomUUID(),
    seq,
    type: "tool.request",
    runId,
    sessionId,
    payload: { callId, name, args },
  };
}

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== undefined) return val;
    await Bun.sleep(10);
  }
  throw new Error("timeout aguardando condição no teste");
}

describe("pedidos de chave (spec M2-08, issue #224)", () => {
  let client: SqlClient;
  let workspaceId: string;
  let projectId: string;
  let token: string;
  let memberId: string;
  let deviceId: string;

  const credentials = new CredentialStore();
  const envelopes = new Map<string, string>();
  const socket: VaultSocket = async (op, id, type, data) => {
    if (op === "seal") {
      const envelope = crypto.randomUUID();
      envelopes.set(id + type + envelope, data);
      return envelope;
    }
    const value = envelopes.get(id + type + data);
    if (!value) throw new Error("aad");
    return value;
  };

  let clock = new Date("2026-12-16T12:00:00.000Z");
  const now = () => new Date(clock.getTime());

  let hub: RealtimeHub;
  let channel: MachineChannel;
  let sent: ServerSessionFrame[];
  let approvals: ReturnType<typeof createApprovalService>;
  let keyRequests: ReturnType<typeof createKeyRequestService>;
  let gateway: ReturnType<typeof createToolGateway>;
  let app: ReturnType<typeof createApp>;
  let resolver: ReturnType<typeof vaultResolver>;

  const machineCallers = new Map<
    string,
    { kind: "machine"; instanceId: string; credential: string; runId: string; sessionId: string }
  >();

  async function createRunningBot(name: string, extraProjectId?: string) {
    const botId = crypto.randomUUID();
    const conversationId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const proj = extraProjectId ?? projectId;

    await client.query(
      `INSERT INTO bot (id, workspace_id, name, face, brain)
       VALUES ($1, $2, $3, '{"color":"violet","accessory":"none"}', '{"kind":"claude","model":"test"}')`,
      [botId, workspaceId, name],
    );
    await client.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [
      workspaceId,
      botId,
      proj,
    ]);
    await client.query(
      `INSERT INTO conversation (id, workspace_id, kind, bot_id, project_id)
       VALUES ($1, $2, 'dm', $3, $4)`,
      [conversationId, workspaceId, botId, proj],
    );
    const messageId = crypto.randomUUID();
    await client.query(
      `INSERT INTO message (id, workspace_id, conversation_id, role, text, run_id)
       VALUES ($1, $2, $3, 'owner', 'preciso da chave', $4)`,
      [messageId, workspaceId, conversationId, runId],
    );
    await client.query(
      `INSERT INTO bot_session (id, workspace_id, bot_id, project_id, conversation_id, brain_kind)
       VALUES ($1, $2, $3, $4, $5, 'claude')`,
      [sessionId, workspaceId, botId, proj, conversationId],
    );
    await client.query(
      `INSERT INTO bot_turn (workspace_id, bot_id, project_id, conversation_id, session_id, run_id, message_id, slot, state)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 'running')`,
      [workspaceId, botId, proj, conversationId, sessionId, runId, messageId],
    );

    const auth = credentials.issue(botId);
    credentials.activate(auth.instanceId, "10.0.0.2");
    machineCallers.set(`${botId}:${runId}:${sessionId}`, {
      kind: "machine",
      instanceId: auth.instanceId,
      credential: auth.credential,
      runId,
      sessionId,
    });

    channel.attach(botId, auth.instanceId, 0, (frame) => {
      sent.push(frame);
    });
    const started = channel.startRun(botId, {
      runId,
      sessionId,
      projectId: proj,
      instructions: "teste",
      brain: { kind: "claude", model: "test" },
    });
    expect(started.ok).toBe(true);

    return { botId, projectId: proj, conversationId, sessionId, runId, instanceId: auth.instanceId };
  }

  async function createSecret(opts: {
    name: string;
    type?: "api_key" | "github_token" | "oauth" | "env_bundle" | "custom";
    access?: { botIds?: string[]; projectIds?: string[]; allBots?: boolean; ade?: boolean };
    value?: string;
  }): Promise<string> {
    const res = await app.request("/api/v1/secrets", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify({
        name: opts.name,
        type: opts.type ?? "api_key",
        access: opts.access ?? {},
        value: opts.value ?? SENTINEL,
      }),
    });
    expect(res.status).toBe(201);
    const data = (await res.json()) as { id: string };
    return data.id;
  }

  function resolveHttp(id: string, body: unknown, idemKey?: string) {
    return app.request(`/api/v1/key-requests/${id}/resolve`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...(idemKey ? { "Idempotency-Key": idemKey } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  beforeAll(async () => {
    ({ client } = await setupDatabase());
    const devices = makeDeviceApp(client).app;
    const cookie = await login(devices);
    const paired = await pairDevice(devices, cookie);
    token = paired.token;
    deviceId = paired.deviceId;

    const [projRow] = await client.query<{ id: string; workspace_id: string }>(
      "SELECT id, workspace_id FROM project WHERE personal",
    );
    if (!projRow) throw new Error("personal project missing");
    workspaceId = projRow.workspace_id.toLowerCase();
    projectId = projRow.id.toLowerCase();

    const [memberRow] = await client.query<{ id: string }>(
      "SELECT id FROM member WHERE workspace_id = $1 AND role = 'owner'",
      [workspaceId],
    );
    if (!memberRow) throw new Error("owner missing");
    memberId = memberRow.id.toLowerCase();

    hub = new RealtimeHub();
    sent = [];
    resolver = vaultResolver(client, socket, credentials);
    channel = new MachineChannel({
      decideTool: (call) => approvals.asToolDecider()(call),
    });
    approvals = createApprovalService({ sql: client, hub, channel, now });
    keyRequests = createKeyRequestService({
      sql: client,
      hub,
      vaultResolver: resolver,
      channel,
      resolveMachineCaller: (b, r, s) => machineCallers.get(`${b}:${r}:${s}`),
      now,
    });
    gateway = createToolGateway({
      sql: client,
      resolvePolicy: () => ({ grants: new Set(["vault:use", "spend:execute"]) }),
      approvalHook: approvals.approvalHook,
      keyRequestHook: keyRequests.keyRequestHook,
      now,
    });
    approvals.attachGateway(gateway);
    keyRequests.attachGateway(gateway);

    app = createApp({
      isReady: async () => true,
      vault: { client, webOrigin: ORIGIN, socket },
      approvals: { client, approvals, webOrigin: ORIGIN },
      keyRequests: { client, keyRequests, webOrigin: ORIGIN },
    });
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  test("pedido criado pelo gateway retém secret.use sem criar aprovação genérica e emite key-request.changed", async () => {
    const bot = await createRunningBot("BotGateway");
    const callId = "call-gw-1";

    channel.runnerFrame(
      bot.instanceId,
      runnerToolFrame(bot.runId, bot.sessionId, callId, "secret.use", {
        purpose: "environment",
        secretName: "openai_api_key",
      }),
    );

    const record = await waitFor(async () => {
      const page = await keyRequests.list(workspaceId, { runId: bot.runId, limit: 10 });
      return page.items[0];
    });

    // Nenhum tool.result enviado enquanto pendente
    await Bun.sleep(25);
    expect(sent.filter((f) => f.type === "tool.result" && f.payload.callId === callId)).toHaveLength(0);

    // Nenhuma aprovação genérica criada para secret.use
    const approvalPage = await approvals.list(workspaceId, { runId: bot.runId, limit: 10 });
    expect(approvalPage.items).toHaveLength(0);

    expect(record).toMatchObject({
      botId: bot.botId,
      projectId: bot.projectId,
      runId: bot.runId,
      purpose: "environment",
      secretName: "openai_api_key",
      state: "pending",
      version: 1,
    });

    // Evento key-request.changed persistido com { id, runId, state }
    const events = await client.query<{ type: string; data: { id: string; runId: string; state: string } }>(
      "SELECT type, data FROM workspace_event WHERE workspace_id = $1 AND type = 'key-request.changed' AND data->>'id' = $2",
      [workspaceId, record.id],
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toEqual({ id: record.id, runId: bot.runId, state: "pending" });
  });

  test("resolução pelo dono valida finalidade, concede escopo mínimo, revalida no vaultResolver e retoma sem valor sentinela", async () => {
    const logs = captureLogs();
    try {
      const bot = await createRunningBot("BotResolve");
      const callId = "call-resolve-1";
      const secretId = await createSecret({ name: "anthropic_key", type: "api_key", value: SENTINEL });

      channel.runnerFrame(
        bot.instanceId,
        runnerToolFrame(bot.runId, bot.sessionId, callId, "secret.use", {
          purpose: "environment",
          secretName: "anthropic_key",
        }),
      );

      const pending = await waitFor(async () => {
        const page = await keyRequests.list(workspaceId, { runId: bot.runId, limit: 10 });
        return page.items[0];
      });

      const idemKey = crypto.randomUUID();
      const res = await resolveHttp(
        pending.id,
        {
          secretId,
          access: { botIds: [bot.botId], projectIds: [], allBots: false, ade: false },
          version: 1,
        },
        idemKey,
      );
      expect(res.status).toBe(200);
      const bodyText = await res.text();
      expect(bodyText).not.toContain(SENTINEL);
      const card = JSON.parse(bodyText) as KeyRequestCard;
      expect(card).toMatchObject({
        id: pending.id,
        state: "resolved",
        version: 2,
        secretId,
        access: { botIds: [bot.botId], projectIds: [], allBots: false, ade: false },
      });

      // Mesma resolução repetida é idempotente (com a mesma versão ou nova versão) e não envia segundo tool.result
      const repeatSameVersion = await resolveHttp(pending.id, {
        secretId,
        access: { botIds: [bot.botId], projectIds: [], allBots: false, ade: false },
        version: 1,
      });
      expect(repeatSameVersion.status).toBe(200);
      const repeatIdem = await resolveHttp(
        pending.id,
        {
          secretId,
          access: { botIds: [bot.botId], projectIds: [], allBots: false, ade: false },
          version: 1,
        },
        idemKey,
      );
      expect(repeatIdem.status).toBe(200);

      // Canal recebeu exatamente UM tool.result sem o segredo sentinela
      const toolResults = sent.filter((f) => f.type === "tool.result" && f.payload.callId === callId);
      expect(toolResults).toHaveLength(1);
      const frame = toolResults[0];
      expect(frame?.type).toBe("tool.result");
      if (frame?.type === "tool.result") {
        expect(frame.payload.outcome).toBe("allowed");
        expect(frame.payload.result).toEqual({
          authorized: true,
          secretId,
          purpose: "environment",
          version: 1,
          delivery: "vault_injection",
        });
      }
      expect(JSON.stringify(toolResults)).not.toContain(SENTINEL);

      // Próxima chamada do mesmo bot para o mesmo segredo já tem concessão e não abre novo pedido
      const secondCall = await gateway.evaluate({
        botId: bot.botId,
        runId: bot.runId,
        sessionId: bot.sessionId,
        callId: "call-resolve-already-granted",
        name: "secret.use",
        args: { purpose: "environment", secretId },
      });
      expect(secondCall.status).toBe("allowed");
      if (secondCall.status === "allowed") {
        expect(secondCall.result).toEqual({
          authorized: true,
          secretId,
          purpose: "environment",
          version: 1,
          delivery: "vault_injection",
        });
        expect(JSON.stringify(secondCall.result)).not.toContain(SENTINEL);
      }

      // Segredo sentinela não aparece em pedido, eventos, auditoria, GET ou logs
      const getRes = await app.request(`/api/v1/key-requests/${pending.id}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(getRes.status).toBe(200);
      expect(await getRes.text()).not.toContain(SENTINEL);

      const dbRows = await client.query("SELECT * FROM key_request WHERE id = $1", [pending.id]);
      expect(JSON.stringify(dbRows)).not.toContain(SENTINEL);

      const eventRows = await client.query(
        "SELECT * FROM workspace_event WHERE workspace_id = $1 AND type = 'key-request.changed' AND data->>'id' = $2",
        [workspaceId, pending.id],
      );
      expect(eventRows.map((e) => (e.data as { state: string }).state)).toEqual(["pending", "resolved"]);
      expect(JSON.stringify(eventRows)).not.toContain(SENTINEL);

      const auditRows = await client.query("SELECT * FROM audit_log WHERE workspace_id = $1", [workspaceId]);
      expect(JSON.stringify(auditRows)).not.toContain(SENTINEL);
      expect(logs.lines.join("\n")).not.toContain(SENTINEL);

      const integrity = await verifyAuditChain(client, workspaceId);
      expect(integrity.ok).toBe(true);
    } finally {
      logs.restore();
    }
  });

  test("resolução concorrente divergente responde 409 e apenas uma decisão vence", async () => {
    const bot = await createRunningBot("BotRace");
    const secretA = await createSecret({ name: "race_key_a", value: SENTINEL });
    const secretB = await createSecret({ name: "race_key_b", value: SENTINEL });

    channel.runnerFrame(
      bot.instanceId,
      runnerToolFrame(bot.runId, bot.sessionId, "call-race", "secret.use", { purpose: "environment" }),
    );
    const pending = await waitFor(
      async () => (await keyRequests.list(workspaceId, { runId: bot.runId, limit: 10 })).items[0],
    );

    const [r1, r2] = await Promise.all([
      resolveHttp(pending.id, {
        secretId: secretA,
        access: { botIds: [bot.botId], projectIds: [], allBots: false, ade: false },
        version: 1,
      }),
      resolveHttp(pending.id, {
        secretId: secretB,
        access: { botIds: [bot.botId], projectIds: [], allBots: false, ade: false },
        version: 1,
      }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    expect(sent.filter((f) => f.type === "tool.result" && f.payload.callId === "call-race")).toHaveLength(1);
  });

  test("versão desatualizada responde 409 conflict", async () => {
    const bot = await createRunningBot("BotStale");
    const secretId = await createSecret({ name: "stale_key", value: SENTINEL });

    channel.runnerFrame(
      bot.instanceId,
      runnerToolFrame(bot.runId, bot.sessionId, "call-stale", "secret.use", { purpose: "environment" }),
    );
    const pending = await waitFor(
      async () => (await keyRequests.list(workspaceId, { runId: bot.runId, limit: 10 })).items[0],
    );

    const res = await resolveHttp(pending.id, {
      secretId,
      access: { botIds: [bot.botId], projectIds: [], allBots: false, ade: false },
      version: 2,
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("conflict");

    // Continua pendente
    const current = await keyRequests.get(workspaceId, pending.id);
    expect(current?.state).toBe("pending");
    expect(current?.version).toBe(1);
  });

  test("finalidade incorreta recusa vinculação e mantém pedido pendente", async () => {
    const bot = await createRunningBot("BotPurpose");
    const oauthSecret = await createSecret({ name: "oauth_cred", type: "oauth", value: SENTINEL });
    const githubSecret = await createSecret({ name: "gh_master", type: "github_token", value: SENTINEL });

    channel.runnerFrame(
      bot.instanceId,
      runnerToolFrame(bot.runId, bot.sessionId, "call-purpose", "secret.use", { purpose: "environment" }),
    );
    const pending = await waitFor(
      async () => (await keyRequests.list(workspaceId, { runId: bot.runId, limit: 10 })).items[0],
    );

    const r1 = await resolveHttp(pending.id, {
      secretId: oauthSecret,
      access: { botIds: [bot.botId], projectIds: [], allBots: false, ade: false },
      version: 1,
    });
    expect(r1.status).toBe(400);

    const r2 = await resolveHttp(pending.id, {
      secretId: githubSecret,
      access: { botIds: [bot.botId], projectIds: [], allBots: false, ade: false },
      version: 1,
    });
    expect(r2.status).toBe(400);

    const current = await keyRequests.get(workspaceId, pending.id);
    expect(current?.state).toBe("pending");
    expect(sent.filter((f) => f.type === "tool.result" && f.payload.callId === "call-purpose")).toHaveLength(0);
  });

  test("ampliação de escopo é bloqueada com 403 e escopo mínimo é concedido preservando concessões existentes", async () => {
    const botA = await createRunningBot("BotScopeA");
    const botB = await createRunningBot("BotScopeB");
    const otherProject = crypto.randomUUID();
    await client.query("INSERT INTO project (id, workspace_id, name) VALUES ($1, $2, 'OutroProjeto')", [
      otherProject,
      workspaceId,
    ]);

    // Segredo já concedido apenas ao botB
    const secretId = await createSecret({
      name: "shared_api_key",
      access: { botIds: [botB.botId] },
      value: SENTINEL,
    });

    channel.runnerFrame(
      botA.instanceId,
      runnerToolFrame(botA.runId, botA.sessionId, "call-scope", "secret.use", { purpose: "environment" }),
    );
    const pending = await waitFor(
      async () => (await keyRequests.list(workspaceId, { runId: botA.runId, limit: 10 })).items[0],
    );

    // 1. Tentar ampliar para allBots -> 403
    const rAll = await resolveHttp(pending.id, {
      secretId,
      access: { botIds: [botB.botId, botA.botId], projectIds: [], allBots: true, ade: false },
      version: 1,
    });
    expect(rAll.status).toBe(403);

    // 2. Tentar ampliar para ade -> 403
    const rAde = await resolveHttp(pending.id, {
      secretId,
      access: { botIds: [botB.botId, botA.botId], projectIds: [], allBots: false, ade: true },
      version: 1,
    });
    expect(rAde.status).toBe(403);

    // 3. Tentar incluir outro projeto não concedido -> 403
    const rOtherProj = await resolveHttp(pending.id, {
      secretId,
      access: { botIds: [botB.botId, botA.botId], projectIds: [otherProject], allBots: false, ade: false },
      version: 1,
    });
    expect(rOtherProj.status).toBe(403);

    // 4. Tentar incluir outro bot desconhecido/não concedido -> 403
    const extraBot = await createRunningBot("BotScopeExtra");
    const rOtherBot = await resolveHttp(pending.id, {
      secretId,
      access: { botIds: [botB.botId, botA.botId, extraBot.botId], projectIds: [], allBots: false, ade: false },
      version: 1,
    });
    expect(rOtherBot.status).toBe(403);

    // 5. Escopo insuficiente (não cobre botA nem projectId) -> 400
    const rEmpty = await resolveHttp(pending.id, {
      secretId,
      access: { botIds: [botB.botId], projectIds: [], allBots: false, ade: false },
      version: 1,
    });
    expect(rEmpty.status).toBe(400);

    // 6. Escopo mínimo válido (preserva botB + adiciona botA) -> 200
    const rOk = await resolveHttp(pending.id, {
      secretId,
      access: { botIds: [botB.botId, botA.botId], projectIds: [], allBots: false, ade: false },
      version: 1,
    });
    expect(rOk.status).toBe(200);

    // Confere no banco que tanto botA quanto botB possuem concessão e all_bots/ade continuam falsos
    const grants = await client.query<{ bot_id: string | null; all_bots: boolean; ade: boolean }>(
      "SELECT bot_id, all_bots, ade FROM vault_grant WHERE secret_id = $1",
      [secretId],
    );
    expect(grants.map((g) => g.bot_id).sort()).toEqual([botA.botId, botB.botId].sort());
    expect(grants.every((g) => !g.all_bots && !g.ade)).toBe(true);
  });

  test("recusa informa o bot com outcome denied", async () => {
    const bot = await createRunningBot("BotDeny");
    const callId = "call-deny";

    channel.runnerFrame(
      bot.instanceId,
      runnerToolFrame(bot.runId, bot.sessionId, callId, "secret.use", { purpose: "environment" }),
    );
    const pending = await waitFor(
      async () => (await keyRequests.list(workspaceId, { runId: bot.runId, limit: 10 })).items[0],
    );

    const res = await app.request(`/api/v1/key-requests/${pending.id}/deny`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ version: 1 }),
    });
    expect(res.status).toBe(200);
    const card = (await res.json()) as KeyRequestCard;
    expect(card.state).toBe("denied");
    expect(card.version).toBe(2);

    const toolResults = sent.filter((f) => f.type === "tool.result" && f.payload.callId === callId);
    expect(toolResults).toHaveLength(1);
    if (toolResults[0]?.type === "tool.result") {
      expect(toolResults[0].payload.outcome).toBe("denied");
    }
  });

  test("expiração pela varredura periódica informa o bot com expired e recusa resolução posterior com 410", async () => {
    const bot = await createRunningBot("BotExpire");
    const callId = "call-expire";
    const secretId = await createSecret({ name: "expire_key", value: SENTINEL });

    channel.runnerFrame(
      bot.instanceId,
      runnerToolFrame(bot.runId, bot.sessionId, callId, "secret.use", { purpose: "environment" }),
    );
    const pending = await waitFor(
      async () => (await keyRequests.list(workspaceId, { runId: bot.runId, limit: 10 })).items[0],
    );

    // Avança relógio além dos 15 min de validade e executa varredura periódica
    clock = new Date(clock.getTime() + 16 * 60_000);
    const stopSweep = keyRequests.startExpirySweep(10);
    try {
      await waitFor(async () => {
        const cur = await keyRequests.getRecord(workspaceId, pending.id);
        return cur?.state === "expired" ? cur : undefined;
      });
    } finally {
      stopSweep();
    }

    const toolResults = sent.filter((f) => f.type === "tool.result" && f.payload.callId === callId);
    expect(toolResults).toHaveLength(1);
    if (toolResults[0]?.type === "tool.result") {
      expect(toolResults[0].payload.outcome).toBe("expired");
    }

    const lateResolve = await resolveHttp(pending.id, {
      secretId,
      access: { botIds: [bot.botId], projectIds: [], allBots: false, ade: false },
      version: 1,
    });
    expect(lateResolve.status).toBe(410);
  });

  test("retomada única é garantida inclusive depois de reinício do servidor", async () => {
    const bot = await createRunningBot("BotRestart");
    const callId = "call-restart";
    const secretId = await createSecret({ name: "restart_key", value: SENTINEL });

    // 1. Cria pedido e resolve com retomada única
    channel.runnerFrame(
      bot.instanceId,
      runnerToolFrame(bot.runId, bot.sessionId, callId, "secret.use", { purpose: "environment" }),
    );
    const pending = await waitFor(
      async () => (await keyRequests.list(workspaceId, { runId: bot.runId, limit: 10 })).items[0],
    );

    const res = await resolveHttp(pending.id, {
      secretId,
      access: { botIds: [bot.botId], projectIds: [], allBots: false, ade: false },
      version: 1,
    });
    expect(res.status).toBe(200);
    expect(sent.filter((f) => f.type === "tool.result" && f.payload.callId === callId)).toHaveLength(1);

    // 2. Simula reinício do processo: nova instância de serviço e canal sobre o mesmo banco
    const sentAfterRestart: ServerSessionFrame[] = [];
    const restartedChannel = new MachineChannel();
    restartedChannel.attach(bot.botId, bot.instanceId, 0, (f) => sentAfterRestart.push(f));
    const restartedService = createKeyRequestService({
      sql: client,
      hub: new RealtimeHub(),
      vaultResolver: resolver,
      channel: restartedChannel,
      resolveMachineCaller: (b, r, s) => machineCallers.get(`${b}:${r}:${s}`),
      now,
    });

    const secondResume = await restartedService.resume(workspaceId, pending.id);
    expect(secondResume.ok).toBe(false);
    if (!secondResume.ok) {
      expect(secondResume.reason).toBe("already_resumed");
    }
    expect(sentAfterRestart.filter((f) => f.type === "tool.result")).toHaveLength(0);

    // 3. Simula resolução antes do reinício (autoResume=false) e retomada única após reinício
    const bot2 = await createRunningBot("BotRestartDeferred");
    const callId2 = "call-restart-deferred";
    const deferredService = createKeyRequestService({
      sql: client,
      hub: new RealtimeHub(),
      vaultResolver: resolver,
      channel,
      resolveMachineCaller: (b, r, s) => machineCallers.get(`${b}:${r}:${s}`),
      autoResume: false,
      now,
    });
    const deferredGateway = createToolGateway({
      sql: client,
      resolvePolicy: () => ({ grants: new Set(["vault:use"]) }),
      keyRequestHook: deferredService.keyRequestHook,
      now,
    });
    const evalRes = await deferredGateway.evaluate({
      botId: bot2.botId,
      runId: bot2.runId,
      sessionId: bot2.sessionId,
      callId: callId2,
      name: "secret.use",
      args: { purpose: "github_master" },
    });
    expect(evalRes.status).toBe("pending");
    const deferredId = evalRes.status === "pending" ? evalRes.pending.id : "";

    const ghSecret = await createSecret({ name: "gh_restart", type: "github_token", value: SENTINEL });
    const resolved = await deferredService.resolve({
      workspaceId,
      keyRequestId: deferredId,
      memberId,
      deviceId,
      secretId: ghSecret,
      access: { botIds: [bot2.botId], projectIds: [], allBots: false, ade: false },
      version: 1,
    });
    expect(resolved.ok).toBe(true);

    // Após reinício, nova instância retoma exatamente uma vez (delivery: "proxy" para github_master)
    const afterBootService = createKeyRequestService({
      sql: client,
      hub: new RealtimeHub(),
      vaultResolver: resolver,
      channel,
      resolveMachineCaller: (b, r, s) => machineCallers.get(`${b}:${r}:${s}`),
      now,
    });
    const firstBootResume = await afterBootService.resume(workspaceId, deferredId);
    expect(firstBootResume.ok).toBe(true);
    if (firstBootResume.ok) {
      expect(firstBootResume.result).toEqual({
        authorized: true,
        secretId: ghSecret,
        purpose: "github_master",
        version: 1,
        delivery: "proxy",
      });
      expect(JSON.stringify(firstBootResume.result)).not.toContain(SENTINEL);
    }

    const duplicateBootResume = await afterBootService.resume(workspaceId, deferredId);
    expect(duplicateBootResume.ok).toBe(false);
    if (!duplicateBootResume.ok) {
      expect(duplicateBootResume.reason).toBe("already_resumed");
    }
  });
});
