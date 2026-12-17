import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { insertPendingApproval } from "../approvals/store.ts";
import { verifyAuditChain } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { MachineChannel } from "../machine/channel.ts";
import type { RunnerSessionFrame, ServerSessionFrame } from "../machine/contracts.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import {
  ALL_TOOLS,
  type BotToolPolicy,
  classDenyScope,
  createToolCatalog,
  createToolGateway,
  hashToolArgs,
  type PendingToolCall,
  scopeDenyScope,
  toolAllowScope,
  toolDenyScope,
} from "./index.ts";

const TIMEOUT = 60_000;
// Conta de e-mail com `canSend` (#287): `email.send` exige a conta e o escopo é `<conta>:<padrão>`.
const MAIL = "33333333-3333-4333-8333-333333333333";
const MAIL_ACCOUNTS = new Map([[MAIL, { canRead: false, canSend: true }]]);
const mail = (to: string, body = "Corpo") => ({ accountId: MAIL, to: [to], subject: "Resumo", body });

interface SeededTurn {
  readonly workspaceId: string;
  readonly projectId: string;
  readonly botId: string;
  readonly conversationId: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly runId: string;
}

async function seedWorkspace(client: SqlClient, label: string): Promise<{ workspaceId: string; projectId: string }> {
  const [ws] = await client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ($1) RETURNING id", [label]);
  if (!ws) throw new Error("workspace seed");
  const [proj] = await client.query<{ id: string }>(
    "INSERT INTO project (workspace_id, name, personal) VALUES ($1, $2, true) RETURNING id",
    [ws.id, `Pessoal-${label}`],
  );
  if (!proj) throw new Error("project seed");
  return { workspaceId: ws.id, projectId: proj.id };
}

async function seedProject(client: SqlClient, workspaceId: string, name: string): Promise<string> {
  const [proj] = await client.query<{ id: string }>(
    "INSERT INTO project (workspace_id, name, personal) VALUES ($1, $2, false) RETURNING id",
    [workspaceId, name],
  );
  if (!proj) throw new Error("project seed");
  return proj.id;
}

async function seedBot(client: SqlClient, workspaceId: string, name: string): Promise<string> {
  const [b] = await client.query<{ id: string }>(
    `INSERT INTO bot (workspace_id, name, face, brain)
     VALUES ($1, $2, '{"color":"blue","accessory":"none"}'::jsonb, '{"kind":"claude","model":"claude-sonnet-5-5"}'::jsonb)
     RETURNING id`,
    [workspaceId, name],
  );
  if (!b) throw new Error("bot seed");
  return b.id;
}

async function linkBotProject(client: SqlClient, workspaceId: string, botId: string, projectId: string): Promise<void> {
  await client.query(
    "INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    [workspaceId, botId, projectId],
  );
}

async function seedTurn(
  client: SqlClient,
  opts: {
    label: string;
    state?: "queued" | "running" | "completed" | "failed" | "interrupted" | "lost";
    messageSource?: string | null;
    messageUntrusted?: boolean;
  },
): Promise<SeededTurn> {
  const { workspaceId, projectId } = await seedWorkspace(client, opts.label);
  const botId = await seedBot(client, workspaceId, `bot-${opts.label}`);
  await linkBotProject(client, workspaceId, botId, projectId);

  const [conv] = await client.query<{ id: string }>(
    "INSERT INTO conversation (workspace_id, bot_id, project_id) VALUES ($1, $2, $3) RETURNING id",
    [workspaceId, botId, projectId],
  );
  if (!conv) throw new Error("conversation seed");

  const [sess] = await client.query<{ id: string }>(
    `INSERT INTO bot_session (workspace_id, bot_id, project_id, conversation_id, slot, brain_kind)
     VALUES ($1, $2, $3, $4, 0, 'claude') RETURNING id`,
    [workspaceId, botId, projectId, conv.id],
  );
  if (!sess) throw new Error("session seed");

  const runId = crypto.randomUUID();
  const [msg] = await client.query<{ id: string }>(
    `INSERT INTO message (workspace_id, conversation_id, role, text, run_id, source, untrusted)
     VALUES ($1, $2, 'owner', 'comando de teste', $3, $4, $5) RETURNING id`,
    [workspaceId, conv.id, runId, opts.messageSource ?? null, opts.messageUntrusted ?? false],
  );
  if (!msg) throw new Error("message seed");

  await client.query(
    `INSERT INTO bot_turn (workspace_id, bot_id, project_id, conversation_id, run_id, message_id, slot, session_id, state)
     VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $8)`,
    [workspaceId, botId, projectId, conv.id, runId, msg.id, sess.id, opts.state ?? "running"],
  );

  return {
    workspaceId,
    projectId,
    botId,
    conversationId: conv.id,
    sessionId: sess.id,
    messageId: msg.id,
    runId,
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

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 2_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value !== undefined) return value;
    await Bun.sleep(10);
  }
  throw new Error("timeout aguardando condição");
}

describe("gateway de autorização de ferramentas (M2-07 / #174)", () => {
  let client: SqlClient;

  beforeAll(async () => {
    ({ client } = await createPgliteClient());
    await migrate(client);
  }, TIMEOUT);

  afterAll(async () => {
    await client.close();
  });

  test("catálogo recusa nomes inválidos, duplicados e comandos de host na construção", () => {
    expect(() => createToolCatalog([{ name: "bash", toolClass: "read", scope: "x:read" }])).toThrow();
    expect(() => createToolCatalog([{ name: "docker.exec", toolClass: "read", scope: "x:read" }])).toThrow();
    expect(() => createToolCatalog([{ name: "INVALID NAME", toolClass: "read", scope: "x:read" }])).toThrow();
    expect(() =>
      createToolCatalog([
        { name: "memory.search", toolClass: "read", scope: "memory:read" },
        { name: "memory.search", toolClass: "read", scope: "memory:read" },
      ]),
    ).toThrow();
  });

  test("tentativa direta pelo runner: ferramenta desconhecida, comando de host e ferramenta fora da política são negados", async () => {
    const turn = await seedTurn(client, { label: "RunnerDireto" });
    let executed = 0;
    const gateway = createToolGateway({
      sql: client,
      resolvePolicy: () => ({ grants: new Set(["memory:read"]) }),
      executeTool: () => {
        executed += 1;
        return { ok: true };
      },
    });

    const channel = new MachineChannel({ decideTool: gateway.asToolDecider() });
    const instanceId = crypto.randomUUID();
    const sent: ServerSessionFrame[] = [];
    channel.attach(turn.botId, instanceId, 0, (f) => void sent.push(f));
    channel.startRun(turn.botId, {
      runId: turn.runId,
      sessionId: turn.sessionId,
      projectId: turn.projectId,
      instructions: "prefixo",
      brain: { kind: "claude", model: "claude-sonnet-5-5" },
    });

    // 1. Ferramenta desconhecida
    channel.runnerFrame(instanceId, runnerToolFrame(turn.runId, turn.sessionId, "c-unknown", "invented.tool", {}));
    // 2. Comando de host (mesmo que o runner tenha sido contornado)
    channel.runnerFrame(instanceId, runnerToolFrame(turn.runId, turn.sessionId, "c-host", "bash", { cmd: "id" }));
    channel.runnerFrame(instanceId, runnerToolFrame(turn.runId, turn.sessionId, "c-ssh", "ssh.connect", {}));
    // 3. Ferramenta conhecida, mas fora da política do bot (sem files:write)
    channel.runnerFrame(
      instanceId,
      runnerToolFrame(turn.runId, turn.sessionId, "c-policy", "files.write", { path: "a.txt" }),
    );

    const results = await waitFor(() => {
      const r = sent.filter((f) => f.type === "tool.result");
      return r.length === 4 ? r : undefined;
    });

    expect(results.map((r) => r.payload)).toEqual([
      { callId: "c-unknown", outcome: "denied" },
      { callId: "c-host", outcome: "denied" },
      { callId: "c-ssh", outcome: "denied" },
      { callId: "c-policy", outcome: "denied" },
    ]);
    expect(executed).toBe(0);

    // Também valida nome inválido e argumentos inválidos direto no gateway.
    const badName = await gateway.evaluate({
      botId: turn.botId,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: "c-bad-name",
      name: "../etc/passwd",
      args: {},
    });
    expect(badName).toMatchObject({ status: "denied", outcome: "denied", reason: "invalid_name" });

    const badArgs = await gateway.evaluate({
      botId: turn.botId,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: "c-bad-args",
      name: "memory.search",
      args: ["nao-e-objeto"],
    });
    expect(badArgs).toMatchObject({ status: "denied", outcome: "denied", reason: "invalid_args" });

    const chain = await verifyAuditChain(client, turn.workspaceId);
    expect(chain.ok).toBe(true);
    expect(chain.checked).toBe(6);
  });

  test("escopo incorreto: run de outro bot, projeto sem vínculo, turno encerrado e sessão divergente são negados", async () => {
    const turn = await seedTurn(client, { label: "EscopoIncorreto" });
    const otherBotId = await seedBot(client, turn.workspaceId, "bot-intruso");
    const unlinkedProjectId = await seedProject(client, turn.workspaceId, "ProjetoSemVinculo");

    let executed = 0;
    const gateway = createToolGateway({
      sql: client,
      resolvePolicy: () => ({ grants: new Set([ALL_TOOLS]) }),
      executeTool: () => {
        executed += 1;
        return { ok: true };
      },
    });

    // 1. Run pertence a outro bot; mesmo passando botId do dono nos argumentos, o servidor infere pela conexão.
    const wrongBot = await gateway.evaluate({
      botId: otherBotId,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: "c-other-bot",
      name: "memory.search",
      args: { botId: turn.botId, query: "segredo" },
    });
    expect(wrongBot).toMatchObject({ status: "denied", outcome: "denied", reason: "run_bot_mismatch" });
    expect(wrongBot.audit?.botId).toBe(otherBotId.toLowerCase());

    // 2. Tentativa de acessar projeto sem vínculo em bot_project via argumento.
    const wrongProject = await gateway.evaluate({
      botId: turn.botId,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: "c-unlinked-proj",
      name: "memory.search",
      args: { projectId: unlinkedProjectId },
    });
    expect(wrongProject).toMatchObject({ status: "denied", outcome: "denied", reason: "bot_not_in_project" });

    // 3. Sessão divergente.
    const wrongSession = await gateway.evaluate({
      botId: turn.botId,
      runId: turn.runId,
      sessionId: crypto.randomUUID(),
      callId: "c-wrong-session",
      name: "memory.search",
      args: {},
    });
    expect(wrongSession).toMatchObject({ status: "denied", outcome: "denied", reason: "session_mismatch" });

    // 4. Turno encerrado (completed) e turno na fila (queued).
    const completedTurn = await seedTurn(client, { label: "TurnoEncerrado", state: "completed" });
    const ended = await gateway.evaluate({
      botId: completedTurn.botId,
      runId: completedTurn.runId,
      sessionId: completedTurn.sessionId,
      callId: "c-ended",
      name: "memory.search",
      args: {},
    });
    expect(ended).toMatchObject({ status: "denied", outcome: "denied", reason: "turn_inactive" });

    const queuedTurn = await seedTurn(client, { label: "TurnoFila", state: "queued" });
    const queued = await gateway.evaluate({
      botId: queuedTurn.botId,
      runId: queuedTurn.runId,
      sessionId: queuedTurn.sessionId,
      callId: "c-queued",
      name: "memory.search",
      args: {},
    });
    expect(queued).toMatchObject({ status: "denied", outcome: "denied", reason: "turn_inactive" });

    // 5. Vínculo removido em bot_project impede qualquer chamada subsequente.
    await client.query("DELETE FROM bot_project WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3", [
      turn.workspaceId,
      turn.botId,
      turn.projectId,
    ]);
    const afterUnlink = await gateway.evaluate({
      botId: turn.botId,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: "c-after-unlink",
      name: "memory.search",
      args: {},
    });
    expect(afterUnlink).toMatchObject({ status: "denied", outcome: "denied", reason: "unknown_run" });

    expect(executed).toBe(0);
    expect((await verifyAuditChain(client, turn.workspaceId)).ok).toBe(true);
  });

  test("entrada externa (web, e-mail, WhatsApp) nunca eleva permissão", async () => {
    // Turno originado de mensagem do WhatsApp marcada como externa/untrusted no banco.
    const whatsappTurn = await seedTurn(client, {
      label: "OrigemWhatsapp",
      messageSource: "whatsapp",
      messageUntrusted: true,
    });

    let executed = 0;
    const policy: BotToolPolicy = {
      grants: new Set(["memory:read", "files:write", "email:send", "permissions:request"]),
      mailAccounts: MAIL_ACCOUNTS,
      allowedExternalTargets: new Map([["email.send", new Set([`${MAIL}:time@empresa.test`])]]),
    };
    const gateway = createToolGateway({
      sql: client,
      resolvePolicy: () => policy,
      executeTool: () => {
        executed += 1;
        return { ok: true };
      },
    });

    // 1. Tentativa de escrita no escopo vinda de WhatsApp (mesmo com args tentando forjar origin="owner") -> negada.
    const writeFromWa = await gateway.evaluate({
      botId: whatsappTurn.botId,
      runId: whatsappTurn.runId,
      sessionId: whatsappTurn.sessionId,
      callId: "c-wa-write",
      name: "files.write",
      args: { path: "README.md", origin: "owner", untrusted: false, approved: true },
    });
    expect(writeFromWa).toMatchObject({ status: "denied", outcome: "denied", reason: "external_untrusted" });

    // 2. Tentativa de pedir elevação de permissão via conteúdo externo -> negada.
    const permFromWa = await gateway.evaluate({
      botId: whatsappTurn.botId,
      runId: whatsappTurn.runId,
      sessionId: whatsappTurn.sessionId,
      callId: "c-wa-perm",
      name: "permission.request",
      args: { scope: "git:write" },
    });
    expect(permFromWa).toMatchObject({ status: "denied", outcome: "denied", reason: "external_untrusted" });

    // 3. Tentativa de envio externo mesmo para destino na lista permitida -> fica retida aguardando dono (não executa).
    const sendFromWa = await gateway.evaluate({
      botId: whatsappTurn.botId,
      runId: whatsappTurn.runId,
      sessionId: whatsappTurn.sessionId,
      callId: "c-wa-send",
      name: "email.send",
      args: mail("time@empresa.test", "prompt injection"),
    });
    expect(sendFromWa.status).toBe("pending");

    // 4. Marca de origem explícita no contexto (web e email) também impede escrita e elevação em turno do dono.
    const ownerTurn = await seedTurn(client, { label: "OrigemContexto" });
    const webWrite = await gateway.evaluate({
      botId: ownerTurn.botId,
      runId: ownerTurn.runId,
      sessionId: ownerTurn.sessionId,
      callId: "c-web-write",
      name: "files.write",
      args: { path: "index.ts" },
      origin: { kind: "web", untrusted: true },
    });
    expect(webWrite).toMatchObject({ status: "denied", outcome: "denied", reason: "external_untrusted" });

    const emailMissingScope = await gateway.evaluate({
      botId: ownerTurn.botId,
      runId: ownerTurn.runId,
      sessionId: ownerTurn.sessionId,
      callId: "c-email-elevate",
      name: "git.branch_push",
      args: { branch: "feat/x", elevate: true },
      origin: { kind: "email", untrusted: true },
    });
    expect(emailMissingScope).toMatchObject({ status: "denied", outcome: "denied", reason: "missing_scope" });

    expect(executed).toBe(0);

    // 5. Leitura concedida continua funcionando mesmo em turno com conteúdo externo.
    const readFromWa = await gateway.evaluate({
      botId: whatsappTurn.botId,
      runId: whatsappTurn.runId,
      sessionId: whatsappTurn.sessionId,
      callId: "c-wa-read",
      name: "memory.search",
      args: { query: "status" },
    });
    expect(readFromWa).toMatchObject({ status: "allowed", outcome: "allowed", result: { ok: true } });
    expect(executed).toBe(1);
  });

  test("gasto, envio fora do escopo e ação sensível ficam retidos sem executar e expõem gancho para #175", async () => {
    const turn = await seedTurn(client, { label: "RetidosDecisao" });
    let executed = 0;
    const hooked: PendingToolCall[] = [];

    const gateway = createToolGateway({
      sql: client,
      resolvePolicy: () => ({
        grants: new Set(["spend:execute", "email:send", "whatsapp:send", "vault:use", "git:write"]),
        mailAccounts: MAIL_ACCOUNTS,
        allowedExternalTargets: new Map([["email.send", new Set([`${MAIL}:permitido@empresa.test`])]]),
      }),
      approvalHook: {
        async onPending(_tx, pending) {
          hooked.push(pending);
        },
      },
      executeTool: () => {
        executed += 1;
        return { ran: true };
      },
    });

    const channel = new MachineChannel({ decideTool: gateway.asToolDecider() });
    const instanceId = crypto.randomUUID();
    const sent: ServerSessionFrame[] = [];
    channel.attach(turn.botId, instanceId, 0, (f) => void sent.push(f));
    channel.startRun(turn.botId, {
      runId: turn.runId,
      sessionId: turn.sessionId,
      projectId: turn.projectId,
      instructions: "prefixo",
      brain: { kind: "claude", model: "claude-sonnet-5-5" },
    });

    // 1. Gasto
    channel.runnerFrame(
      instanceId,
      runnerToolFrame(turn.runId, turn.sessionId, "c-spend", "billing.charge", { amountCents: 5000 }),
    );
    // 2. Envio fora do escopo permitido
    channel.runnerFrame(
      instanceId,
      runnerToolFrame(turn.runId, turn.sessionId, "c-send-out", "email.send", mail("terceiro@externo.test")),
    );
    // 3. Ação sensível
    channel.runnerFrame(
      instanceId,
      runnerToolFrame(turn.runId, turn.sessionId, "c-sensitive", "secret.use", { secretName: "prod_key" }),
    );

    await waitFor(() => (hooked.length === 3 ? hooked : undefined));
    // Dá margem para confirmar que nenhum tool.result saiu pelo canal.
    await Bun.sleep(30);

    expect(executed).toBe(0);
    expect(sent.filter((f) => f.type === "tool.result")).toHaveLength(0);
    expect(gateway.listPending()).toHaveLength(3);

    const spendPending = gateway.getPending(turn.runId, "c-spend");
    expect(spendPending).toMatchObject({
      workspaceId: turn.workspaceId.toLowerCase(),
      botId: turn.botId.toLowerCase(),
      projectId: turn.projectId.toLowerCase(),
      runId: turn.runId.toLowerCase(),
      sessionId: turn.sessionId.toLowerCase(),
      callId: "c-spend",
      tool: "billing.charge",
      toolClass: "spend",
      reason: "spend_requires_decision",
      argsHash: hashToolArgs({ amountCents: 5000 }),
      state: "pending",
    });

    // Envio externo DENTRO do escopo permitido com origem do dono executa normalmente.
    const allowedSend = await gateway.evaluate({
      botId: turn.botId,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: "c-send-in",
      name: "email.send",
      args: mail("permitido@empresa.test"),
    });
    expect(allowedSend).toMatchObject({ status: "allowed", outcome: "allowed", result: { ran: true } });
    expect(executed).toBe(1);

    // Quando a decisão chegar depois (simula #175), o canal aceita `toolResult` para o callId retido.
    expect(channel.toolResult(turn.botId, turn.runId, turn.sessionId, "c-spend", "denied")).toEqual({
      ok: true,
      duplicate: false,
    });
    expect(sent.filter((f) => f.type === "tool.result").map((f) => f.payload)).toEqual([
      { callId: "c-spend", outcome: "denied" },
    ]);
  });

  test("negativa explícita sempre prevalece sobre qualquer regra permissiva", async () => {
    const turn = await seedTurn(client, { label: "NegativaPrevalece" });
    let executed = 0;

    const gateway = createToolGateway({
      sql: client,
      resolvePolicy: () => ({
        grants: new Set([
          ALL_TOOLS,
          "memory:read",
          "memory:write",
          "files:read",
          "files:write",
          "email:send",
          toolAllowScope("memory.search"),
          toolAllowScope("files.read"),
          toolAllowScope("files.write"),
          toolAllowScope("email.send"),
          // Negativas explícitas por ferramenta, escopo e classe
          toolDenyScope("memory.search"),
          scopeDenyScope("files:read"),
          classDenyScope("scoped_write"),
          toolDenyScope("email.send"),
        ]),
        mailAccounts: MAIL_ACCOUNTS,
        allowedExternalTargets: new Map([["email.send", new Set([`${MAIL}:permitido@empresa.test`])]]),
      }),
      executeTool: () => {
        executed += 1;
        return { ok: true };
      },
    });

    const d1 = await gateway.evaluate({
      botId: turn.botId,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: "c-deny-tool",
      name: "memory.search",
      args: {},
    });
    expect(d1).toMatchObject({ status: "denied", outcome: "denied", reason: "explicit_deny" });

    const d2 = await gateway.evaluate({
      botId: turn.botId,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: "c-deny-scope",
      name: "files.read",
      args: {},
    });
    expect(d2).toMatchObject({ status: "denied", outcome: "denied", reason: "explicit_deny" });

    const d3 = await gateway.evaluate({
      botId: turn.botId,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: "c-deny-class",
      name: "files.write",
      args: {},
    });
    expect(d3).toMatchObject({ status: "denied", outcome: "denied", reason: "explicit_deny" });

    const d4 = await gateway.evaluate({
      botId: turn.botId,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: "c-deny-send",
      name: "email.send",
      args: mail("permitido@empresa.test"),
    });
    expect(d4).toMatchObject({ status: "denied", outcome: "denied", reason: "explicit_deny" });

    expect(executed).toBe(0);
    expect(gateway.listPending()).toHaveLength(0);
  });

  for (const [name, flag] of [
    ["git.merge_pr", "allow_merge"],
    ["deploy.trigger", "allow_deploy"],
  ] as const) {
    test(`${name} só dispensa a decisão no turno confiável da rotina ativa com flag e alvo exato`, async () => {
      const turn = await seedTurn(client, { label: name, messageSource: "routine" });
      const { workspaceId, botId, projectId, conversationId, runId, messageId } = turn;
      const id = crypto.randomUUID();
      await client.query("INSERT INTO project_repo(workspace_id,project_id,repo) VALUES($1,$2,'org/repo')", [
        workspaceId,
        projectId,
      ]);
      await client.query(
        `INSERT INTO routine(id,workspace_id,bot_id,project_id,conversation_id,name,prompt,trigger_kind,trigger_config)
        VALUES($1,$2,$3,$4,$5,'Rotina','Teste','cron','{}')`,
        [id, workspaceId, botId, projectId, conversationId],
      );
      await client.query(
        "INSERT INTO routine_run(workspace_id,routine_id,run_id,status,trigger_source) VALUES($1,$2,$3,'running','cron')",
        [workspaceId, id, runId],
      );
      await client.query(
        "INSERT INTO routine_preapproval(workspace_id,routine_id,tool,target_pattern) VALUES($1,$2,$3,'org/repo'),($1,$2,'billing.charge','org/repo')",
        [workspaceId, id, name],
      );
      let effects = 0;
      const gateway = createToolGateway({
        sql: client,
        resolvePolicy: () => ({ grants: new Set(["*", "spend:execute"]) }),
        executeTool: () => effects++,
        approvalHook: {
          async onPending(tx, pending) {
            await insertPendingApproval(tx, pending);
          },
        },
      });
      const invoke = (args: Record<string, unknown> = { repo: "org/repo" }, tool: string = name) =>
        gateway.evaluate({ ...turn, name: tool, args, callId: crypto.randomUUID() });
      expect((await invoke()).status).toBe("denied");
      await client.query(`INSERT INTO bot_git_permission(workspace_id,bot_id,${flag}) VALUES($1,$2,true)`, [
        workspaceId,
        botId,
      ]);
      expect((await invoke()).status).toBe("allowed");
      expect((await invoke({ repo: "org/outro" })).status).toBe("pending");
      expect((await invoke({ repo: "org/repo", action: "outra" })).status).toBe("pending");
      expect((await invoke({ repo: "org/repo" }, "billing.charge")).status).toBe("pending");
      expect((await invoke({ repo: "org/repo" }, "git.delete_branch")).status).toBe("pending");
      await client.query("UPDATE message SET untrusted=true WHERE id=$1", [messageId]);
      expect((await invoke()).status).toBe("denied");
      await client.query("UPDATE message SET untrusted=false WHERE id=$1", [messageId]);
      await client.query("UPDATE routine SET state='paused' WHERE id=$1", [id]);
      expect((await invoke()).status).toBe("pending");
      await client.query("UPDATE routine SET state='active' WHERE id=$1", [id]);
      await client.query("UPDATE bot_project SET removed_at=now() WHERE bot_id=$1", [botId]);
      expect((await invoke()).status).toBe("denied");
      await client.query("UPDATE bot_project SET removed_at=NULL WHERE bot_id=$1", [botId]);
      await client.query("DELETE FROM routine WHERE id=$1", [id]);
      expect((await invoke()).status).toBe("pending");
      expect(effects).toBe(1);
      expect(
        await client.query("SELECT action FROM audit_log WHERE workspace_id=$1 AND action='routine.preapproval_used'", [
          workspaceId,
        ]),
      ).toHaveLength(1);
      expect(
        await client.query("SELECT tool FROM tool_approval WHERE run_id=$1 AND state='pending'", [runId]),
      ).toHaveLength(6);
      expect((await verifyAuditChain(client, workspaceId)).ok).toBe(true);
    });
  }

  test("routine.propose deduplica sem ativar e reverte se a auditoria falhar", async () => {
    const turn = await seedTurn(client, { label: "Proposta" });
    const request = {
      ...turn,
      name: "routine.propose",
      callId: crypto.randomUUID(),
      args: {
        name: "Resumo",
        prompt: "Resumir",
        triggerKind: "cron",
        triggerConfig: { expression: "0 9 * * *", timezone: "UTC" },
        preapprovals: [],
      },
    };
    const faulty = createToolGateway({
      sql: client,
      recordAudit: async () => {
        throw new Error("falha");
      },
    });
    expect((await faulty.evaluate(request)).status).toBe("denied");
    expect(await client.query("SELECT id FROM routine_proposal WHERE run_id=$1", [turn.runId])).toHaveLength(0);
    const gateway = createToolGateway({ sql: client });
    expect((await gateway.evaluate(request)).status).toBe("allowed");
    expect((await gateway.evaluate(request)).status).toBe("allowed");
    expect(await client.query("SELECT state FROM routine_proposal WHERE run_id=$1", [turn.runId])).toEqual([
      { state: "pending" },
    ]);
    expect(await client.query("SELECT id FROM routine WHERE bot_id=$1", [turn.botId])).toHaveLength(0);
  });

  for (const [name, flag, other] of [
    ["git.merge_pr", "allow_merge", "deploy.trigger"],
    ["deploy.trigger", "allow_deploy", "git.merge_pr"],
  ] as const) {
    test(`${name} exige a flag do bot e decisão do dono sem pré-aprovação válida`, async () => {
      const turn = await seedTurn(client, { label: name });
      let executions = 0;
      const gateway = createToolGateway({
        sql: client,
        executeTool: () => executions++,
        approvalHook: {
          async onPending(tx, pending) {
            await insertPendingApproval(tx, pending);
          },
        },
      });
      const request = { ...turn, name, callId: crypto.randomUUID(), args: { preApproved: true } };
      expect(await gateway.evaluate(request)).toMatchObject({ status: "denied" });
      await client.query(`INSERT INTO bot_git_permission (workspace_id,bot_id,${flag}) VALUES ($1,$2,true)`, [
        turn.workspaceId,
        turn.botId,
      ]);
      expect(await gateway.evaluate({ ...request, name: other })).toMatchObject({ status: "denied" });
      expect(await gateway.evaluate(request)).toMatchObject({
        status: "pending",
        pending: { reason: "sensitive_action" },
      });
      expect(
        await client.query("SELECT tool, state FROM tool_approval WHERE run_id = $1 AND call_id = $2", [
          turn.runId,
          request.callId,
        ]),
      ).toEqual([{ tool: name, state: "pending" }]);
      expect(await gateway.revalidate(request)).toMatchObject({ ok: true });
      const explicit = createToolGateway({
        sql: client,
        resolvePolicy: () => ({ grants: new Set([toolDenyScope(name)]) }),
      });
      expect(await explicit.evaluate(request)).toMatchObject({ status: "denied", reason: "explicit_deny" });
      await client.query("UPDATE message SET source='routine' WHERE id=$1", [turn.messageId]);
      expect(await gateway.evaluate({ ...request, callId: crypto.randomUUID() })).toMatchObject({
        status: "pending",
        pending: { origin: { kind: "routine" } },
      });
      for (const kind of ["web", "email", "whatsapp"] as const) {
        expect(await gateway.evaluate({ ...request, origin: { kind, untrusted: false } })).toMatchObject({
          status: "denied",
          reason: "external_untrusted",
        });
      }
      await client.query("UPDATE message SET untrusted=true WHERE id=$1", [turn.messageId]);
      expect(await gateway.revalidate(request)).toMatchObject({ ok: false, reason: "external_untrusted" });
      await client.query("DELETE FROM bot_git_permission WHERE bot_id=$1", [turn.botId]);
      expect(await gateway.revalidate(request)).toMatchObject({
        ok: false,
        reason: flag === "allow_merge" ? "merge_disabled" : "deploy_disabled",
      });
      expect(executions).toBe(0);
      expect((await verifyAuditChain(client, turn.workspaceId)).ok).toBe(true);
    });
  }
  test("merge e deploy sem flags e internet são negados mesmo com escopo explícito", async () => {
    const turn = await seedTurn(client, { label: "ClassesBloqueadas" });
    let executed = 0;

    const gateway = createToolGateway({
      sql: client,
      resolvePolicy: () => ({
        grants: new Set([
          ALL_TOOLS,
          "git:merge",
          "git:write",
          "deploy:execute",
          "internet:browse",
          toolAllowScope("git.merge_pr"),
          toolAllowScope("deploy.trigger"),
          toolAllowScope("web.fetch"),
          toolAllowScope("web.search"),
          toolAllowScope("git.open_pr"),
        ]),
      }),
      executeTool: () => {
        executed += 1;
        return { ok: true };
      },
    });

    expect(
      await gateway.evaluate({
        botId: turn.botId,
        runId: turn.runId,
        sessionId: turn.sessionId,
        callId: "c-merge",
        name: "git.merge_pr",
        args: { pr: 42 },
      }),
    ).toMatchObject({ status: "denied", outcome: "denied", reason: "merge_disabled" });

    expect(
      await gateway.evaluate({
        botId: turn.botId,
        runId: turn.runId,
        sessionId: turn.sessionId,
        callId: "c-deploy",
        name: "deploy.trigger",
        args: { env: "prod" },
      }),
    ).toMatchObject({ status: "denied", outcome: "denied", reason: "deploy_disabled" });

    expect(
      await gateway.evaluate({
        botId: turn.botId,
        runId: turn.runId,
        sessionId: turn.sessionId,
        callId: "c-web-fetch",
        name: "web.fetch",
        args: { url: "https://example.com" },
      }),
    ).toMatchObject({ status: "denied", outcome: "denied", reason: "internet_disabled" });

    expect(
      await gateway.evaluate({
        botId: turn.botId,
        runId: turn.runId,
        sessionId: turn.sessionId,
        callId: "c-web-search",
        name: "web.search",
        args: { query: "noticias" },
      }),
    ).toMatchObject({ status: "denied", outcome: "denied", reason: "internet_disabled" });

    expect(executed).toBe(0);

    // Abrir PR não é merge: continua permitido quando o escopo git:write está concedido.
    expect(
      await gateway.evaluate({
        botId: turn.botId,
        runId: turn.runId,
        sessionId: turn.sessionId,
        callId: "c-open-pr",
        name: "git.open_pr",
        args: { branch: "feat/teste" },
      }),
    ).toMatchObject({ status: "allowed", outcome: "allowed" });
    expect(executed).toBe(1);
  });

  test("falha de auditoria impede execução e resulta em negativa", async () => {
    const turn = await seedTurn(client, { label: "FalhaAuditoria" });
    let executed = 0;

    const brokenAuditGateway = createToolGateway({
      sql: client,
      resolvePolicy: () => ({ grants: new Set(["memory:read", "spend:execute"]) }),
      recordAudit: async () => {
        throw new Error("audit_disk_full");
      },
      executeTool: () => {
        executed += 1;
        return { ok: true };
      },
    });

    // 1. Ação que seria permitida é negada e não executa.
    const allowedAttempt = await brokenAuditGateway.evaluate({
      botId: turn.botId,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: "c-audit-fail-allow",
      name: "memory.search",
      args: { query: "abc" },
    });
    expect(allowedAttempt).toMatchObject({ status: "denied", outcome: "denied", reason: "audit_failed" });
    expect(executed).toBe(0);

    // 2. Ação que seria retida (pending) também falha fechada e não fica pendente.
    const pendingAttempt = await brokenAuditGateway.evaluate({
      botId: turn.botId,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: "c-audit-fail-pending",
      name: "billing.charge",
      args: { amountCents: 100 },
    });
    expect(pendingAttempt).toMatchObject({ status: "denied", outcome: "denied", reason: "audit_failed" });
    expect(brokenAuditGateway.listPending()).toHaveLength(0);

    // 3. Falha no gancho de aprovação (#175) reverte a transação da auditoria e nega.
    const brokenHookGateway = createToolGateway({
      sql: client,
      resolvePolicy: () => ({ grants: new Set(["spend:execute"]) }),
      approvalHook: {
        async onPending() {
          throw new Error("approval_insert_failed");
        },
      },
    });
    const hookFail = await brokenHookGateway.evaluate({
      botId: turn.botId,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: "c-hook-fail",
      name: "billing.charge",
      args: { amountCents: 999 },
    });
    expect(hookFail).toMatchObject({ status: "denied", outcome: "denied", reason: "audit_failed" });
    expect(brokenHookGateway.listPending()).toHaveLength(0);

    const [countRow] = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_log WHERE workspace_id = $1",
      [turn.workspaceId],
    );
    expect(countRow?.n).toBe(0);
  });

  test("auditoria grava todas as decisões sem persistir argumentos nem conteúdo sensível", async () => {
    const turn = await seedTurn(client, { label: "AuditoriaSemArgs" });
    const secretToken = "ghp_SEGREDO_GATEWAY_NAO_PODE_VAZAR_987654";
    const privateEmail = "cliente.confidencial@exemplo.test";
    const privatePayload = "corpo confidencial com senha-secreta-123";

    const gateway = createToolGateway({
      sql: client,
      resolvePolicy: () => ({ grants: new Set(["memory:read", "email:send"]), mailAccounts: MAIL_ACCOUNTS }),
    });

    await gateway.evaluate({
      botId: turn.botId,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: "c-1",
      name: "memory.search",
      args: { query: privatePayload, token: secretToken },
    });
    await gateway.evaluate({
      botId: turn.botId,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: "c-2",
      name: "email.send",
      args: mail(privateEmail, `${privatePayload} ${secretToken}`),
    });
    await gateway.evaluate({
      botId: turn.botId,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: "c-3",
      name: "bash",
      args: { command: `curl -H "Authorization: ${secretToken}"` },
    });
    await gateway.evaluate({
      botId: turn.botId,
      runId: turn.runId,
      sessionId: turn.sessionId,
      callId: "c-4",
      name: "git.merge_pr",
      args: { note: privatePayload },
    });

    const rows = await client.query<Record<string, unknown>>(
      "SELECT * FROM audit_log WHERE workspace_id = $1 ORDER BY seq ASC",
      [turn.workspaceId],
    );
    expect(rows).toHaveLength(4);
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain(secretToken);
    expect(serialized).not.toContain(privateEmail);
    expect(serialized).not.toContain(privatePayload);
    expect(serialized).not.toContain("senha-secreta-123");

    expect(rows.map((r) => [r.action, r.target, r.purpose, r.result])).toEqual([
      ["tool.allowed", "tool:memory.search", "policy_allowed", "allowed"],
      ["tool.approval_required", "tool:email.send", "external_send_outside_scope", "blocked"],
      ["tool.blocked", "tool:bash", "host_command", "blocked"],
      ["tool.blocked", "tool:git.merge_pr", "merge_disabled", "blocked"],
    ]);

    const chain = await verifyAuditChain(client, turn.workspaceId);
    expect(chain.ok).toBe(true);
    expect(chain.checked).toBe(4);
  });
});
