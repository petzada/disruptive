/**
 * Sincronização das ferramentas de um conector MCP (spec M4-01 §0019 `mcp_tool` e §Regras de segurança 5; issue #284).
 *
 * - Lê `tools/list` (paginado) pelo cliente MCP com a credencial do Vault e grava `mcp_tool` numa transação com
 *   `lockAuditChain` + `appendAudit` + `connector-tools.changed`.
 * - Nome no gateway: `mcp.<slug>.<ferramenta>`, com a ferramenta normalizada para `[a-z0-9_-]{1,34}`. Colisão depois
 *   de normalizar ganha o sufixo de 6 hex do SHA-256 do nome remoto. Uma ferramenta mantém o nome que já tinha.
 * - `schema_hash` = SHA-256 do JSON canônico de nome remoto, descrição e esquema. Ferramenta nova nasce em `ask`. Se o
 *   hash mudar depois de um `allow`, ela volta a `ask` na mesma transação, com auditoria `mcp.tool.changed`
 *   (`approved_hash` continua o antigo, e `changedSinceApproval` avisa o dono). `deny` continua `deny`.
 * - Ferramenta que sumiu do servidor ganha `removed_at` e sai do catálogo; se voltar, volta em `ask`.
 * - As dicas do servidor (`annotations`) só são guardadas para exibir: nunca decidem nada.
 * - Falha não muda o estado do conector (só `error_code`), e nenhum texto do servidor é guardado.
 */
import { createHash } from "node:crypto";
import type { ConnectorTool } from "../../../../packages/contracts/src/bots/connectors.ts";
import { appendAudit, auditCanonicalJson, lockAuditChain } from "../audit/chain.ts";
import type { SqlExecutor } from "../db/client.ts";
import { appendEvent } from "../events/log.ts";
import { McpClientError, type McpFailureCode, type McpListedTool, withConnectorSession } from "./client.ts";
import { CONNECTORS_ACTOR, type ConnectorRow, connectorChanged, getConnectorRow, updateConnector } from "./store.ts";
import type { TokenDeps } from "./tokens.ts";

export const MAX_TOOL_DESCRIPTION_CHARS = 4000;
export const MAX_TOOL_SCHEMA_BYTES = 32 * 1024;
const SEGMENT_MAX = 34;

export type SyncActor = { type: "device" | "system"; id: string };

export type SyncOutcome =
  | { ok: true; total: number; added: number; changed: number; removed: number; skipped: number }
  | { ok: false; code: string };

/** `error_code` gravado no conector para cada falha da sincronização (sem texto do servidor). */
const SYNC_ERROR: Record<McpFailureCode, string | null> = {
  blocked: "unreachable",
  unreachable: "unreachable",
  timeout: "unreachable",
  too_large: "mcp_protocol",
  protocol: "mcp_protocol",
  rpc_error: "mcp_protocol",
  unauthorized: "mcp_unauthorized",
  // O próprio `tokens.ts` já levou o conector para `expired`.
  expired: null,
  not_ready: null,
  unavailable: null,
};

/** Parte da ferramenta no nome do gateway: minúsculas, sem acento, `[a-z0-9_-]`, até 34 caracteres. */
export function toolSegment(remoteName: string): string {
  const base = remoteName
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .slice(0, SEGMENT_MAX)
    .replace(/[_-]+$/, "");
  return base === "" ? "tool" : base;
}

/** Segmento com o sufixo de 6 hex do SHA-256 do nome remoto (desempate de colisão). */
export function suffixedSegment(remoteName: string): string {
  const hex = createHash("sha256").update(remoteName, "utf8").digest("hex").slice(0, 6);
  const head = toolSegment(remoteName)
    .slice(0, SEGMENT_MAX - 7)
    .replace(/[_-]+$/, "");
  return `${head || "tool"}-${hex}`;
}

export const gatewayToolName = (slug: string, segment: string) => `mcp.${slug}.${segment}`;

/** SHA-256 do JSON canônico de nome remoto, descrição e esquema. */
export function toolHash(tool: { name: string; description: string; inputSchema: unknown }): Uint8Array {
  return new Uint8Array(
    createHash("sha256")
      .update(
        auditCanonicalJson({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }),
        "utf8",
      )
      .digest(),
  );
}

const sameBytes = (a: Uint8Array | null | undefined, b: Uint8Array | null | undefined) =>
  !!a && !!b && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

export type McpToolRow = {
  id: string;
  connector_id: string;
  remote_name: string;
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  schema_hash: Uint8Array;
  hints: Record<string, unknown>;
  decision: "ask" | "allow" | "deny";
  approved_hash: Uint8Array | null;
  version: number;
  updated_at: Date;
  removed_at: Date | null;
};

const TOOL_COLUMNS = `id, connector_id, remote_name, name, description, input_schema, schema_hash, hints, decision,
  approved_hash, version, updated_at, removed_at`;

/** Forma pública (contrato). */
export function toConnectorTool(row: McpToolRow): ConnectorTool {
  return {
    id: row.id,
    name: row.name,
    remoteName: row.remote_name,
    description: row.description,
    inputSchema: row.input_schema,
    hints: row.hints,
    decision: row.decision,
    changedSinceApproval: row.approved_hash !== null && !sameBytes(row.approved_hash, row.schema_hash),
    version: row.version,
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function getToolRow(
  sql: SqlExecutor,
  workspaceId: string,
  connectorId: string,
  toolId: string,
  lock = false,
): Promise<McpToolRow | null> {
  const [row] = await sql.query<McpToolRow>(
    `SELECT ${TOOL_COLUMNS} FROM mcp_tool
      WHERE workspace_id = $1 AND connector_id = $2 AND id = $3 AND removed_at IS NULL${lock ? " FOR UPDATE" : ""}`,
    [workspaceId, connectorId, toolId],
  );
  return row ?? null;
}

/** Ferramentas ativas do conector, em ordem estável (`name`, `id`), depois da ferramenta `afterId`. */
export async function listToolRows(
  sql: SqlExecutor,
  workspaceId: string,
  connectorId: string,
  limit: number,
  afterId?: string,
): Promise<{ items: McpToolRow[]; hasMore: boolean }> {
  const rows = await sql.query<McpToolRow>(
    `SELECT ${TOOL_COLUMNS} FROM mcp_tool t
      WHERE t.workspace_id = $1 AND t.connector_id = $2 AND t.removed_at IS NULL
        AND ($3::uuid IS NULL OR (t.name, t.id) >
          (SELECT name, id FROM mcp_tool WHERE workspace_id = $1 AND id = $3))
      ORDER BY t.name, t.id LIMIT $4`,
    [workspaceId, connectorId, afterId ?? null, limit + 1],
  );
  return { items: rows.slice(0, limit), hasMore: rows.length > limit };
}

/** Muda a decisão do dono. `allow` fixa o hash vigente (`approved_hash`). */
export async function setToolDecision(
  tx: SqlExecutor,
  row: McpToolRow,
  workspaceId: string,
  decision: McpToolRow["decision"],
): Promise<McpToolRow> {
  const [updated] = await tx.query<McpToolRow>(
    `UPDATE mcp_tool
        SET decision = $3,
            approved_hash = CASE WHEN $3 = 'allow' THEN schema_hash ELSE approved_hash END,
            version = version + 1, updated_at = now()
      WHERE workspace_id = $1 AND id = $2 RETURNING ${TOOL_COLUMNS}`,
    [workspaceId, row.id, decision],
  );
  if (!updated) throw new Error("mcp_tool");
  return updated;
}

/** Grava `connector-tools.changed` na transação da mudança. */
export function connectorToolsChanged(tx: SqlExecutor, row: Pick<ConnectorRow, "workspace_id" | "id" | "project_id">) {
  return appendEvent(tx, row.workspace_id, "connector-tools.changed", {
    connectorId: row.id,
    projectId: row.project_id,
  });
}

/** Tira caracteres de controle (menos tab, quebra de linha e retorno) de um texto externo. */
function withoutControlChars(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code < 0x20 && ch !== "\t" && ch !== "\n" && ch !== "\r") || code === 0x7f) continue;
    out += ch;
  }
  return out;
}

interface Prepared {
  tool: McpListedTool;
  description: string;
  hash: Uint8Array;
}

/** Normaliza a lista do servidor: descrição cortada, esquema dentro do limite. Esquema grande demais é descartado. */
function prepare(tools: readonly McpListedTool[]): { kept: Prepared[]; skipped: number } {
  const kept: Prepared[] = [];
  let skipped = 0;
  for (const tool of tools) {
    let schemaBytes: number;
    try {
      schemaBytes = Buffer.byteLength(JSON.stringify(tool.inputSchema), "utf8");
    } catch {
      skipped++;
      continue;
    }
    if (schemaBytes > MAX_TOOL_SCHEMA_BYTES) {
      skipped++;
      continue;
    }
    const description = withoutControlChars(tool.description).slice(0, MAX_TOOL_DESCRIPTION_CHARS);
    kept.push({ tool, description, hash: toolHash({ name: tool.name, description, inputSchema: tool.inputSchema }) });
  }
  return { kept, skipped };
}

/**
 * Grava a lista lida do servidor. Devolve `null` se o conector sumiu ou foi desligado enquanto a lista era lida.
 */
async function applyListing(
  tx: SqlExecutor,
  workspaceId: string,
  connectorId: string,
  listing: { tools: McpListedTool[]; transport: ConnectorRow["transport"] },
  actor: SyncActor,
): Promise<Extract<SyncOutcome, { ok: true }> | null> {
  await lockAuditChain(tx, workspaceId);
  const connector = await getConnectorRow(tx, workspaceId, connectorId, true);
  if (!connector || (connector.state !== "ok" && connector.state !== "error")) return null;
  const existing = await tx.query<McpToolRow>(
    `SELECT ${TOOL_COLUMNS} FROM mcp_tool WHERE workspace_id = $1 AND connector_id = $2 FOR UPDATE`,
    [workspaceId, connectorId],
  );
  const byRemote = new Map(existing.map((row) => [row.remote_name, row]));
  const { kept, skipped } = prepare(listing.tools);
  const listed = new Set(kept.map((p) => p.tool.name));

  // Nomes: primeiro as ferramentas ativas que continuam (guardam o nome), depois as outras.
  const used = new Set<string>();
  const names = new Map<string, string>();
  const ordered = [...kept].sort((a, b) => {
    const activeA = byRemote.get(a.tool.name)?.removed_at === null ? 0 : 1;
    const activeB = byRemote.get(b.tool.name)?.removed_at === null ? 0 : 1;
    return activeA - activeB || (a.tool.name < b.tool.name ? -1 : a.tool.name > b.tool.name ? 1 : 0);
  });
  let dropped = 0;
  for (const p of ordered) {
    const previous = byRemote.get(p.tool.name)?.name;
    const candidates = [
      ...(previous?.startsWith(`mcp.${connector.slug}.`) ? [previous] : []),
      gatewayToolName(connector.slug, toolSegment(p.tool.name)),
      gatewayToolName(connector.slug, suffixedSegment(p.tool.name)),
    ];
    const name = candidates.find((n) => !used.has(n));
    if (!name) {
      dropped++;
      continue;
    }
    used.add(name);
    names.set(p.tool.name, name);
  }

  let added = 0;
  let changed = 0;
  let removed = 0;
  for (const p of kept) {
    const name = names.get(p.tool.name);
    if (!name) continue;
    const row = byRemote.get(p.tool.name);
    const schema = JSON.stringify(p.tool.inputSchema);
    const hints = JSON.stringify(p.tool.hints);
    if (!row) {
      await tx.query(
        `INSERT INTO mcp_tool (workspace_id, connector_id, remote_name, name, description, input_schema, schema_hash, hints)
         VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, $7, $8::text::jsonb)`,
        [workspaceId, connectorId, p.tool.name, name, p.description, schema, p.hash, hints],
      );
      added++;
      continue;
    }
    if (row.removed_at !== null) {
      // Voltou ao servidor: é tratada como nova.
      await tx.query(
        `UPDATE mcp_tool SET name = $3, description = $4, input_schema = $5::text::jsonb, schema_hash = $6,
                hints = $7::text::jsonb, decision = 'ask', approved_hash = NULL, removed_at = NULL,
                version = version + 1, updated_at = now()
          WHERE workspace_id = $1 AND id = $2`,
        [workspaceId, row.id, name, p.description, schema, p.hash, hints],
      );
      added++;
      continue;
    }
    if (!sameBytes(row.schema_hash, p.hash)) {
      await tx.query(
        `UPDATE mcp_tool SET name = $3, description = $4, input_schema = $5::text::jsonb, schema_hash = $6,
                hints = $7::text::jsonb, decision = CASE WHEN decision = 'allow' THEN 'ask' ELSE decision END,
                version = version + 1, updated_at = now()
          WHERE workspace_id = $1 AND id = $2`,
        [workspaceId, row.id, name, p.description, schema, p.hash, hints],
      );
      changed++;
      if (row.decision === "allow")
        await appendAudit(tx, {
          workspaceId,
          actor: CONNECTORS_ACTOR,
          action: "mcp.tool.changed",
          target: `mcp_tool:${row.id}`,
          purpose: "decision.ask",
          result: "succeeded",
        });
      continue;
    }
    if (row.name !== name || auditCanonicalJson(row.hints) !== auditCanonicalJson(p.tool.hints)) {
      await tx.query(
        `UPDATE mcp_tool SET name = $3, hints = $4::text::jsonb, version = version + 1, updated_at = now()
          WHERE workspace_id = $1 AND id = $2`,
        [workspaceId, row.id, name, hints],
      );
    }
  }
  for (const row of existing) {
    if (row.removed_at !== null || (listed.has(row.remote_name) && names.has(row.remote_name))) continue;
    await tx.query(
      "UPDATE mcp_tool SET removed_at = now(), version = version + 1, updated_at = now() WHERE workspace_id = $1 AND id = $2",
      [workspaceId, row.id],
    );
    removed++;
  }

  const updated = await updateConnector(tx, connector, {
    toolsSynced: true,
    checked: true,
    errorCode: null,
    ...(connector.state === "error" ? { state: "ok" as const } : {}),
    ...(listing.transport !== connector.transport ? { transport: listing.transport } : {}),
  });
  const total = names.size;
  await appendAudit(tx, {
    workspaceId,
    actor,
    action: "connector.tools.synced",
    target: `connector:${connectorId}`,
    purpose: `tools.${total}`,
    result: "succeeded",
  });
  await connectorChanged(tx, updated);
  await connectorToolsChanged(tx, updated);
  return { ok: true, total, added, changed, removed, skipped: skipped + dropped };
}

/** Grava a falha da sincronização no conector (`error_code`), com auditoria e evento. */
async function recordSyncFailure(
  deps: TokenDeps,
  workspaceId: string,
  connectorId: string,
  code: McpFailureCode,
  actor: SyncActor,
) {
  const errorCode = SYNC_ERROR[code];
  await deps.client.transaction(async (tx) => {
    await lockAuditChain(tx, workspaceId);
    const row = await getConnectorRow(tx, workspaceId, connectorId, true);
    if (!row) return;
    const updated =
      errorCode === null || row.error_code === errorCode
        ? row
        : await updateConnector(tx, row, { errorCode, checked: true });
    await appendAudit(tx, {
      workspaceId,
      actor,
      action: "connector.tools.sync_failed",
      target: `connector:${connectorId}`,
      purpose: code,
      result: "failed",
    });
    if (updated !== row) await connectorChanged(tx, updated);
  });
}

/** Sincroniza as ferramentas de um conector agora. Nunca lança: devolve o desfecho. */
export async function syncConnectorTools(
  deps: TokenDeps,
  workspaceId: string,
  connectorId: string,
  actor: SyncActor = CONNECTORS_ACTOR,
): Promise<SyncOutcome> {
  let listing: { tools: McpListedTool[]; transport: ConnectorRow["transport"] };
  try {
    const row = await getConnectorRow(deps.client, workspaceId, connectorId);
    if (!row) return { ok: false, code: "not_found" };
    if (row.state !== "ok" && row.state !== "error") return { ok: false, code: "not_ready" };
    listing = await withConnectorSession(
      deps,
      { workspaceId, connectorId, url: row.url, transport: row.transport, authKind: row.auth_kind },
      async (session) => ({ tools: await session.listTools(), transport: session.transport }),
    );
  } catch (error) {
    const code = error instanceof McpClientError ? error.code : "unreachable";
    try {
      await recordSyncFailure(deps, workspaceId, connectorId, code, actor);
    } catch {
      /* A falha já é o desfecho. */
    }
    deps.hub?.notify(workspaceId);
    return { ok: false, code };
  }
  try {
    const outcome = await deps.client.transaction((tx) => applyListing(tx, workspaceId, connectorId, listing, actor));
    deps.hub?.notify(workspaceId);
    return outcome ?? { ok: false, code: "not_ready" };
  } catch {
    return { ok: false, code: "unavailable" };
  }
}

export interface ToolSync {
  /** Sincroniza (uma por conector de cada vez: um pedido durante outro espera o mesmo desfecho). */
  request(workspaceId: string, connectorId: string, actor?: SyncActor): Promise<SyncOutcome>;
  /** Espera as sincronizações em andamento (testes e encerramento). */
  settled(): Promise<void>;
}

export function createToolSync(deps: TokenDeps): ToolSync {
  const running = new Map<string, Promise<SyncOutcome>>();
  return {
    request(workspaceId, connectorId, actor) {
      const key = `${workspaceId}:${connectorId}`;
      const current = running.get(key);
      if (current) return current;
      const work = syncConnectorTools(deps, workspaceId, connectorId, actor)
        .catch((): SyncOutcome => ({ ok: false, code: "unavailable" }))
        .finally(() => running.delete(key));
      running.set(key, work);
      return work;
    },
    async settled() {
      while (running.size > 0) await Promise.allSettled([...running.values()]);
    },
  };
}
