/**
 * Conectores MCP no banco e os segredos deles no Vault (spec M4-01 §0019 e §Regras de segurança 1; issue #283).
 *
 * - Um conector é de um projeto. Toda leitura filtra por workspace e `removed_at IS NULL`.
 * - Tokens OAuth, chave de API e `client_secret` ficam no Vault com a finalidade `connector`: lidos só pelo servidor,
 *   nunca injetados no container nem entregues à ADE. Os tokens têm concessão ao projeto do conector.
 * - Toda leitura de segredo grava `vault.read` na auditoria da mesma transação. Nenhuma função devolve valor de
 *   segredo para uma resposta HTTP, evento ou log.
 */
import type { Connector, ConnectorState } from "../../../../packages/contracts/src/bots/connectors.ts";
import { appendAudit } from "../audit/chain.ts";
import type { SqlExecutor } from "../db/client.ts";
import { appendEvent } from "../events/log.ts";
import type { VaultSocket } from "../vault/client.ts";
import type { TokenAuthMethod } from "./oauth.ts";

export type ConnectorRow = {
  id: string;
  workspace_id: string;
  project_id: string;
  name: string;
  slug: string;
  url: string;
  transport: Connector["transport"];
  auth_kind: Connector["authKind"];
  secret_id: string | null;
  state: ConnectorState;
  last_checked_at: Date | null;
  tools_synced_at: Date | null;
  error_code: string | null;
  oauth_issuer: string | null;
  oauth_scope: string | null;
  oauth_client_id: string | null;
  token_expires_at: Date | null;
  version: number;
  created_at: Date;
  updated_at: Date;
  tool_count: number;
};

export type OAuthClientRow = {
  id: string;
  issuer: string;
  redirect_uri: string;
  client_id: string;
  client_secret_id: string | null;
  registration: "cimd" | "dcr" | "manual";
  token_auth_method: TokenAuthMethod;
};

const CONNECTOR_COLUMNS = `c.id, c.workspace_id, c.project_id, c.name, c.slug, c.url, c.transport, c.auth_kind,
  c.secret_id, c.state, c.last_checked_at, c.tools_synced_at, c.error_code, c.oauth_issuer, c.oauth_scope,
  c.oauth_client_id, c.token_expires_at, c.version, c.created_at, c.updated_at,
  (SELECT count(*)::int FROM mcp_tool t
    WHERE t.workspace_id = c.workspace_id AND t.connector_id = c.id AND t.removed_at IS NULL) AS tool_count`;

/** Ator das leituras de segredo feitas pelo próprio servidor. */
export const CONNECTORS_ACTOR = { type: "system", id: "connectors" } as const;

/** Slug estável a partir do nome: minúsculas, sem acento, hífens; começa com letra; 2 a 24 caracteres. */
export function slugify(name: string): string | null {
  let slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!/^[a-z]/.test(slug)) slug = `mcp-${slug}`.replace(/-+$/, "");
  slug = slug.slice(0, 24).replace(/-+$/, "");
  return /^[a-z][a-z0-9-]{1,23}$/.test(slug) ? slug : null;
}

const iso = (value: Date | null) => (value ? value.toISOString() : undefined);

/** Forma pública (contrato): sem segredo, emissor, escopo nem cliente OAuth. */
export function toConnector(row: ConnectorRow): Connector {
  const lastCheckedAt = iso(row.last_checked_at);
  const toolsSyncedAt = iso(row.tools_synced_at);
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    slug: row.slug,
    url: row.url,
    transport: row.transport,
    authKind: row.auth_kind,
    state: row.state,
    toolCount: row.tool_count,
    ...(lastCheckedAt ? { lastCheckedAt } : {}),
    ...(toolsSyncedAt ? { toolsSyncedAt } : {}),
    ...(row.error_code ? { errorCode: row.error_code } : {}),
    version: row.version,
    updatedAt: row.updated_at.toISOString(),
  };
}

/** O projeto existe no workspace (e, com `active`, não está arquivado). */
export async function projectExists(
  sql: SqlExecutor,
  workspaceId: string,
  projectId: string,
  active: boolean,
): Promise<boolean> {
  const [row] = await sql.query(
    `SELECT 1 FROM project WHERE workspace_id = $1 AND id = $2${active ? " AND archived_at IS NULL" : ""}`,
    [workspaceId, projectId],
  );
  return row !== undefined;
}

/** Conector ativo do workspace. Com `lock`, trava a linha até o fim da transação. */
export async function getConnectorRow(
  sql: SqlExecutor,
  workspaceId: string,
  id: string,
  lock = false,
): Promise<ConnectorRow | null> {
  const [row] = await sql.query<ConnectorRow>(
    `SELECT ${CONNECTOR_COLUMNS} FROM mcp_connector c
      WHERE c.workspace_id = $1 AND c.id = $2 AND c.removed_at IS NULL${lock ? " FOR UPDATE" : ""}`,
    [workspaceId, id],
  );
  return row ?? null;
}

/** Conectores ativos do projeto, em ordem estável (`created_at`, `id`), depois do conector `afterId`. */
export async function listConnectorRows(
  sql: SqlExecutor,
  workspaceId: string,
  projectId: string,
  limit: number,
  afterId?: string,
): Promise<{ items: ConnectorRow[]; hasMore: boolean }> {
  const rows = await sql.query<ConnectorRow>(
    `SELECT ${CONNECTOR_COLUMNS} FROM mcp_connector c
      WHERE c.workspace_id = $1 AND c.project_id = $2 AND c.removed_at IS NULL
        AND ($3::uuid IS NULL OR (c.created_at, c.id) >
          (SELECT created_at, id FROM mcp_connector WHERE workspace_id = $1 AND id = $3))
      ORDER BY c.created_at, c.id LIMIT $4`,
    [workspaceId, projectId, afterId ?? null, limit + 1],
  );
  return { items: rows.slice(0, limit), hasMore: rows.length > limit };
}

export async function slugTaken(sql: SqlExecutor, workspaceId: string, projectId: string, slug: string) {
  const [row] = await sql.query(
    "SELECT 1 FROM mcp_connector WHERE workspace_id = $1 AND project_id = $2 AND slug = $3 AND removed_at IS NULL",
    [workspaceId, projectId, slug],
  );
  return row !== undefined;
}

export async function insertConnector(
  tx: SqlExecutor,
  input: {
    workspaceId: string;
    projectId: string;
    name: string;
    slug: string;
    url: string;
    authKind: Connector["authKind"];
    state: ConnectorState;
    oauthIssuer: string | null;
    oauthScope: string | null;
  },
): Promise<ConnectorRow> {
  const [created] = await tx.query<{ id: string }>(
    `INSERT INTO mcp_connector
       (workspace_id, project_id, name, slug, url, auth_kind, state, oauth_issuer, oauth_scope, last_checked_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now()) RETURNING id`,
    [
      input.workspaceId,
      input.projectId,
      input.name,
      input.slug,
      input.url,
      input.authKind,
      input.state,
      input.oauthIssuer,
      input.oauthScope,
    ],
  );
  const row = created && (await getConnectorRow(tx, input.workspaceId, created.id));
  if (!row) throw new Error("mcp_connector");
  return row;
}

/** Atualiza campos do conector e soma 1 à versão. Devolve a linha nova. */
export async function updateConnector(
  tx: SqlExecutor,
  row: Pick<ConnectorRow, "workspace_id" | "id">,
  changes: Partial<{
    name: string;
    state: ConnectorState;
    secretId: string | null;
    errorCode: string | null;
    oauthClientId: string | null;
    tokenExpiresAt: Date | null;
    checked: boolean;
    removed: boolean;
    /** Sincronização de ferramentas concluída agora ([4.1.3]). */
    toolsSynced: boolean;
    transport: Connector["transport"];
  }>,
): Promise<ConnectorRow> {
  const sets: string[] = ["version = version + 1", "updated_at = now()"];
  const params: unknown[] = [row.workspace_id, row.id];
  const set = (column: string, value: unknown) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };
  if (changes.name !== undefined) set("name", changes.name);
  if (changes.state !== undefined) set("state", changes.state);
  if (changes.secretId !== undefined) set("secret_id", changes.secretId);
  if (changes.errorCode !== undefined) set("error_code", changes.errorCode);
  if (changes.oauthClientId !== undefined) set("oauth_client_id", changes.oauthClientId);
  if (changes.tokenExpiresAt !== undefined) set("token_expires_at", changes.tokenExpiresAt);
  if (changes.transport !== undefined) set("transport", changes.transport);
  if (changes.checked) sets.push("last_checked_at = now()");
  if (changes.toolsSynced) sets.push("tools_synced_at = now()");
  if (changes.removed) sets.push("removed_at = now()");
  await tx.query(`UPDATE mcp_connector SET ${sets.join(", ")} WHERE workspace_id = $1 AND id = $2`, params);
  const [updated] = await tx.query<ConnectorRow>(
    `SELECT ${CONNECTOR_COLUMNS} FROM mcp_connector c WHERE c.workspace_id = $1 AND c.id = $2`,
    [row.workspace_id, row.id],
  );
  if (!updated) throw new Error("mcp_connector");
  return updated;
}

/** Grava `connector.changed` na transação da mudança. */
export function connectorChanged(
  tx: SqlExecutor,
  row: Pick<ConnectorRow, "workspace_id" | "id" | "project_id" | "state">,
) {
  return appendEvent(tx, row.workspace_id, "connector.changed", {
    connectorId: row.id,
    projectId: row.project_id,
    state: row.state,
  });
}

/** Encerra as autorizações em andamento do conector (nova autorização, desligar ou remover). */
export async function closeFlows(tx: SqlExecutor, workspaceId: string, connectorId: string) {
  await tx.query(
    "UPDATE mcp_oauth_flow SET used_at = now() WHERE workspace_id = $1 AND connector_id = $2 AND used_at IS NULL",
    [workspaceId, connectorId],
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Vault (finalidade `connector`)

/** Tokens OAuth de um conector, selados juntos num único segredo. */
export interface TokenBundle {
  v: 1;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
}

export function parseTokenBundle(value: string): TokenBundle | null {
  try {
    const data = JSON.parse(value) as Partial<TokenBundle>;
    if (data.v !== 1 || typeof data.accessToken !== "string") return null;
    return {
      v: 1,
      accessToken: data.accessToken,
      ...(typeof data.refreshToken === "string" ? { refreshToken: data.refreshToken } : {}),
      ...(typeof data.expiresAt === "number" ? { expiresAt: data.expiresAt } : {}),
    };
  } catch {
    return null;
  }
}

/** Cria um segredo de finalidade `connector`, com concessão ao projeto quando `projectId` vem. */
export async function sealConnectorSecret(
  tx: SqlExecutor,
  socket: VaultSocket,
  input: { workspaceId: string; projectId: string | null; name: string; type: "oauth" | "custom"; value: string },
): Promise<string> {
  const id = crypto.randomUUID();
  const ciphertext = await socket("seal", id, input.type, input.value);
  await tx.query(
    "INSERT INTO vault_secret (id, workspace_id, name, type, purpose, ciphertext) VALUES ($1, $2, $3, $4, 'connector', $5)",
    [id, input.workspaceId, input.name, input.type, ciphertext],
  );
  if (input.projectId)
    await tx.query(
      `INSERT INTO vault_grant (workspace_id, secret_id, purpose, project_id, bot_id, all_bots, ade)
       VALUES ($1, $2, 'connector', $3, NULL, false, false)`,
      [input.workspaceId, id, input.projectId],
    );
  await appendAudit(tx, {
    workspaceId: input.workspaceId,
    actor: CONNECTORS_ACTOR,
    action: "vault.create",
    target: `secret:${id}`,
    purpose: "connector",
    result: "succeeded",
  });
  return id;
}

/**
 * Troca o valor de um segredo `connector` se a versão ainda for `version` (renovação concorrente perde). Devolve a
 * nova versão, ou `null` se outro processo trocou antes.
 */
export async function rotateConnectorSecret(
  tx: SqlExecutor,
  socket: VaultSocket,
  input: { workspaceId: string; secretId: string; version: number; value: string },
): Promise<number | null> {
  const [current] = await tx.query<{ type: "oauth" | "custom"; version: number }>(
    `SELECT type, version FROM vault_secret
      WHERE workspace_id = $1 AND id = $2 AND purpose = 'connector' AND revoked_at IS NULL FOR UPDATE`,
    [input.workspaceId, input.secretId],
  );
  if (!current || current.version !== input.version) return null;
  const ciphertext = await socket("seal", input.secretId, current.type, input.value);
  const [row] = await tx.query<{ version: number }>(
    "UPDATE vault_secret SET ciphertext = $3, version = version + 1, updated_at = now() WHERE workspace_id = $1 AND id = $2 RETURNING version",
    [input.workspaceId, input.secretId, ciphertext],
  );
  await appendAudit(tx, {
    workspaceId: input.workspaceId,
    actor: CONNECTORS_ACTOR,
    action: "vault.rotate",
    target: `secret:${input.secretId}`,
    purpose: "connector",
    result: "succeeded",
  });
  return row?.version ?? null;
}

export type OpenedSecret = { value: string; version: number; type: string };

/**
 * Lê um segredo `connector` do workspace. Com `projectId`, exige a concessão ao projeto. Grava `vault.read` na mesma
 * transação. `not_found` para segredo ausente, revogado, de outra finalidade ou sem concessão; `unavailable` com o
 * Vault fora.
 */
export async function openConnectorSecret(
  tx: SqlExecutor,
  socket: VaultSocket,
  input: { workspaceId: string; secretId: string; projectId: string | null },
): Promise<OpenedSecret | "not_found" | "unavailable"> {
  const [secret] = await tx.query<{
    id: string;
    type: "oauth" | "custom" | "api_key";
    ciphertext: string;
    version: number;
  }>(
    `SELECT s.id, s.type, s.ciphertext, s.version FROM vault_secret s
      WHERE s.workspace_id = $1 AND s.id = $2 AND s.purpose = 'connector' AND s.revoked_at IS NULL
        AND ($3::uuid IS NULL OR EXISTS (
          SELECT 1 FROM vault_grant g
           WHERE g.workspace_id = s.workspace_id AND g.secret_id = s.id AND g.purpose = 'connector' AND g.project_id = $3))
      FOR SHARE OF s`,
    [input.workspaceId, input.secretId, input.projectId],
  );
  const audit = {
    workspaceId: input.workspaceId,
    actor: CONNECTORS_ACTOR,
    action: "vault.read",
    target: `secret:${input.secretId}`,
    purpose: "connector",
  };
  if (!secret) {
    await appendAudit(tx, { ...audit, result: "denied" });
    return "not_found";
  }
  let value: string;
  try {
    value = await socket("open", secret.id, secret.type, secret.ciphertext);
  } catch {
    await appendAudit(tx, { ...audit, result: "failed" });
    return "unavailable";
  }
  await appendAudit(tx, { ...audit, result: "succeeded" });
  return { value, version: secret.version, type: secret.type };
}

/** Revoga um segredo `connector` criado pelo servidor (tokens OAuth de um conector removido). */
export async function revokeConnectorSecret(tx: SqlExecutor, workspaceId: string, secretId: string) {
  const [row] = await tx.query<{ id: string }>(
    `UPDATE vault_secret SET revoked_at = now(), updated_at = now(), version = version + 1
      WHERE workspace_id = $1 AND id = $2 AND purpose = 'connector' AND revoked_at IS NULL RETURNING id`,
    [workspaceId, secretId],
  );
  if (!row) return;
  await tx.query("DELETE FROM vault_grant WHERE workspace_id = $1 AND secret_id = $2", [workspaceId, secretId]);
  await appendAudit(tx, {
    workspaceId,
    actor: CONNECTORS_ACTOR,
    action: "vault.revoke",
    target: `secret:${secretId}`,
    purpose: "connector",
    result: "succeeded",
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Clientes OAuth

export async function findOAuthClient(
  sql: SqlExecutor,
  workspaceId: string,
  issuer: string,
  redirectUri: string,
): Promise<OAuthClientRow | null> {
  const [row] = await sql.query<OAuthClientRow>(
    `SELECT id, issuer, redirect_uri, client_id, client_secret_id, registration, token_auth_method
       FROM mcp_oauth_client WHERE workspace_id = $1 AND issuer = $2 AND redirect_uri = $3`,
    [workspaceId, issuer, redirectUri],
  );
  return row ?? null;
}

export async function getOAuthClient(
  sql: SqlExecutor,
  workspaceId: string,
  id: string,
): Promise<OAuthClientRow | null> {
  const [row] = await sql.query<OAuthClientRow>(
    `SELECT id, issuer, redirect_uri, client_id, client_secret_id, registration, token_auth_method
       FROM mcp_oauth_client WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, id],
  );
  return row ?? null;
}

/** Grava (ou substitui) o cliente do emissor para este retorno. */
export async function upsertOAuthClient(
  tx: SqlExecutor,
  input: {
    workspaceId: string;
    issuer: string;
    redirectUri: string;
    clientId: string;
    clientSecretId: string | null;
    registration: OAuthClientRow["registration"];
    tokenAuthMethod: TokenAuthMethod;
  },
): Promise<OAuthClientRow> {
  const [row] = await tx.query<OAuthClientRow>(
    `INSERT INTO mcp_oauth_client
       (workspace_id, issuer, redirect_uri, client_id, client_secret_id, registration, token_auth_method)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (workspace_id, issuer, redirect_uri) DO UPDATE SET
       client_id = EXCLUDED.client_id, client_secret_id = EXCLUDED.client_secret_id,
       registration = EXCLUDED.registration, token_auth_method = EXCLUDED.token_auth_method
     RETURNING id, issuer, redirect_uri, client_id, client_secret_id, registration, token_auth_method`,
    [
      input.workspaceId,
      input.issuer,
      input.redirectUri,
      input.clientId,
      input.clientSecretId,
      input.registration,
      input.tokenAuthMethod,
    ],
  );
  if (!row) throw new Error("mcp_oauth_client");
  return row;
}

/** Cliente informado pelo dono ou guardado do DCR: `{"client_id", "client_secret"?, "token_endpoint_auth_method"?}`. */
export interface ClientCredentials {
  clientId: string;
  clientSecret?: string;
  tokenAuthMethod: TokenAuthMethod;
}

export function parseClientCredentials(value: string): ClientCredentials | null {
  let data: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    data = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const clientId = data.client_id;
  const secret = data.client_secret;
  const method = data.token_endpoint_auth_method;
  if (typeof clientId !== "string" || clientId.length === 0 || clientId.length > 512) return null;
  if (secret !== undefined && (typeof secret !== "string" || secret.length === 0 || secret.length > 4096)) return null;
  if (method !== undefined && method !== "none" && method !== "client_secret_post" && method !== "client_secret_basic")
    return null;
  const tokenAuthMethod: TokenAuthMethod = method ?? (secret ? "client_secret_post" : "none");
  if (tokenAuthMethod !== "none" && !secret) return null;
  return { clientId, ...(secret ? { clientSecret: secret } : {}), tokenAuthMethod };
}

/** O segredo do cliente, quando ele tem um (lido do Vault, com auditoria). */
export async function clientSecretOf(
  tx: SqlExecutor,
  socket: VaultSocket,
  workspaceId: string,
  client: OAuthClientRow,
): Promise<string | null | "unavailable"> {
  if (!client.client_secret_id || client.token_auth_method === "none") return null;
  const opened = await openConnectorSecret(tx, socket, {
    workspaceId,
    secretId: client.client_secret_id,
    projectId: null,
  });
  if (opened === "unavailable") return "unavailable";
  if (opened === "not_found") return "unavailable";
  return parseClientCredentials(opened.value)?.clientSecret ?? "unavailable";
}
