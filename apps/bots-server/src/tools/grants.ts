/**
 * Concessões de ferramentas por bot e projeto (spec M4-01 §0018 e regra de segurança 4; issue #282).
 *
 * - `bot_tool_grant_set` guarda a versão do conjunto de um bot num projeto; `bot_tool_grant`, uma regra de
 *   `scopes.ts` por linha. O `PUT` substitui o conjunto inteiro com `version` otimista (409 se divergir).
 * - Valem só enquanto o vínculo `bot_project.removed_at IS NULL`: vínculo desfeito, nenhuma regra é lida e as rotas
 *   respondem 404.
 * - Padrão para não quebrar bots existentes: as permissões de git (`bot_git_permission`) continuam concedendo o que
 *   já concediam (`ade:suggest` com leitura, `tool:git.open_pr` com leitura e escrita). As regras deste conjunto se
 *   somam a elas, e uma negativa explícita aqui (`deny:git.open_pr`, `deny_scope:...`, `deny_class:...`) vence também
 *   as derivadas do git. Sem linha em `bot_tool_grant`, nada além disso é concedido (falha fechada).
 * - Mutações exigem dispositivo autenticado, `Idempotency-Key` UUID e gravam `lockAuditChain` + `appendAudit` na mesma
 *   transação da mudança. A auditoria guarda só o número de regras, nunca as regras.
 */
import { type Context, Hono } from "hono";
import {
  type BotToolGrants,
  type BotToolGrantsPut,
  decodeBotToolGrantsPut,
  GRANT_RULE_PATTERN,
} from "../../../../packages/contracts/src/bots/grants.ts";
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import { hashBody, lookupIdempotency, saveIdempotency } from "../bots/store.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { readBearer } from "../devices/routes.ts";
import { authenticateDevice } from "../devices/store.ts";
import { getGitPermissions } from "../git/permissions-store.ts";
import { fail } from "../http.ts";
import { resolveBotSkills } from "../skills/store.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GRANTS_PATH = "/bots/:id/projects/:projectId/grants";
const MAX_BODY_CHARS = 64 * 1024;

export interface GrantScope {
  readonly workspaceId: string;
  readonly botId: string;
  readonly projectId: string;
}

export function isGrantRule(rule: string): boolean {
  return GRANT_RULE_PATTERN.test(rule);
}

/** O vínculo do bot com o projeto existe e está ativo. */
async function activeLink(sql: SqlExecutor, scope: GrantScope, lock: boolean): Promise<boolean> {
  const [row] = await sql.query(
    `SELECT 1 FROM bot_project
      WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3 AND removed_at IS NULL${lock ? " FOR UPDATE" : ""}`,
    [scope.workspaceId, scope.botId, scope.projectId],
  );
  return row !== undefined;
}

/** Conjunto gravado do bot no projeto; `version: 0` quando ainda não há conjunto. */
export async function getToolGrants(sql: SqlExecutor, scope: GrantScope): Promise<BotToolGrants | "not_found"> {
  if (!(await activeLink(sql, scope, false))) return "not_found";
  const [set] = await sql.query<{ version: number; updated_at: Date }>(
    `SELECT version, updated_at FROM bot_tool_grant_set
      WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3`,
    [scope.workspaceId, scope.botId, scope.projectId],
  );
  if (!set) return { rules: [], version: 0, updatedAt: null };
  const rows = await sql.query<{ rule: string }>(
    `SELECT rule FROM bot_tool_grant
      WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3 ORDER BY rule`,
    [scope.workspaceId, scope.botId, scope.projectId],
  );
  return { rules: rows.map((r) => r.rule), version: set.version, updatedAt: set.updated_at.toISOString() };
}

/** Substitui o conjunto inteiro. `conflict` quando a versão lida não é a atual. */
export async function putToolGrants(
  tx: SqlExecutor,
  scope: GrantScope,
  input: BotToolGrantsPut,
): Promise<BotToolGrants | "not_found" | "conflict" | "invalid_input"> {
  if (input.rules.some((rule) => !isGrantRule(rule))) return "invalid_input";
  if (!(await activeLink(tx, scope, true))) return "not_found";
  const ids = [scope.workspaceId, scope.botId, scope.projectId];
  const [current] = await tx.query<{ version: number }>(
    `SELECT version FROM bot_tool_grant_set
      WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3 FOR UPDATE`,
    ids,
  );
  if ((current?.version ?? 0) !== input.version) return "conflict";
  const [set] = await tx.query<{ version: number; updated_at: Date }>(
    current
      ? `UPDATE bot_tool_grant_set SET version = version + 1, updated_at = now()
          WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3 RETURNING version, updated_at`
      : `INSERT INTO bot_tool_grant_set (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)
          RETURNING version, updated_at`,
    ids,
  );
  if (!set) throw new Error("bot_tool_grant_set");
  await tx.query("DELETE FROM bot_tool_grant WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3", ids);
  const rules = [...new Set(input.rules)].sort();
  if (rules.length > 0) {
    await tx.query(
      `INSERT INTO bot_tool_grant (workspace_id, bot_id, project_id, rule)
       SELECT $1, $2, $3, unnest($4::text[])`,
      [...ids, rules],
    );
  }
  return { rules, version: set.version, updatedAt: set.updated_at.toISOString() };
}

/**
 * Regras efetivas de um bot no projeto do turno, para `resolvePolicy`: as derivadas das permissões de git mais as do
 * conjunto. Vínculo desfeito: conjunto vazio (nada concedido).
 */
export async function resolveGrantRules(sql: SqlExecutor, scope: GrantScope): Promise<Set<string>> {
  const grants = new Set<string>();
  const [link] = await sql.query(
    `SELECT 1 FROM bot_project
      WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3 AND removed_at IS NULL`,
    [scope.workspaceId, scope.botId, scope.projectId],
  );
  if (!link) return grants;
  const permissions = await getGitPermissions(sql, scope.workspaceId, scope.botId);
  if (permissions?.gitRead) grants.add("ade:suggest");
  if (permissions?.gitWrite && permissions.gitRead) grants.add("tool:git.open_pr");
  // Skills (#305): `skills:read` só enquanto o bot tem skills ativas neste projeto; negativa explícita ainda vence.
  if ((await resolveBotSkills(sql, scope)).length > 0) grants.add("skills:read");
  const rows = await sql.query<{ rule: string }>(
    `SELECT g.rule FROM bot_tool_grant g
      JOIN bot_project bp USING (workspace_id, bot_id, project_id)
     WHERE g.workspace_id = $1 AND g.bot_id = $2 AND g.project_id = $3 AND bp.removed_at IS NULL`,
    [scope.workspaceId, scope.botId, scope.projectId],
  );
  for (const { rule } of rows) if (isGrantRule(rule)) grants.add(rule);
  return grants;
}

/** `GET` e `PUT /bots/:id/projects/:projectId/grants` (dispositivo autenticado). */
export function createGrantRoutes(deps: { client: SqlClient; webOrigin: string | undefined }) {
  const routes = new Hono<AuthEnv>();

  async function deviceFor(c: Context) {
    if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
    const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
    if (!device) return fail(c, "unauthenticated");
    if (Object.values(c.req.param()).some((id) => !UUID.test(id))) return fail(c, "invalid_input");
    return device;
  }

  const scopeOf = (c: Context, workspaceId: string): GrantScope => ({
    workspaceId,
    botId: (c.req.param("id") ?? "").toLowerCase(),
    projectId: (c.req.param("projectId") ?? "").toLowerCase(),
  });

  routes.get(GRANTS_PATH, async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    if (Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const result = await getToolGrants(deps.client, scopeOf(c, device.workspaceId));
    return typeof result === "string" ? fail(c, result) : c.json(result);
  });

  routes.put(GRANTS_PATH, async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const key = c.req.header("idempotency-key");
    if (!key || !UUID.test(key) || Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const raw = await readBodyLimited(c.req.raw, MAX_BODY_CHARS);
    if (raw === null || raw === "") return fail(c, "invalid_input");
    let body: BotToolGrantsPut;
    try {
      body = decodeBotToolGrantsPut(JSON.parse(raw));
    } catch {
      return fail(c, "invalid_input");
    }
    const { workspaceId, deviceId } = device;
    const scope = scopeOf(c, workspaceId);
    const idem = {
      workspaceId,
      actorKey: deviceId,
      operation: `PUT ${c.req.path.toLowerCase()}`,
      key,
      bodyHash: hashBody(raw),
    };
    return deps.client.transaction(async (tx) => {
      // Serializa também a consulta da chave para repetições concorrentes.
      await lockAuditChain(tx, workspaceId);
      const prior = await lookupIdempotency(tx, idem);
      if (prior.kind === "conflict") return fail(c, "conflict");
      if (prior.kind === "hit") return c.json(prior.response, prior.status as 200);
      const result = await putToolGrants(tx, scope, body);
      if (typeof result === "string") return fail(c, result);
      await appendAudit(tx, {
        workspaceId,
        actor: { type: "device", id: deviceId },
        botId: scope.botId,
        action: "bot.tool_grants.updated",
        target: `project:${scope.projectId}`,
        purpose: `rules.${result.rules.length}`,
        result: "succeeded",
      });
      await saveIdempotency(tx, { ...idem, status: 200, response: result as unknown as Record<string, unknown> });
      return c.json(result, 200);
    });
  });

  return routes;
}
