// Testes obrigatórios do Vault para `vault.list` (spec M2-08; issue #358): só as chaves concedidas ao bot do turno no
// projeto do turno (ou a todos os bots), sem chave revogada nem concessão removida, e o valor nunca aparece no
// resultado, nos logs, na auditoria nem nos eventos.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { verifyAuditChain } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { buildInstructionPrefix } from "../sessions/prefix.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { createToolGateway, type ToolGateway } from "../tools/gateway.ts";
import { putToolGrants, resolveGrantRules } from "../tools/grants.ts";
import { VAULT_LIST_TOOL } from "./list.ts";

/** O valor de toda chave do teste contém o sentinela; o envelope cifrado também, para pegar vazamento de `ciphertext`. */
const SENTINEL = `sentinela-${crypto.randomUUID()}`;

let db: SqlClient;
let gateway: ToolGateway;
let ws: string;
const ids = { bot: "", other: "", projectA: "", projectB: "" };
const logs: string[] = [];
const notified: string[] = [];

async function one(sql: string, params: unknown[]): Promise<string> {
  const [row] = await db.query<{ id: string }>(sql, params);
  if (!row) throw new Error("sem linha");
  return row.id;
}

/** Turno `running` do bot no projeto, como o gateway exige. */
async function turn(botId: string, projectId: string) {
  // Uma DM por (bot, projeto): turnos novos reaproveitam a conversa e a sessão, e o anterior termina.
  const [existing] = await db.query<{ id: string; session: string }>(
    `SELECT c.id, s.id AS session FROM conversation c JOIN bot_session s ON s.conversation_id = c.id
      WHERE c.workspace_id = $1 AND c.bot_id = $2 AND c.project_id = $3`,
    [ws, botId, projectId],
  );
  const conv =
    existing?.id ??
    (await one("INSERT INTO conversation (workspace_id, bot_id, project_id) VALUES ($1,$2,$3) RETURNING id", [
      ws,
      botId,
      projectId,
    ]));
  const session =
    existing?.session ??
    (await one(
      `INSERT INTO bot_session (workspace_id, bot_id, project_id, conversation_id, slot, brain_kind)
       VALUES ($1,$2,$3,$4,0,'claude') RETURNING id`,
      [ws, botId, projectId, conv],
    ));
  await db.query("UPDATE bot_turn SET state = 'completed' WHERE conversation_id = $1 AND state = 'running'", [conv]);
  const runId = crypto.randomUUID();
  const msg = await one(
    "INSERT INTO message (workspace_id, conversation_id, role, text, run_id) VALUES ($1,$2,'owner','oi',$3) RETURNING id",
    [ws, conv, runId],
  );
  await db.query(
    `INSERT INTO bot_turn (workspace_id, bot_id, project_id, conversation_id, run_id, message_id, slot, session_id, state)
     VALUES ($1,$2,$3,$4,$5,$6,0,$7,'running')`,
    [ws, botId, projectId, conv, runId, msg, session],
  );
  let n = 0;
  const call = (args: unknown = {}) =>
    gateway.evaluate({ botId, runId, sessionId: session, callId: `c${++n}`, name: VAULT_LIST_TOOL, args });
  const names = async () => {
    const decision = await call();
    if (decision.status !== "allowed") throw new Error(`vault.list ${decision.status}`);
    return ((decision.result as { items: { name: string }[] }).items ?? []).map((i) => i.name);
  };
  const offered = async () => (await gateway.offeredTools({ botId, runId, sessionId: session })).map((t) => t.name);
  return { call, names, offered };
}

type Grant = { bot?: string; project?: string; allBots?: boolean; ade?: boolean };

/** Chave com o valor sentinela e as concessões dadas, na finalidade da própria chave. */
async function secret(name: string, grants: Grant[], type = "custom", purpose = "environment") {
  const id = crypto.randomUUID();
  await db.query(
    "INSERT INTO vault_secret (id, workspace_id, name, type, purpose, ciphertext) VALUES ($1,$2,$3,$4,$5,$6)",
    [id, ws, name, type, purpose, `envelope:${SENTINEL}:${name}`],
  );
  for (const g of grants)
    await db.query(
      `INSERT INTO vault_grant (workspace_id, secret_id, purpose, bot_id, project_id, all_bots, ade)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [ws, id, purpose, g.bot ?? null, g.project ?? null, g.allBots ?? false, g.ade ?? false],
    );
  return id;
}

beforeAll(async () => {
  ({ client: db } = await createPgliteClient());
  await migrate(db);
  ws = await one("INSERT INTO workspace (name) VALUES ('w') RETURNING id", []);
  for (const key of ["bot", "other"] as const)
    ids[key] = await one(
      `INSERT INTO bot (workspace_id, name, face, brain) VALUES ($1, $2, '{"color":"blue","accessory":"none"}',
        '{"kind":"claude","model":"claude-sonnet-5-5"}') RETURNING id`,
      [ws, key],
    );
  ids.projectA = await one("INSERT INTO project (workspace_id, name, personal) VALUES ($1,'A',true) RETURNING id", [
    ws,
  ]);
  ids.projectB = await one("INSERT INTO project (workspace_id, name) VALUES ($1,'B') RETURNING id", [ws]);
  for (const [b, p] of [
    [ids.bot, ids.projectA],
    [ids.bot, ids.projectB],
    [ids.other, ids.projectA],
    [ids.other, ids.projectB],
  ])
    await db.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1,$2,$3)", [ws, b, p]);
  gateway = createToolGateway({
    sql: db,
    resolvePolicy: async (scope) => ({ grants: await resolveGrantRules(db, scope) }),
    log: (level, msg, fields) => void logs.push(JSON.stringify({ level, msg, fields })),
    hub: { notify: (workspaceId) => void notified.push(workspaceId) },
  });

  await secret("TESTE_VAULT", [{ project: ids.projectA }], "api_key");
  await secret("DO_BOT", [{ bot: ids.bot }]);
  await secret("DO_OUTRO_BOT", [{ bot: ids.other }]);
  await secret("DO_PROJETO_B", [{ project: ids.projectB }]);
  await secret("DE_TODOS", [{ allBots: true }]);
  await secret("SO_ADE", [{ ade: true }]);
  await secret("SEM_CONCESSAO", []);
}, 60_000);
afterAll(() => db.close());

describe("vault.list", () => {
  test("aparece nas ferramentas da sessão por padrão, sem nenhuma regra concedida", async () => {
    expect(await resolveGrantRules(db, { workspaceId: ws, botId: ids.bot, projectId: ids.projectA })).not.toContain(
      "vault:list",
    );
    expect(await (await turn(ids.bot, ids.projectA)).offered()).toContain(VAULT_LIST_TOOL);
  });

  test("lista só nome, tipo e finalidade das chaves do bot no projeto do turno", async () => {
    const t = await turn(ids.bot, ids.projectA);
    const decision = await t.call();
    expect(decision).toMatchObject({ status: "allowed" });
    // Metadados do próprio sistema: não saem marcados como conteúdo externo.
    expect((decision as { untrusted?: boolean }).untrusted).toBeUndefined();
    const result = (decision as { result: { items: Record<string, unknown>[] } }).result;
    expect(Object.keys(result)).toEqual(["items"]);
    expect(result.items).toEqual([
      { name: "DE_TODOS", type: "custom", purpose: "environment" },
      { name: "DO_BOT", type: "custom", purpose: "environment" },
      { name: "TESTE_VAULT", type: "api_key", purpose: "environment" },
    ]);
  });

  test("isolamento de outro bot: a chave concedida a um bot não aparece para o outro", async () => {
    expect(await (await turn(ids.other, ids.projectA)).names()).toEqual(["DE_TODOS", "DO_OUTRO_BOT", "TESTE_VAULT"]);
  });

  test("isolamento de outro projeto: a chave do projeto A não aparece num turno do projeto B", async () => {
    expect(await (await turn(ids.bot, ids.projectB)).names()).toEqual(["DE_TODOS", "DO_BOT", "DO_PROJETO_B"]);
  });

  test("concessão a todos os bots vale para todo bot em todo projeto; só da ADE, para nenhum", async () => {
    for (const [b, p] of [
      [ids.bot, ids.projectA],
      [ids.bot, ids.projectB],
      [ids.other, ids.projectA],
      [ids.other, ids.projectB],
    ] as const) {
      const names = await (await turn(b, p)).names();
      expect(names).toContain("DE_TODOS");
      expect(names).not.toContain("SO_ADE");
      expect(names).not.toContain("SEM_CONCESSAO");
    }
  });

  test("chave revogada, concessão removida e vínculo desfeito somem da lista", async () => {
    const revogada = await secret("REVOGADA", [{ allBots: true }]);
    const removida = await secret("CONCESSAO_REMOVIDA", [{ bot: ids.bot }]);
    const t = await turn(ids.bot, ids.projectA);
    expect(await t.names()).toEqual(expect.arrayContaining(["REVOGADA", "CONCESSAO_REMOVIDA"]));
    // Revogar (o DELETE do Vault) marca `revoked_at` e apaga as concessões; aqui só `revoked_at` já basta.
    await db.query("UPDATE vault_secret SET revoked_at = now() WHERE id = $1", [revogada]);
    await db.query("DELETE FROM vault_grant WHERE secret_id = $1", [removida]);
    const names = await t.names();
    expect(names).not.toContain("REVOGADA");
    expect(names).not.toContain("CONCESSAO_REMOVIDA");
    // Concessão com finalidade diferente da chave não vale (mesmo critério do resolvedor).
    await db.query("INSERT INTO vault_grant (workspace_id, secret_id, purpose, bot_id) VALUES ($1,$2,'oauth',$3)", [
      ws,
      removida,
      ids.bot,
    ]);
    expect(await t.names()).not.toContain("CONCESSAO_REMOVIDA");

    // Bot desligado do projeto: o turno nem passa pelo gateway.
    await db.query("UPDATE bot_project SET removed_at = now() WHERE bot_id = $1 AND project_id = $2", [
      ids.bot,
      ids.projectA,
    ]);
    expect(await t.call()).toMatchObject({ status: "denied" });
    await db.query("UPDATE bot_project SET removed_at = NULL WHERE bot_id = $1 AND project_id = $2", [
      ids.bot,
      ids.projectA,
    ]);
  });

  test("argumentos são recusados e a negativa explícita do dono tira a ferramenta", async () => {
    const t = await turn(ids.bot, ids.projectB);
    expect(await t.call({ name: "TESTE_VAULT" })).toMatchObject({ status: "denied", reason: "invalid_args" });
    await db.transaction((tx) =>
      putToolGrants(
        tx,
        { workspaceId: ws, botId: ids.bot, projectId: ids.projectB },
        { version: 0, rules: ["deny:vault.list"] },
      ),
    );
    expect(await t.offered()).not.toContain(VAULT_LIST_TOOL);
    expect(await t.call()).toMatchObject({ status: "denied", reason: "explicit_deny" });
  });

  test("o valor nunca aparece no resultado, nos logs, na auditoria nem nos eventos", async () => {
    const t = await turn(ids.other, ids.projectA);
    const decision = await t.call();
    const out = JSON.stringify(decision);
    expect(out).not.toContain(SENTINEL);
    expect(out).not.toContain("envelope");
    // Cada item tem só nome, tipo e finalidade: nada derivado do valor (prefixo, tamanho, hash, versão, id).
    for (const item of (decision as { result: { items: Record<string, unknown>[] } }).result.items)
      for (const key of Object.keys(item)) expect(["name", "type", "purpose"]).toContain(key);

    const audit = await db.query<{ row: string }>(
      "SELECT row_to_json(a)::text AS row FROM audit_log a WHERE workspace_id = $1 AND target = 'tool:vault.list'",
      [ws],
    );
    expect(audit.length).toBeGreaterThan(0);
    for (const { row } of audit) {
      expect(row).not.toContain(SENTINEL);
      // A auditoria guarda a contagem, nunca os nomes das chaves.
      for (const name of ["TESTE_VAULT", "DE_TODOS", "DO_BOT", "DO_OUTRO_BOT"]) expect(row).not.toContain(name);
      if (row.includes('"action":"tool.allowed"')) expect(row).toMatch(/"purpose":"items\.\d+"/);
    }
    const [last] = await db.query<{ purpose: string }>(
      "SELECT purpose FROM audit_log WHERE workspace_id = $1 AND target = 'tool:vault.list' ORDER BY seq DESC LIMIT 1",
      [ws],
    );
    expect(last?.purpose).toBe("items.3");
    // A listagem não abre o cofre: nenhuma leitura do Vault é auditada.
    const reads = await db.query("SELECT 1 FROM audit_log WHERE workspace_id = $1 AND action LIKE 'vault.%'", [ws]);
    expect(reads).toEqual([]);
    for (const line of logs) expect(line).not.toContain(SENTINEL);
    // Leitura: nenhum evento para os clientes.
    expect(notified).toEqual([]);
    expect((await verifyAuditChain(db, ws)).ok).toBe(true);
  });

  test("o prefixo explica que as chaves são usadas pelas ferramentas, nunca lidas", () => {
    const prefix = buildInstructionPrefix({
      bot: { name: "Docs1", instructions: "" },
      project: { name: "A", personal: false },
    });
    expect(prefix).toContain(
      "- Chaves do Vault são usadas pelas ferramentas e conectores, nunca lidas nem mostradas; `vault.list` mostra quais existem.\n",
    );
  });
});
