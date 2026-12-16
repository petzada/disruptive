/**
 * Consultas somente leitura sobre a trilha de auditoria encadeada (`audit_log`, spec M2-12, issue #188).
 */
import type { AuditItem } from "../../../../packages/contracts/src/bots/usage-audit.ts";
import type { SqlExecutor } from "../db/client.ts";
import { type AuditActorType, type AuditResult, uuidCase } from "./chain.ts";

export interface AuditCursor {
  readonly createdAt: string;
  readonly seq: number;
}

export interface AuditQuery {
  readonly from?: string;
  readonly to?: string;
  readonly botId?: string;
  readonly actorId?: string;
  readonly action?: string;
  readonly result?: AuditResult;
  readonly after?: AuditCursor;
  readonly limit: number;
}

export interface AuditQueryResult {
  readonly items: AuditItem[];
  readonly hasMore: boolean;
}

interface AuditQueryRow extends Record<string, unknown> {
  id: string;
  seq: string | number;
  actor_type: AuditActorType;
  actor_id: string;
  bot_id: string | null;
  action: string;
  target: string;
  purpose: string;
  result: AuditResult;
  previous_hash: string;
  hash: string;
  created_at: Date | string;
}

function rowToIso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

/**
 * Lista registros da trilha de auditoria de um workspace em ordem decrescente estável (`created_at DESC, seq DESC`)
 * com filtros opcionais (`from`, `to`, `botId`, `actorId`, `action`, `result`) e paginação por cursor.
 */
export async function queryAuditLog(
  sql: SqlExecutor,
  workspaceId: string,
  query: AuditQuery,
): Promise<AuditQueryResult> {
  const ws = uuidCase(workspaceId);
  const clauses: string[] = ["workspace_id = $1"];
  const params: unknown[] = [ws];

  if (query.from !== undefined) {
    params.push(query.from);
    clauses.push(`created_at >= $${params.length}::timestamptz`);
  }
  if (query.to !== undefined) {
    params.push(query.to);
    clauses.push(`created_at < $${params.length}::timestamptz`);
  }
  if (query.botId !== undefined) {
    params.push(uuidCase(query.botId));
    clauses.push(`bot_id = $${params.length}`);
  }
  if (query.actorId !== undefined) {
    params.push(query.actorId);
    clauses.push(`actor_id = $${params.length}`);
  }
  if (query.action !== undefined) {
    params.push(query.action);
    clauses.push(`action = $${params.length}`);
  }
  if (query.result !== undefined) {
    params.push(query.result);
    clauses.push(`result = $${params.length}`);
  }
  if (query.after !== undefined) {
    const atIdx = params.push(query.after.createdAt);
    const seqIdx = params.push(query.after.seq);
    clauses.push(`(created_at < $${atIdx}::timestamptz OR (created_at = $${atIdx}::timestamptz AND seq < $${seqIdx}))`);
  }

  const limitIdx = params.push(query.limit + 1);
  const rows = await sql.query<AuditQueryRow>(
    `SELECT id, seq, actor_type, actor_id, bot_id, action, target, purpose, result, previous_hash, hash, created_at
       FROM audit_log
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at DESC, seq DESC
      LIMIT $${limitIdx}`,
    params,
  );

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
  const items: AuditItem[] = pageRows.map((row) => ({
    id: uuidCase(row.id),
    seq: Number(row.seq),
    actorType: row.actor_type,
    actorId: row.actor_id,
    ...(row.bot_id !== null ? { botId: uuidCase(row.bot_id) } : {}),
    action: row.action,
    target: row.target,
    purpose: row.purpose,
    result: row.result,
    createdAt: rowToIso(row.created_at),
    previousHash: row.previous_hash,
    hash: row.hash,
  }));

  return { items, hasMore };
}
