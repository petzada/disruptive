import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApp } from "../app.ts";
import { verifyAuditChain } from "../audit/chain.ts";
import { hashToken, newSessionToken } from "../auth/session.ts";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { revokeDevice } from "../devices/store.ts";
import { RealtimeHub } from "../events/hub.ts";
import { readEventsAfter } from "../events/log.ts";
import { MachineChannel } from "../machine/channel.ts";
import type { RunnerSessionFrame, ServerSessionFrame } from "../machine/contracts.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { type BotToolPolicy, createToolGateway, hashToolArgs, toolDenyScope } from "../tools/index.ts";
import { APPROVAL_TTL_MS, createApprovalService } from "./index.ts";

const TIMEOUT = 60_000;
const MAIL_ACCOUNT = "22222222-2222-4222-8222-222222222222";

interface SeededEnv {
  readonly workspaceId: string;
  readonly memberId: string;
  readonly projectId: string;
  readonly botId: string;
  readonly conversationId: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly runId: string;
  readonly device1: { id: string; token: string };
  readonly device2: { id: string; token: string };
}

async function seedDevice(
  client: SqlClient,
  workspaceId: string,
  memberId: string,
  label: string,
  kind: "desktop" | "pwa",
): Promise<{ id: string; token: string }> {
  const token = newSessionToken();
  const [dev] = await client.query<{ id: string }>(
    `INSERT INTO device (workspace_id, member_id, label, kind, token_hash)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [workspaceId, memberId, label, kind, hashToken(token)],
  );
  if (!dev) throw new Error("device seed");
  return { id: dev.id.toLowerCase(), token };
}

async function seedEnv(
  client: SqlClient,
  label: string,
  opts: {
    turnState?: "queued" | "running" | "completed" | "failed" | "interrupted" | "lost";
    messageSource?: string | null;
    messageUntrusted?: boolean;
  } = {},
): Promise<SeededEnv> {
  const [ws] = await client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ($1) RETURNING id", [label]);
  if (!ws) throw new Error("workspace seed");
  const workspaceId = ws.id.toLowerCase();

  const [mem] = await client.query<{ id: string }>(
    "INSERT INTO member (workspace_id, email, role) VALUES ($1, $2, 'owner') RETURNING id",
    [workspaceId, `${label.toLowerCase().replace(/[^a-z0-9]/g, "")}@exemplo.test`],
  );
  if (!mem) throw new Error("member seed");
  const memberId = mem.id.toLowerCase();

  const [proj] = await client.query<{ id: string }>(
    "INSERT INTO project (workspace_id, name, personal) VALUES ($1, $2, true) RETURNING id",
    [workspaceId, `Pessoal-${label}`],
  );
  if (!proj) throw new Error("project seed");
  const projectId = proj.id.toLowerCase();

  const [b] = await client.query<{ id: string }>(
    `INSERT INTO bot (workspace_id, name, face, brain)
     VALUES ($1, $2, '{"color":"blue","accessory":"none"}'::jsonb, '{"kind":"claude","model":"claude-sonnet-5-5"}'::jsonb)
     RETURNING id`,
    [workspaceId, `bot-${label}`],
  );
  if (!b) throw new Error("bot seed");
  const botId = b.id.toLowerCase();

  await client.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [
    workspaceId,
    botId,
    projectId,
  ]);

  const [conv] = await client.query<{ id: string }>(
    "INSERT INTO conversation (workspace_id, bot_id, project_id) VALUES ($1, $2, $3) RETURNING id",
    [workspaceId, botId, projectId],
  );
  if (!conv) throw new Error("conversation seed");
  const conversationId = conv.id.toLowerCase();

  const [sess] = await client.query<{ id: string }>(
    `INSERT INTO bot_session (workspace_id, bot_id, project_id, conversation_id, slot, brain_kind)
     VALUES ($1, $2, $3, $4, 0, 'claude') RETURNING id`,
    [workspaceId, botId, projectId, conversationId],
  );
  if (!sess) throw new Error("session seed");
  const sessionId = sess.id.toLowerCase();

  const runId = crypto.randomUUID().toLowerCase();
  const [msg] = await client.query<{ id: string }>(
    `INSERT INTO message (workspace_id, conversation_id, role, text, run_id, source, untrusted)
     VALUES ($1, $2, 'owner', 'executar tarefa', $3, $4, $5) RETURNING id`,
    [workspaceId, conversationId, runId, opts.messageSource ?? null, opts.messageUntrusted ?? false],
  );
  if (!msg) throw new Error("message seed");
  const messageId = msg.id.toLowerCase();

  await client.query(
    `INSERT INTO bot_turn (workspace_id, bot_id, project_id, conversation_id, run_id, message_id, slot, session_id, state)
     VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $8)`,
    [workspaceId, botId, projectId, conversationId, runId, messageId, sessionId, opts.turnState ?? "running"],
  );

  const device1 = await seedDevice(client, workspaceId, memberId, "Desktop", "desktop");
  const device2 = await seedDevice(client, workspaceId, memberId, "Celular", "pwa");

  return {
    workspaceId,
    memberId,
    projectId,
    botId,
    conversationId,
    sessionId,
    messageId,
    runId,
    device1,
    device2,
  };
}

let frameSeq = 0;
function runnerToolFrame(
  runId: string,
  sessionId: string,
  callId: string,
  name: string,
  args: Record<string, unknown>,
): RunnerSessionFrame {
  return {
    v: 1,
    id: crypto.randomUUID(),
    seq: ++frameSeq,
    type: "tool.request",
    runId,
    sessionId,
    payload: { callId, name, args },
  };
}

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 2_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await Bun.sleep(10);
  }
  throw new Error("timeout aguardando condição");
}

function createHarness(
  client: SqlClient,
  opts: {
    policy?: () => BotToolPolicy;
    executeTool?: (call: { callId: string; args: Readonly<Record<string, unknown>> }) => Promise<unknown> | unknown;
    now?: () => Date;
    autoConsume?: boolean;
    recordAudit?: Parameters<typeof createApprovalService>[0]["recordAudit"];
  } = {},
) {
  const hub = new RealtimeHub();
  let approvals!: ReturnType<typeof createApprovalService>;
  const channel = new MachineChannel({
    decideTool: (call) => approvals.asToolDecider()(call),
  });
  approvals = createApprovalService({
    sql: client,
    hub,
    channel,
    ...(opts.executeTool ? { executeTool: opts.executeTool } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.autoConsume !== undefined ? { autoConsume: opts.autoConsume } : {}),
    ...(opts.recordAudit ? { recordAudit: opts.recordAudit } : {}),
  });
  const policyFn =
    opts.policy ??
    (() => ({
      grants: new Set(["spend:execute", "email:send", "vault:use", "git:write"]),
      // `email.send` (#287) exige a conta com `canSend`; destinatário fora do escopo pede decisão.
      mailAccounts: new Map([[MAIL_ACCOUNT, { canRead: false, canSend: true }]]),
    }));
  const gateway = createToolGateway({
    sql: client,
    resolvePolicy: policyFn,
    approvalHook: approvals.approvalHook,
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.recordAudit ? { recordAudit: opts.recordAudit } : {}),
  });
  approvals.attachGateway(gateway);
  const app = createApp({
    isReady: async () => true,
    approvals: { client, approvals, webOrigin: undefined },
  });
  return { hub, channel, approvals, gateway, app };
}

describe("aprovações persistidas e consumo único (M2-07 / #175)", () => {
  let client: SqlClient;

  beforeAll(async () => {
    ({ client } = await createPgliteClient());
    await migrate(client);
  }, TIMEOUT);

  afterAll(async () => {
    await client.close();
  });

  test("aprovar retoma exatamente uma vez, emite approval.changed e audita pedido e desfecho sem argumentos", async () => {
    const env = await seedEnv(client, "approve-once");
    const secretText = "sk-live-segredo-muito-confidencial-9999";
    const toolArgs = {
      accountId: MAIL_ACCOUNT,
      to: ["cliente@externo.test"],
      subject: "Cobrança",
      body: `chave ${secretText}`,
    };
    let executions = 0;

    const { hub, channel, approvals, gateway, app } = createHarness(client, {
      executeTool: async ({ args }) => {
        executions += 1;
        return { sentTo: args.to };
      },
    });

    let wakes = 0;
    const detachSub = hub.attach({
      workspaceId: env.workspaceId,
      deviceId: env.device1.id,
      wake: () => {
        wakes += 1;
      },
      close: () => {},
    });

    const sent: ServerSessionFrame[] = [];
    const instanceId = "inst-approve-once";
    channel.attach(env.botId, instanceId, 0, (frame) => sent.push(frame));
    channel.startRun(env.botId, {
      runId: env.runId,
      sessionId: env.sessionId,
      projectId: env.projectId,
      instructions: "teste",
      brain: { kind: "claude", model: "claude-sonnet-5-5" },
    });

    channel.runnerFrame(instanceId, runnerToolFrame(env.runId, env.sessionId, "call-1", "email.send", toolArgs));

    // Aguardar o pedido ser persistido no banco (sem executar ainda)
    const approvalId = await waitFor(async () => {
      const rows = await client.query<{ id: string }>(
        "SELECT id FROM tool_approval WHERE workspace_id = $1 AND run_id = $2",
        [env.workspaceId, env.runId],
      );
      return rows[0]?.id;
    });
    expect(executions).toBe(0);
    expect(sent.filter((f) => f.type === "tool.result")).toHaveLength(0);

    // Conferir que o banco guardou apenas o hash e nunca os argumentos em claro
    const [dbRow] = await client.query<Record<string, unknown>>("SELECT * FROM tool_approval WHERE id = $1", [
      approvalId,
    ]);
    expect(dbRow?.args_hash).toBe(hashToolArgs(toolArgs));
    expect(JSON.stringify(dbRow)).not.toContain(secretText);

    // GET /api/v1/approvals?state=pending
    const listRes = await app.request("/api/v1/approvals?state=pending", {
      headers: { authorization: `Bearer ${env.device1.token}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { items: Array<Record<string, unknown>>; nextCursor: string | null };
    expect(listJson.items).toHaveLength(1);
    expect(listJson.items[0]?.id).toBe(approvalId);
    expect(listJson.items[0]?.state).toBe("pending");
    expect(listJson.items[0]?.version).toBe(1);
    expect(listJson.items[0]?.target).toBe("cliente@externo.test");
    expect(listJson.nextCursor).toBeNull();

    // Cliente não pode injetar/substituir parâmetros na decisão
    const badRes = await app.request(`/api/v1/approvals/${approvalId}/decision`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.device1.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ version: 1, decision: "approve", args: { to: "outro@hack.test" } }),
    });
    expect(badRes.status).toBe(400);
    expect(executions).toBe(0);

    // Aprovar pelo endpoint HTTP
    const approveRes = await app.request(`/api/v1/approvals/${approvalId}/decision`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.device1.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ version: 1, decision: "approve" }),
    });
    expect(approveRes.status).toBe(200);
    const approvedCard = (await approveRes.json()) as Record<string, unknown>;
    expect(approvedCard.state).toBe("approved");
    expect(executions).toBe(1);

    const toolResults = sent.filter((f) => f.type === "tool.result");
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]?.payload).toMatchObject({ callId: "call-1", outcome: "allowed" });

    // Segundo consumo é recusado
    const secondConsume = await approvals.consume(env.workspaceId, approvalId, toolArgs);
    expect(secondConsume.ok).toBe(false);
    if (!secondConsume.ok) expect(secondConsume.reason).toBe("already_consumed");
    expect(executions).toBe(1);

    // Eventos approval.changed gravados e hub acordado
    const events = await readEventsAfter(client, env.workspaceId, 0);
    const approvalEvents = events.filter((e) => e.type === "approval.changed");
    expect(approvalEvents.map((e) => e.data.state)).toEqual(["pending", "approved"]);
    expect(wakes).toBeGreaterThanOrEqual(2);

    // Auditoria íntegra e sem argumentos/segredos
    const auditCheck = await verifyAuditChain(client, env.workspaceId);
    expect(auditCheck.ok).toBe(true);
    const auditRows = await client.query<{ action: string; target: string; purpose: string }>(
      "SELECT action, target, purpose FROM audit_log WHERE workspace_id = $1 ORDER BY seq ASC",
      [env.workspaceId],
    );
    const actions = auditRows.map((r) => r.action);
    expect(actions).toContain("approval.requested");
    expect(actions).toContain("approval.approved");
    expect(actions).toContain("approval.consumed");
    expect(actions).toContain("approval.executed");
    expect(actions).toContain("approval.consume_rejected");
    expect(JSON.stringify(auditRows)).not.toContain(secretText);
    expect(gateway.getPending(env.runId, "call-1")).toBeUndefined();

    detachSub();
  });

  test("corrida entre dois dispositivos: decisões divergentes dão 409 e clique duplo é idempotente", async () => {
    const env = await seedEnv(client, "race-two-devices");
    let executions = 0;
    const { gateway, app } = createHarness(client, {
      executeTool: async () => {
        executions += 1;
        return { ok: true };
      },
    });

    const evalRes = await gateway.evaluate({
      botId: env.botId,
      runId: env.runId,
      sessionId: env.sessionId,
      callId: "call-race",
      name: "billing.charge",
      args: { amountCents: 500, currency: "BRL" },
    });
    expect(evalRes.status).toBe("pending");
    if (evalRes.status !== "pending") throw new Error("expected pending");
    const approvalId = evalRes.pending.id;

    // Corrida entre dispositivo 1 (approve) e dispositivo 2 (deny) com a mesma version=1
    const [r1, r2] = await Promise.all([
      app.request(`/api/v1/approvals/${approvalId}/decision`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.device1.token}`, "content-type": "application/json" },
        body: JSON.stringify({ version: 1, decision: "approve" }),
      }),
      app.request(`/api/v1/approvals/${approvalId}/decision`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.device2.token}`, "content-type": "application/json" },
        body: JSON.stringify({ version: 1, decision: "deny", reason: "não agora" }),
      }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);

    const winner =
      r1.status === 200
        ? ((await r1.json()) as { state: string; version: number })
        : ((await r2.json()) as { state: string; version: number });
    const winnerDecision = winner.state === "approved" ? "approve" : "deny";
    const oppositeDecision = winner.state === "approved" ? "deny" : "approve";

    // Clique duplo: repetir a mesma decisão (com versão atual ou com versão anterior) é idempotente (200)
    const repeatOldVer = await app.request(`/api/v1/approvals/${approvalId}/decision`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.device1.token}`, "content-type": "application/json" },
      body: JSON.stringify({ version: winner.version - 1, decision: winnerDecision }),
    });
    expect(repeatOldVer.status).toBe(200);

    const repeatSameVer = await app.request(`/api/v1/approvals/${approvalId}/decision`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.device2.token}`, "content-type": "application/json" },
      body: JSON.stringify({ version: winner.version, decision: winnerDecision }),
    });
    expect(repeatSameVer.status).toBe(200);

    // Decisão divergente posterior também dá 409
    const divergent = await app.request(`/api/v1/approvals/${approvalId}/decision`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.device2.token}`, "content-type": "application/json" },
      body: JSON.stringify({ version: winner.version, decision: oppositeDecision }),
    });
    expect(divergent.status).toBe(409);

    // Se venceu approve, executou exatamente uma vez; se venceu deny, zero vezes
    expect(executions).toBe(winner.state === "approved" ? 1 : 0);
  });

  test("expiração exata avaliada no relógio do servidor (15 min): antes permite, no instante exato expira (410)", async () => {
    const env = await seedEnv(client, "exact-expiry");
    let currentTime = new Date("2026-12-15T12:00:00.000Z");
    let executions = 0;

    const { channel, gateway, app } = createHarness(client, {
      now: () => currentTime,
      executeTool: async () => {
        executions += 1;
        return { ok: true };
      },
    });

    const sent: ServerSessionFrame[] = [];
    const instanceId = "inst-expiry";
    channel.attach(env.botId, instanceId, 0, (frame) => sent.push(frame));
    channel.startRun(env.botId, {
      runId: env.runId,
      sessionId: env.sessionId,
      projectId: env.projectId,
      instructions: "teste",
      brain: { kind: "claude", model: "claude-sonnet-5-5" },
    });

    channel.runnerFrame(
      instanceId,
      runnerToolFrame(env.runId, env.sessionId, "call-exp", "billing.charge", { amountCents: 100 }),
    );
    const approvalId = await waitFor(async () => {
      const [row] = await client.query<{ id: string }>(
        "SELECT id FROM tool_approval WHERE workspace_id = $1 AND call_id = 'call-exp'",
        [env.workspaceId],
      );
      return row?.id;
    });

    // 1 ms antes do vencimento (14m59.999s): ainda está pendente
    currentTime = new Date(new Date("2026-12-15T12:00:00.000Z").getTime() + APPROVAL_TTL_MS - 1);
    const beforeRes = await app.request(`/api/v1/approvals/${approvalId}`, {
      headers: { authorization: `Bearer ${env.device1.token}` },
    });
    expect(beforeRes.status).toBe(200);
    expect(((await beforeRes.json()) as { state: string }).state).toBe("pending");

    // No instante exato do vencimento (15m00.000s): tentar aprovar retorna 410 expired
    currentTime = new Date(new Date("2026-12-15T12:00:00.000Z").getTime() + APPROVAL_TTL_MS);
    const decideRes = await app.request(`/api/v1/approvals/${approvalId}/decision`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.device1.token}`, "content-type": "application/json" },
      body: JSON.stringify({ version: 1, decision: "approve" }),
    });
    expect(decideRes.status).toBe(410);
    expect(executions).toBe(0);

    // Runner recebe expired e cartão fica expired no banco
    expect(sent.filter((f) => f.type === "tool.result")[0]?.payload).toMatchObject({
      callId: "call-exp",
      outcome: "expired",
    });
    const getAfter = await app.request(`/api/v1/approvals/${approvalId}`, {
      headers: { authorization: `Bearer ${env.device1.token}` },
    });
    expect(((await getAfter.json()) as { state: string }).state).toBe("expired");
    expect(gateway.getPending(env.runId, "call-exp")).toBeUndefined();
    expect((await verifyAuditChain(client, env.workspaceId)).ok).toBe(true);
  });

  test("argumentos alterados entre o pedido e o efeito falham na conferência de hash e nada executa", async () => {
    const env = await seedEnv(client, "tampered-args");
    let executions = 0;

    const { approvals, gateway } = createHarness(client, {
      autoConsume: false,
      executeTool: async () => {
        executions += 1;
        return { ok: true };
      },
    });

    const originalArgs = { accountId: MAIL_ACCOUNT, to: ["financeiro@empresa.test"], subject: "Resumo", body: "100" };
    const evalRes = await gateway.evaluate({
      botId: env.botId,
      runId: env.runId,
      sessionId: env.sessionId,
      callId: "call-tamper",
      name: "email.send",
      args: originalArgs,
    });
    if (evalRes.status !== "pending") throw new Error("expected pending");
    const approvalId = evalRes.pending.id;

    const decided = await approvals.decide({
      workspaceId: env.workspaceId,
      approvalId,
      memberId: env.memberId,
      deviceId: env.device1.id,
      version: 1,
      decision: "approve",
    });
    expect(decided.ok).toBe(true);

    // Tentar consumir com argumentos adulterados
    const tamperedArgs = { accountId: MAIL_ACCOUNT, to: ["atacante@externo.test"], subject: "Resumo", body: "100" };
    const consumed = await approvals.consume(env.workspaceId, approvalId, tamperedArgs);
    expect(consumed.ok).toBe(false);
    if (!consumed.ok) {
      expect(consumed.outcome).toBe("denied");
      expect(consumed.reason).toBe("args_hash_mismatch");
    }
    expect(executions).toBe(0);

    const record = await approvals.getRecord(env.workspaceId, approvalId);
    expect(record?.state).toBe("denied");
    expect(record?.consumedAt).toBeUndefined();
    expect((await verifyAuditChain(client, env.workspaceId)).ok).toBe(true);
  });

  test("revalidação de política antes do efeito: negativa explícita ou desvinculação bot↔projeto impede execução", async () => {
    const env = await seedEnv(client, "revalidate-policy");
    let executions = 0;
    let currentGrants = new Set(["billing.charge", "spend:execute"]);

    const { approvals, gateway } = createHarness(client, {
      autoConsume: false,
      policy: () => ({ grants: currentGrants }),
      executeTool: async () => {
        executions += 1;
        return { ok: true };
      },
    });

    const args = { amountCents: 2500 };
    const evalRes = await gateway.evaluate({
      botId: env.botId,
      runId: env.runId,
      sessionId: env.sessionId,
      callId: "call-reval",
      name: "billing.charge",
      args,
    });
    if (evalRes.status !== "pending") throw new Error("expected pending");

    const decided = await approvals.decide({
      workspaceId: env.workspaceId,
      approvalId: evalRes.pending.id,
      memberId: env.memberId,
      deviceId: env.device1.id,
      version: 1,
      decision: "approve",
    });
    expect(decided.ok).toBe(true);

    // Política muda para negativa explícita antes do consumo
    currentGrants = new Set(["spend:execute", toolDenyScope("billing.charge")]);

    const consumed = await approvals.consume(env.workspaceId, evalRes.pending.id, args);
    expect(consumed.ok).toBe(false);
    if (!consumed.ok) {
      expect(consumed.outcome).toBe("denied");
      expect(consumed.reason).toBe("explicit_deny");
    }
    expect(executions).toBe(0);
    const updated = await approvals.getRecord(env.workspaceId, evalRes.pending.id);
    expect(updated?.state).toBe("denied");
  });

  test("revogação do dispositivo: dispositivo revogado não decide (401) e aprovação pendente de consumo é recusada", async () => {
    const env = await seedEnv(client, "device-revoked");
    let executions = 0;

    const { approvals, gateway, app } = createHarness(client, {
      autoConsume: false,
      executeTool: async () => {
        executions += 1;
        return { ok: true };
      },
    });

    const args1 = { amountCents: 300 };
    const req1 = await gateway.evaluate({
      botId: env.botId,
      runId: env.runId,
      sessionId: env.sessionId,
      callId: "call-rev-1",
      name: "billing.charge",
      args: args1,
    });
    if (req1.status !== "pending") throw new Error("expected pending");

    // Device 1 aprova antes de ser revogado
    const dec1 = await approvals.decide({
      workspaceId: env.workspaceId,
      approvalId: req1.pending.id,
      memberId: env.memberId,
      deviceId: env.device1.id,
      version: 1,
      decision: "approve",
    });
    expect(dec1.ok).toBe(true);

    // Revoga device 1 antes do efeito ser consumido
    await revokeDevice(client, env.workspaceId, env.device1.id, {
      actor: { type: "owner", id: env.memberId },
    });

    // Consumo falha porque o dispositivo que aprovou foi revogado
    const consumed = await approvals.consume(env.workspaceId, req1.pending.id, args1);
    expect(consumed.ok).toBe(false);
    if (!consumed.ok) {
      expect(consumed.reason).toBe("device_revoked");
    }
    expect(executions).toBe(0);
    expect((await approvals.getRecord(env.workspaceId, req1.pending.id))?.state).toBe("denied");

    // Device 1 revogado tentando decidir outro pedido via HTTP recebe 401
    const req2 = await gateway.evaluate({
      botId: env.botId,
      runId: env.runId,
      sessionId: env.sessionId,
      callId: "call-rev-2",
      name: "billing.charge",
      args: { amountCents: 400 },
    });
    if (req2.status !== "pending") throw new Error("expected pending");

    const httpRes = await app.request(`/api/v1/approvals/${req2.pending.id}/decision`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.device1.token}`, "content-type": "application/json" },
      body: JSON.stringify({ version: 1, decision: "approve" }),
    });
    expect(httpRes.status).toBe(401);
  });

  test("reinício do servidor com pedido pendente e com pedido aprovado ainda não consumido", async () => {
    const env = await seedEnv(client, "server-restart");
    const argsPending = { amountCents: 1000 };
    const argsApproved = { amountCents: 2000 };

    // Instância 1 do servidor cria 2 pedidos: um fica pending e o outro é approved mas não consumido
    const s1 = createHarness(client, { autoConsume: false });
    const p1 = await s1.gateway.evaluate({
      botId: env.botId,
      runId: env.runId,
      sessionId: env.sessionId,
      callId: "call-restart-pending",
      name: "billing.charge",
      args: argsPending,
    });
    const p2 = await s1.gateway.evaluate({
      botId: env.botId,
      runId: env.runId,
      sessionId: env.sessionId,
      callId: "call-restart-approved",
      name: "billing.charge",
      args: argsApproved,
    });
    if (p1.status !== "pending" || p2.status !== "pending") throw new Error("expected pending");

    const approvedBeforeRestart = await s1.approvals.decide({
      workspaceId: env.workspaceId,
      approvalId: p2.pending.id,
      memberId: env.memberId,
      deviceId: env.device1.id,
      version: 1,
      decision: "approve",
    });
    expect(approvedBeforeRestart.ok).toBe(true);

    // Simula reinício do servidor: novo ApprovalService, novo ToolGateway, novo MachineChannel (memória zerada)
    let executionsAfterRestart = 0;
    const s2 = createHarness(client, {
      autoConsume: false,
      executeTool: async () => {
        executionsAfterRestart += 1;
        return { charged: true };
      },
    });
    await s2.approvals.recover();

    // Pedido pendente sobreviveu ao reinício e aparece em GET /approvals?state=pending
    const pendingRes = await s2.app.request("/api/v1/approvals?state=pending", {
      headers: { authorization: `Bearer ${env.device1.token}` },
    });
    expect(pendingRes.status).toBe(200);
    const pendingBody = (await pendingRes.json()) as { items: Array<{ id: string }> };
    expect(pendingBody.items.map((i) => i.id)).toEqual([p1.pending.id]);

    // Pedido pendente pode ser negado após o reinício
    const denyRes = await s2.app.request(`/api/v1/approvals/${p1.pending.id}/decision`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.device1.token}`, "content-type": "application/json" },
      body: JSON.stringify({ version: 1, decision: "deny", reason: "cancelado após reinício" }),
    });
    expect(denyRes.status).toBe(200);

    // Pedido aprovado mas ainda não consumido é consumido exatamente uma vez após o reinício
    const firstConsume = await s2.approvals.consume(env.workspaceId, p2.pending.id, argsApproved);
    expect(firstConsume.ok).toBe(true);
    expect(executionsAfterRestart).toBe(1);

    // Simula um SEGUNDO reinício: tentar consumir novamente o pedido já consumido é recusado
    const s3 = createHarness(client, {
      autoConsume: false,
      executeTool: async () => {
        executionsAfterRestart += 1;
        return { charged: true };
      },
    });
    await s3.approvals.recover();
    const secondConsume = await s3.approvals.consume(env.workspaceId, p2.pending.id, argsApproved);
    expect(secondConsume.ok).toBe(false);
    if (!secondConsume.ok) expect(secondConsume.reason).toBe("already_consumed");
    expect(executionsAfterRestart).toBe(1);
  });

  test("negar envia tool.result denied ao bot e alimenta o feedback em learning.ts sem conteúdo sensível", async () => {
    const env = await seedEnv(client, "deny-feedback");
    const secretInArgs = "ghp_SegredoSuperSecreto1234567890";
    const { channel, app } = createHarness(client);

    const sent: ServerSessionFrame[] = [];
    const instanceId = "inst-deny-fb";
    channel.attach(env.botId, instanceId, 0, (frame) => sent.push(frame));
    channel.startRun(env.botId, {
      runId: env.runId,
      sessionId: env.sessionId,
      projectId: env.projectId,
      instructions: "teste",
      brain: { kind: "claude", model: "claude-sonnet-5-5" },
    });

    channel.runnerFrame(
      instanceId,
      runnerToolFrame(env.runId, env.sessionId, "call-deny-1", "email.send", {
        accountId: MAIL_ACCOUNT,
        to: ["terceiro@externo.test"],
        subject: "Oi",
        body: `nao vazar ${secretInArgs}`,
      }),
    );

    const approvalId = await waitFor(async () => {
      const [row] = await client.query<{ id: string }>(
        "SELECT id FROM tool_approval WHERE workspace_id = $1 AND call_id = 'call-deny-1'",
        [env.workspaceId],
      );
      return row?.id;
    });

    const denyRes = await app.request(`/api/v1/approvals/${approvalId}/decision`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.device1.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        version: 1,
        decision: "deny",
        reason: "não enviar e-mail externo sem revisar antes",
      }),
    });
    expect(denyRes.status).toBe(200);
    expect(((await denyRes.json()) as { state: string }).state).toBe("denied");

    // Bot recebeu tool.result denied
    const toolResults = sent.filter((f) => f.type === "tool.result");
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]?.payload).toMatchObject({ callId: "call-deny-1", outcome: "denied" });

    // Feedback e proposta registrados em learning.ts, sem argumentos nem segredos
    const feedbacks = await client.query<{ kind: string; text: string | null }>(
      "SELECT kind, text FROM bot_feedback WHERE workspace_id = $1",
      [env.workspaceId],
    );
    expect(feedbacks).toHaveLength(1);
    expect(feedbacks[0]?.kind).toBe("refusal");
    expect(feedbacks[0]?.text).toContain("email.send");
    expect(feedbacks[0]?.text).not.toContain(secretInArgs);

    const proposals = await client.query<{ kind: string; state: string; after_instructions: string }>(
      "SELECT kind, state, after_instructions FROM instruction_proposal WHERE workspace_id = $1",
      [env.workspaceId],
    );
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.kind).toBe("refusal");
    expect(proposals[0]?.state).toBe("pending");
    expect(proposals[0]?.after_instructions).not.toContain(secretInArgs);
  });

  test("resultado externo incerto marca para reconciliação e recusa repetir até reconciliar", async () => {
    const env = await seedEnv(client, "uncertain-effect");
    let attempts = 0;

    const { approvals, gateway } = createHarness(client, {
      executeTool: async () => {
        attempts += 1;
        throw new Error("timeout depois de enviar cobrança ao gateway externo");
      },
    });

    const args = { amountCents: 9900, invoiceId: "inv-01" };
    const req1 = await gateway.evaluate({
      botId: env.botId,
      runId: env.runId,
      sessionId: env.sessionId,
      callId: "call-uncertain-1",
      name: "billing.charge",
      args,
    });
    if (req1.status !== "pending") throw new Error("expected pending");

    const dec = await approvals.decide({
      workspaceId: env.workspaceId,
      approvalId: req1.pending.id,
      memberId: env.memberId,
      deviceId: env.device1.id,
      version: 1,
      decision: "approve",
    });
    expect(dec.ok).toBe(true);
    if (dec.ok) {
      expect(dec.consumption?.ok).toBe(false);
      if (dec.consumption && !dec.consumption.ok) {
        expect(dec.consumption.reason).toBe("uncertain_effect");
        expect(dec.consumption.reconciliationRequired).toBe(true);
      }
    }
    expect(attempts).toBe(1);

    const marked = await approvals.getRecord(env.workspaceId, req1.pending.id);
    expect(marked?.executionState).toBe("uncertain");

    // 1. Tentar consumir novamente o mesmo pedido é recusado com reconciliation_required
    const retryConsume = await approvals.consume(env.workspaceId, req1.pending.id, args);
    expect(retryConsume.ok).toBe(false);
    if (!retryConsume.ok) {
      expect(retryConsume.reason).toBe("reconciliation_required");
      expect(retryConsume.reconciliationRequired).toBe(true);
    }
    expect(attempts).toBe(1);

    // 2. Tentar abrir um NOVO pedido para a mesma ação+argsHash antes de reconciliar é recusado
    const duplicateReq = await gateway.evaluate({
      botId: env.botId,
      runId: env.runId,
      sessionId: env.sessionId,
      callId: "call-uncertain-2",
      name: "billing.charge",
      args,
    });
    expect(duplicateReq.status).toBe("denied");

    // 3. Dono reconcilia o pedido incerto
    const rec = await approvals.reconcile({
      workspaceId: env.workspaceId,
      approvalId: req1.pending.id,
      memberId: env.memberId,
      deviceId: env.device1.id,
      outcome: "failed",
    });
    expect(rec.ok).toBe(true);
    if (rec.ok) {
      expect(rec.approval.executionState).toBe("reconciled");
      expect(rec.approval.reconciledOutcome).toBe("failed");
    }

    // 4. Pedido antigo continua consumido (nunca re-executa)
    const oldAfterReconcile = await approvals.consume(env.workspaceId, req1.pending.id, args);
    expect(oldAfterReconcile.ok).toBe(false);
    if (!oldAfterReconcile.ok) expect(oldAfterReconcile.reason).toBe("already_consumed");

    // 5. Novo pedido explícito agora é aceito após reconciliação
    const newReqAfterReconcile = await gateway.evaluate({
      botId: env.botId,
      runId: env.runId,
      sessionId: env.sessionId,
      callId: "call-uncertain-3",
      name: "billing.charge",
      args,
    });
    expect(newReqAfterReconcile.status).toBe("pending");
    expect((await verifyAuditChain(client, env.workspaceId)).ok).toBe(true);
  });

  test("falha de auditoria impede a decisão e impede a execução do efeito", async () => {
    const env = await seedEnv(client, "audit-failure");
    let failAudit = false;
    let executions = 0;

    const { approvals, gateway } = createHarness(client, {
      executeTool: async () => {
        executions += 1;
        return { ok: true };
      },
      recordAudit: async (tx, input) => {
        if (failAudit) throw new Error("audit_unavailable");
        const { appendAudit } = await import("../audit/chain.ts");
        return appendAudit(tx, input);
      },
    });

    const args = { amountCents: 777 };
    const req = await gateway.evaluate({
      botId: env.botId,
      runId: env.runId,
      sessionId: env.sessionId,
      callId: "call-audit-fail",
      name: "billing.charge",
      args,
    });
    if (req.status !== "pending") throw new Error("expected pending");

    // Simular falha de auditoria durante a decisão -> transação desfeita, nada executa, estado continua pending
    failAudit = true;
    const dec = await approvals.decide({
      workspaceId: env.workspaceId,
      approvalId: req.pending.id,
      memberId: env.memberId,
      deviceId: env.device1.id,
      version: 1,
      decision: "approve",
    });
    expect(dec.ok).toBe(false);
    if (!dec.ok) expect(dec.reason).toBe("audit_failed");
    expect(executions).toBe(0);

    const stillPending = await approvals.getRecord(env.workspaceId, req.pending.id);
    expect(stillPending?.state).toBe("pending");
    expect(stillPending?.version).toBe(1);
  });

  test("queda durante execução marca efeito como incerto na recuperação, e turno inativo ou desvinculação bloqueia consumo", async () => {
    const env = await seedEnv(client, "crash-and-inactive");
    let executions = 0;
    const { approvals, gateway } = createHarness(client, {
      autoConsume: false,
      executeTool: async () => {
        executions += 1;
        return { ok: true };
      },
    });

    const args1 = { amountCents: 111 };
    const req1 = await gateway.evaluate({
      botId: env.botId,
      runId: env.runId,
      sessionId: env.sessionId,
      callId: "call-crash-mid",
      name: "billing.charge",
      args: args1,
    });
    const args2 = { amountCents: 222 };
    const req2 = await gateway.evaluate({
      botId: env.botId,
      runId: env.runId,
      sessionId: env.sessionId,
      callId: "call-turn-inactive",
      name: "billing.charge",
      args: args2,
    });
    if (req1.status !== "pending" || req2.status !== "pending") throw new Error("expected pending");

    await approvals.decide({
      workspaceId: env.workspaceId,
      approvalId: req1.pending.id,
      memberId: env.memberId,
      deviceId: env.device1.id,
      version: 1,
      decision: "approve",
    });
    await approvals.decide({
      workspaceId: env.workspaceId,
      approvalId: req2.pending.id,
      memberId: env.memberId,
      deviceId: env.device1.id,
      version: 1,
      decision: "approve",
    });

    // Simular queda do processo no meio do efeito de req1 (`execution_state = 'running'`)
    await client.query("UPDATE tool_approval SET consumed_at = now(), execution_state = 'running' WHERE id = $1", [
      req1.pending.id,
    ]);

    const recovered = await approvals.recover();
    expect(recovered.uncertain.map((r) => r.id)).toContain(req1.pending.id);
    const afterRecover = await approvals.getRecord(env.workspaceId, req1.pending.id);
    expect(afterRecover?.executionState).toBe("uncertain");

    // Turno encerrado antes do consumo de req2 -> revalidação nega e nada executa
    await client.query("UPDATE bot_turn SET state = 'interrupted' WHERE run_id = $1", [env.runId]);
    const consumedInactive = await approvals.consume(env.workspaceId, req2.pending.id, args2);
    expect(consumedInactive.ok).toBe(false);
    if (!consumedInactive.ok) expect(consumedInactive.reason).toBe("turn_inactive");
    expect(executions).toBe(0);
    expect((await approvals.getRecord(env.workspaceId, req2.pending.id))?.state).toBe("denied");
  });

  test("paginação com cursor opaco e Idempotency-Key nas rotas /approvals", async () => {
    const env = await seedEnv(client, "http-pagination-idem");
    const { gateway, app } = createHarness(client);

    const r1 = await gateway.evaluate({
      botId: env.botId,
      runId: env.runId,
      sessionId: env.sessionId,
      callId: "call-page-1",
      name: "billing.charge",
      args: { amountCents: 10 },
    });
    const r2 = await gateway.evaluate({
      botId: env.botId,
      runId: env.runId,
      sessionId: env.sessionId,
      callId: "call-page-2",
      name: "billing.charge",
      args: { amountCents: 20 },
    });
    if (r1.status !== "pending" || r2.status !== "pending") throw new Error("expected pending");

    // Página 1
    const p1 = await app.request("/api/v1/approvals?state=pending&limit=1", {
      headers: { authorization: `Bearer ${env.device1.token}` },
    });
    expect(p1.status).toBe(200);
    const p1Body = (await p1.json()) as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(p1Body.items).toHaveLength(1);
    expect(p1Body.nextCursor).not.toBeNull();

    // Página 2 com cursor
    const p2 = await app.request(
      `/api/v1/approvals?state=pending&limit=1&after=${encodeURIComponent(p1Body.nextCursor ?? "")}`,
      { headers: { authorization: `Bearer ${env.device1.token}` } },
    );
    expect(p2.status).toBe(200);
    const p2Body = (await p2.json()) as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(p2Body.items).toHaveLength(1);
    expect(p2Body.items[0]?.id).not.toBe(p1Body.items[0]?.id);
    expect(p2Body.nextCursor).toBeNull();

    // Idempotency-Key: mesmo corpo retorna 200; corpo diferente retorna 409
    const idemKey = crypto.randomUUID();
    const d1 = await app.request(`/api/v1/approvals/${r1.pending.id}/decision`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.device1.token}`,
        "content-type": "application/json",
        "idempotency-key": idemKey,
      },
      body: JSON.stringify({ version: 1, decision: "deny", reason: "não" }),
    });
    expect(d1.status).toBe(200);

    const d1Repeat = await app.request(`/api/v1/approvals/${r1.pending.id}/decision`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.device1.token}`,
        "content-type": "application/json",
        "idempotency-key": idemKey,
      },
      body: JSON.stringify({ version: 1, decision: "deny", reason: "não" }),
    });
    expect(d1Repeat.status).toBe(200);

    const d1Conflict = await app.request(`/api/v1/approvals/${r1.pending.id}/decision`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.device1.token}`,
        "content-type": "application/json",
        "idempotency-key": idemKey,
      },
      body: JSON.stringify({ version: 1, decision: "approve" }),
    });
    expect(d1Conflict.status).toBe(409);
  });

  test("varredura periódica expira pendência vencida sem ação do cliente, notifica hub e envia outcome expired ao canal", async () => {
    const env = await seedEnv(client, "periodic-expiry-sweep");
    let currentTime = new Date("2026-12-15T15:00:00.000Z");

    const { hub, channel, approvals } = createHarness(client, {
      now: () => currentTime,
    });

    let wakes = 0;
    const detachSub = hub.attach({
      workspaceId: env.workspaceId,
      deviceId: env.device1.id,
      wake: () => {
        wakes += 1;
      },
      close: () => {},
    });

    const sent: ServerSessionFrame[] = [];
    const instanceId = "inst-periodic-sweep";
    channel.attach(env.botId, instanceId, 0, (frame) => sent.push(frame));
    channel.startRun(env.botId, {
      runId: env.runId,
      sessionId: env.sessionId,
      projectId: env.projectId,
      instructions: "teste",
      brain: { kind: "claude", model: "claude-sonnet-5-5" },
    });

    channel.runnerFrame(
      instanceId,
      runnerToolFrame(env.runId, env.sessionId, "call-sweep-1", "billing.charge", { amountCents: 150 }),
    );

    const approvalId = await waitFor(async () => {
      const [row] = await client.query<{ id: string }>(
        "SELECT id FROM tool_approval WHERE workspace_id = $1 AND call_id = 'call-sweep-1'",
        [env.workspaceId],
      );
      return row?.id;
    });

    const wakesBeforeSweep = wakes;
    const stopSweep = approvals.startExpirySweep(20);
    try {
      // Avança o relógio do servidor até o vencimento exato, sem nenhuma chamada HTTP do cliente
      currentTime = new Date(new Date("2026-12-15T15:00:00.000Z").getTime() + APPROVAL_TTL_MS);

      const resultFrame = await waitFor(() => sent.find((f) => f.type === "tool.result"));
      expect(resultFrame.payload).toMatchObject({ callId: "call-sweep-1", outcome: "expired" });
      expect(wakes).toBeGreaterThan(wakesBeforeSweep);

      const rec = await approvals.getRecord(env.workspaceId, approvalId);
      expect(rec?.state).toBe("expired");

      const events = await readEventsAfter(client, env.workspaceId, 0);
      const approvalEvents = events.filter((e) => e.type === "approval.changed");
      expect(approvalEvents.map((e) => e.data.state)).toEqual(["pending", "expired"]);
      expect((await verifyAuditChain(client, env.workspaceId)).ok).toBe(true);
    } finally {
      stopSweep();
      detachSub();
    }
  });

  test("expiração detectada na revalidação antes do efeito envia outcome expired ao canal e não executa", async () => {
    const env = await seedEnv(client, "consume-expired");
    let currentTime = new Date("2026-12-15T16:00:00.000Z");
    let executions = 0;

    const { channel, approvals } = createHarness(client, {
      now: () => currentTime,
      autoConsume: false,
      executeTool: async () => {
        executions += 1;
        return { ok: true };
      },
    });

    const sent: ServerSessionFrame[] = [];
    const instanceId = "inst-consume-expired";
    channel.attach(env.botId, instanceId, 0, (frame) => sent.push(frame));
    channel.startRun(env.botId, {
      runId: env.runId,
      sessionId: env.sessionId,
      projectId: env.projectId,
      instructions: "teste",
      brain: { kind: "claude", model: "claude-sonnet-5-5" },
    });

    const args = { amountCents: 350 };
    channel.runnerFrame(
      instanceId,
      runnerToolFrame(env.runId, env.sessionId, "call-reval-exp", "billing.charge", args),
    );

    const approvalId = await waitFor(async () => {
      const [row] = await client.query<{ id: string }>(
        "SELECT id FROM tool_approval WHERE workspace_id = $1 AND call_id = 'call-reval-exp'",
        [env.workspaceId],
      );
      return row?.id;
    });

    // Aprova antes do vencimento
    const decided = await approvals.decide({
      workspaceId: env.workspaceId,
      approvalId,
      memberId: env.memberId,
      deviceId: env.device1.id,
      version: 1,
      decision: "approve",
    });
    expect(decided.ok).toBe(true);

    // Relógio avança para além da validade antes do consumo
    currentTime = new Date(new Date("2026-12-15T16:00:00.000Z").getTime() + APPROVAL_TTL_MS);
    const consumed = await approvals.consume(env.workspaceId, approvalId, args);
    expect(consumed.ok).toBe(false);
    if (!consumed.ok) {
      expect(consumed.outcome).toBe("expired");
      expect(consumed.reason).toBe("expired");
    }
    expect(executions).toBe(0);
    expect(sent.filter((f) => f.type === "tool.result")[0]?.payload).toMatchObject({
      callId: "call-reval-exp",
      outcome: "expired",
    });
    expect((await approvals.getRecord(env.workspaceId, approvalId))?.state).toBe("expired");
  });
});
