/**
 * `routine.propose`, `memory.propose` e `draft.create` de ponta a ponta (gateway → executor → cartão pendente; #362),
 * com os argumentos que um modelo manda lendo o `inputSchema` exposto, e a resposta ao modelo quando um campo falha.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { MachineChannel } from "../machine/channel.ts";
import type { ServerSessionFrame } from "../machine/contracts.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { BUILTIN_EXECUTORS } from "../tools/executors.ts";
import { createToolGateway } from "../tools/index.ts";
import { decodeProposalArgs } from "./proposals.ts";

const TIMEOUT = 60_000;

interface Turn {
  readonly workspaceId: string;
  readonly projectId: string;
  readonly botId: string;
  readonly conversationId: string;
  readonly sessionId: string;
  readonly runId: string;
}

async function seedTurn(client: SqlClient, label: string): Promise<Turn> {
  const one = async (sql: string, params: unknown[]) => {
    const [row] = await client.query<{ id: string }>(sql, params);
    if (!row) throw new Error(`seed ${label}`);
    return row.id;
  };
  const workspaceId = await one("INSERT INTO workspace (name) VALUES ($1) RETURNING id", [label]);
  const projectId = await one("INSERT INTO project (workspace_id, name, personal) VALUES ($1, $2, true) RETURNING id", [
    workspaceId,
    `Pessoal-${label}`,
  ]);
  const botId = await one(
    `INSERT INTO bot (workspace_id, name, face, brain) VALUES ($1, 'Docs1', '{"color":"blue","accessory":"none"}'::jsonb,
     '{"kind":"claude","model":"claude-sonnet-5-5"}'::jsonb) RETURNING id`,
    [workspaceId],
  );
  await client.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [
    workspaceId,
    botId,
    projectId,
  ]);
  const conversationId = await one(
    "INSERT INTO conversation (workspace_id, bot_id, project_id) VALUES ($1, $2, $3) RETURNING id",
    [workspaceId, botId, projectId],
  );
  const sessionId = await one(
    `INSERT INTO bot_session (workspace_id, bot_id, project_id, conversation_id, slot, brain_kind)
     VALUES ($1, $2, $3, $4, 0, 'claude') RETURNING id`,
    [workspaceId, botId, projectId, conversationId],
  );
  const runId = crypto.randomUUID();
  const messageId = await one(
    `INSERT INTO message (workspace_id, conversation_id, role, text, run_id)
     VALUES ($1, $2, 'owner', 'cria uma rotina diária às 9h', $3) RETURNING id`,
    [workspaceId, conversationId, runId],
  );
  await client.query(
    `INSERT INTO bot_turn (workspace_id, bot_id, project_id, conversation_id, run_id, message_id, slot, session_id, state)
     VALUES ($1, $2, $3, $4, $5, $6, 0, $7, 'running')`,
    [workspaceId, botId, projectId, conversationId, runId, messageId, sessionId],
  );
  return { workspaceId, projectId, botId, conversationId, sessionId, runId };
}

const daily = {
  name: "Resumo diário",
  prompt: "Resuma as novidades do projeto e me mande na DM.",
  triggerKind: "cron",
  triggerConfig: { expression: "0 9 * * *", timezone: "America/Sao_Paulo" },
};

describe("propostas pelo gateway (#362)", () => {
  let client: SqlClient;

  beforeAll(async () => {
    ({ client } = await createPgliteClient());
    await migrate(client);
  }, TIMEOUT);

  afterAll(async () => {
    await client.close();
  });

  /** O que o runner recebe (`tool.result`) para uma chamada do modelo, como o canal de máquina entrega. */
  async function call(turn: Turn, name: string, args: Record<string, unknown>) {
    const gateway = createToolGateway({ sql: client });
    return gateway.asToolDecider()({ ...turn, callId: crypto.randomUUID(), name, args });
  }

  const proposals = (turn: Turn) =>
    client.query<{ state: string; draft: Record<string, unknown> }>(
      "SELECT state, draft FROM routine_proposal WHERE run_id = $1",
      [turn.runId],
    );
  const deniedAudits = (turn: Turn) =>
    client.query<{ purpose: string }>(
      "SELECT purpose FROM audit_log WHERE workspace_id = $1 AND action = 'tool.denied'",
      [turn.workspaceId],
    );

  const invalidArgs = (field: string, problem: string) => ({
    outcome: "denied",
    result: { error: "invalid_args", field, problem, ownerDecision: false },
  });

  test("reprodução: o formato do exemplo antigo do inputSchema ({cron, timezone}) é recusado com o campo indicado", async () => {
    const turn = await seedTurn(client, "Repro");
    const old = { ...daily, triggerConfig: { cron: "0 9 * * *", timezone: "America/Sao_Paulo" } };
    // Antes do #362: as duas chamadas do Docs1 voltavam só `denied`, e o modelo entendia como recusa do dono.
    expect(await call(turn, "routine.propose", { ...old, preapprovals: [{ tool: "draft_create" }] })).toMatchObject(
      invalidArgs("preapprovals[0].tool", "invalid"),
    );
    expect(await call(turn, "routine.propose", { ...old, preapprovals: [] })).toMatchObject(
      invalidArgs("triggerConfig.cron", "unexpected"),
    );
    expect(await proposals(turn)).toHaveLength(0);
    expect((await deniedAudits(turn)).map((r) => r.purpose)).toEqual(["invalid_args", "invalid_args"]);
  });

  test("com os argumentos do inputSchema, com e sem pré-aprovação (nome MCP com sublinhado), cria o cartão pendente", async () => {
    const turn = await seedTurn(client, "Ponta");
    // Sem `preapprovals` (opcional), com lista vazia e com o nome que o modelo vê no MCP.
    for (const args of [
      daily,
      { ...daily, preapprovals: [] },
      { ...daily, preapprovals: [{ tool: "email_send", targetPattern: "dono@exemplo.com" }] },
    ]) {
      const settled = await call(turn, "routine.propose", args);
      expect(settled).toMatchObject({ outcome: "allowed", result: { id: expect.any(String) } });
    }
    const rows = await proposals(turn);
    expect(rows.map((r) => r.state)).toEqual(["pending", "pending", "pending"]);
    expect(rows.map((r) => r.draft.preapprovals)).toEqual(
      expect.arrayContaining([[], [{ tool: "email.send", targetPattern: "dono@exemplo.com" }]]),
    );
    expect(rows.every((r) => r.draft.triggerConfig !== undefined)).toBe(true);
    expect(await deniedAudits(turn)).toHaveLength(0);
    expect(await client.query("SELECT id FROM routine WHERE bot_id = $1", [turn.botId])).toHaveLength(0);
  });

  test("pelo canal de máquina: o runner recebe o cartão criado e, no erro, o campo com o aviso de que não foi o dono", async () => {
    const turn = await seedTurn(client, "Canal");
    const gateway = createToolGateway({ sql: client });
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
    const request = (seq: number, callId: string, args: Record<string, unknown>) =>
      channel.runnerFrame(instanceId, {
        v: 1,
        id: crypto.randomUUID(),
        seq,
        type: "tool.request",
        runId: turn.runId,
        sessionId: turn.sessionId,
        payload: { callId, name: "routine.propose", args },
      });
    request(1, "c-ok", daily);
    request(2, "c-tz", { ...daily, triggerConfig: { expression: "0 9 * * *", timezone: "sk-live-segredo" } });
    const deadline = Date.now() + 5_000;
    let results = sent.filter((f) => f.type === "tool.result");
    while (results.length < 2 && Date.now() < deadline) {
      await Bun.sleep(10);
      results = sent.filter((f) => f.type === "tool.result");
    }
    const byCall = new Map(results.map((f) => [(f.payload as { callId: string }).callId, f.payload]));
    expect(byCall.get("c-ok")).toMatchObject({ outcome: "allowed", result: { id: expect.any(String) } });
    const refused = byCall.get("c-tz");
    expect(refused).toMatchObject({
      outcome: "denied",
      result: { error: "invalid_args", field: "triggerConfig.timezone", ownerDecision: false },
    });
    expect(JSON.stringify(refused)).toContain("não foi uma recusa do dono");
    // Nunca ecoa o valor recebido.
    expect(JSON.stringify(refused)).not.toContain("sk-live-segredo");
  });

  test("erros de argumento dizem o campo: cron, fuso, destino, ferramenta fora do catálogo e chave a mais", async () => {
    const turn = await seedTurn(client, "Campos");
    const cases: [Record<string, unknown>, string, string][] = [
      [{ ...daily, triggerConfig: { expression: "0 9 * *", timezone: "UTC" } }, "triggerConfig.expression", "invalid"],
      [
        { ...daily, triggerConfig: { expression: "* * * * *", timezone: "UTC" } },
        "triggerConfig.expression",
        "invalid",
      ],
      [{ ...daily, triggerConfig: { timezone: "UTC" } }, "triggerConfig.expression", "missing"],
      [{ ...daily, triggerConfig: { expression: "0 9 * * *" } }, "triggerConfig.timezone", "missing"],
      [{ ...daily, triggerKind: "webhook", triggerConfig: { url: "x" } }, "triggerConfig.url", "unexpected"],
      [{ ...daily, preapprovals: [{ tool: "email_send" }] }, "preapprovals[0].targetPattern", "missing"],
      [
        { ...daily, preapprovals: [{ tool: "email.send", targetPattern: "a@b.com, c@d.com" }] },
        "preapprovals[0].targetPattern",
        "invalid",
      ],
      // Fora do catálogo de pré-aprovação: nada é normalizado nem aceito.
      [{ ...daily, preapprovals: [{ tool: "git_push", targetPattern: "a/b" }] }, "preapprovals[0].tool", "invalid"],
      [
        { ...daily, preapprovals: [{ tool: "Email.Send", targetPattern: "a@b.com" }] },
        "preapprovals[0].tool",
        "invalid",
      ],
      [
        { ...daily, preapprovals: [{ tool: "git_merge_pr", targetPattern: "dono/fora-do-projeto" }] },
        "preapprovals[0].targetPattern",
        "invalid",
      ],
      [{ ...daily, schedule: "diário" }, "schedule", "unexpected"],
      [{ ...daily, name: "" }, "name", "invalid"],
      [{ prompt: "x", triggerKind: "cron", triggerConfig: daily.triggerConfig }, "name", "missing"],
    ];
    for (const [args, field, problem] of cases)
      expect(await call(turn, "routine.propose", args)).toMatchObject(invalidArgs(field, problem));
    expect(await proposals(turn)).toHaveLength(0);
  });

  test("memory.propose e draft.create também dizem o campo que falhou", async () => {
    const turn = await seedTurn(client, "Decisoes");
    expect(await call(turn, "memory.propose", { scope: "project" })).toMatchObject(
      invalidArgs("proposedContent", "missing"),
    );
    expect(await call(turn, "memory.propose", { scope: "todos", proposedContent: "x" })).toMatchObject(
      invalidArgs("scope", "invalid"),
    );
    expect(
      await call(turn, "draft.create", {
        channelKind: "note",
        target: "eu",
        body: "Oi",
        accountId: crypto.randomUUID(),
      }),
    ).toMatchObject(invalidArgs("accountId", "unexpected"));
    expect(
      await call(turn, "draft.create", { channelKind: "whatsapp", target: "+5511999999999", body: "Oi" }),
    ).toMatchObject(invalidArgs("target", "invalid"));
    expect(await call(turn, "draft.create", { channelKind: "note", target: "eu" })).toMatchObject(
      invalidArgs("body", "missing"),
    );
    expect(
      await call(turn, "memory.propose", { scope: "project", proposedContent: "Prefere resumos curtos" }),
    ).toMatchObject({
      outcome: "allowed",
    });
    expect(await call(turn, "draft.create", { channelKind: "note", target: "eu", body: "Oi" })).toMatchObject({
      outcome: "allowed",
    });
  });

  test("turno encerrado não vira erro de argumento", async () => {
    const turn = await seedTurn(client, "Encerrado");
    await client.query("UPDATE bot_turn SET state = 'completed' WHERE run_id = $1", [turn.runId]);
    const settled = await call(turn, "routine.propose", daily);
    expect(settled).toEqual({ outcome: "denied" });
    expect((await deniedAudits(turn)).map((r) => r.purpose)).toEqual(["turn_inactive"]);
  });
});

describe("inputSchema de routine.propose (#362)", () => {
  const def = BUILTIN_EXECUTORS.find("routine.propose");
  const schema = def?.inputSchema as {
    required: string[];
    properties: {
      triggerConfig: { description: string; properties: Record<string, unknown> };
      preapprovals: { items: { properties: { tool: { enum: string[] } }; required: string[] } };
    };
  };

  test("descreve triggerConfig por gatilho, com o exemplo de cron que o contrato aceita", () => {
    expect(schema.required).toEqual(["name", "prompt", "triggerKind", "triggerConfig"]);
    expect(schema.properties.triggerConfig.description).toContain('"expression": "0 9 * * *"');
    expect(Object.keys(schema.properties.triggerConfig.properties)).toEqual(
      expect.arrayContaining(["expression", "timezone", "repo", "events", "accountId"]),
    );
    expect(Object.keys(schema.properties.triggerConfig.properties)).not.toContain("cron");
    expect(def?.description).toContain('"triggerConfig": {"expression": "0 9 * * *"');
  });

  test("toda ferramenta listada em preapprovals vira um nome do catálogo, e só elas", () => {
    const tools = schema.properties.preapprovals.items.properties.tool.enum;
    expect(schema.properties.preapprovals.items.required).toEqual(["tool", "targetPattern"]);
    const canonical = new Set(["git.merge_pr", "git.delete_branch", "deploy.trigger", "email.send", "whatsapp.send"]);
    for (const tool of tools) {
      const draft = decodeProposalArgs({ ...daily, preapprovals: [{ tool, targetPattern: "x" }] });
      expect(canonical.has(draft.preapprovals[0]?.tool ?? "")).toBe(true);
    }
    expect(decodeProposalArgs({ ...daily, preapprovals: [{ tool: "draft_create" }] }).preapprovals).toEqual([
      { tool: "draft_create" },
    ]);
  });
});
