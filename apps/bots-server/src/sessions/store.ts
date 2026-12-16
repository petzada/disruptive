/**
 * Session references of the bots' CLIs (spec M2-04; migration 0002). One row per bot, project, conversation and slot:
 *
 * - `resolveSession` returns the session of a turn, created on first use. The composite key to `bot_project` refuses a
 *   bot outside the project (`bot_not_in_project`), and the project is part of the key, so another project never gets
 *   this session's history: it has a session of its own.
 * - The resume id comes from the runner's `done` (`recordDone`), idempotent by run. A session whose brain changed loses
 *   its resume id: one CLI never resumes another's session.
 * - `clearResume` drops it when the runner says the CLI can no longer resume (`resume_unavailable`).
 *
 * Everything is scoped by workspace. Nothing here holds a credential: the resume id is the CLI's own session id.
 */
import type { SqlExecutor } from "../db/client.ts";

export type BrainKind = "claude" | "acp" | "api";

export interface SessionScope {
  readonly workspaceId: string;
  readonly botId: string;
  readonly projectId: string;
  readonly conversationId: string;
  /** Sibling sessions of one conversation (parallel work, #167). Default 0. */
  readonly slot?: number;
}

export interface SessionRef {
  readonly sessionId: string;
  readonly resumeId?: string;
}

export class SessionError extends Error {
  constructor(readonly code: "bot_not_in_project" | "invalid_slot") {
    super(`session: ${code}`);
    this.name = "SessionError";
  }
}

const FK_VIOLATION = "23503";
const RESUME_ID = /^[A-Za-z0-9._:-]{1,200}$/;

function sqlState(error: unknown): string | undefined {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code ?? e?.cause?.code;
}

interface Row extends Record<string, unknown> {
  id: string;
  brain_kind: BrainKind;
  resume_id: string | null;
}

/** The session of a turn in this scope, created on first use. Safe to call again and concurrently. */
export async function resolveSession(sql: SqlExecutor, scope: SessionScope, brainKind: BrainKind): Promise<SessionRef> {
  const slot = scope.slot ?? 0;
  if (!Number.isInteger(slot) || slot < 0 || slot > 7) throw new SessionError("invalid_slot");
  const [activeLink] = await sql.query(
    `SELECT 1 FROM bot_project
      WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3 AND removed_at IS NULL
      FOR SHARE`,
    [scope.workspaceId, scope.botId, scope.projectId],
  );
  if (!activeLink) throw new SessionError("bot_not_in_project");
  const params = [scope.workspaceId, scope.botId, scope.projectId, scope.conversationId, slot, brainKind];
  let rows: Row[];
  try {
    rows = await sql.query<Row>(
      `INSERT INTO bot_session (workspace_id, bot_id, project_id, conversation_id, slot, brain_kind)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT ON CONSTRAINT bot_session_scope_key DO UPDATE
         SET brain_kind = EXCLUDED.brain_kind,
             resume_id = CASE WHEN bot_session.brain_kind = EXCLUDED.brain_kind THEN bot_session.resume_id END,
             resume_run_id = CASE WHEN bot_session.brain_kind = EXCLUDED.brain_kind THEN bot_session.resume_run_id END,
             updated_at = CASE WHEN bot_session.brain_kind = EXCLUDED.brain_kind THEN bot_session.updated_at ELSE now() END
       RETURNING id, brain_kind, resume_id`,
      params,
    );
  } catch (error) {
    if (sqlState(error) === FK_VIOLATION) throw new SessionError("bot_not_in_project");
    throw error;
  }
  const row = rows[0];
  if (!row) throw new Error("bot_session upsert returned nothing");
  return row.resume_id ? { sessionId: row.id, resumeId: row.resume_id } : { sessionId: row.id };
}

/**
 * The runner finished a run of the session with this resume id. Repeating the same run's `done` changes nothing; an
 * id outside the contract's shape is ignored. Returns whether the row changed.
 */
export async function recordDone(
  sql: SqlExecutor,
  ref: { workspaceId: string; sessionId: string; runId: string; resumeId?: string },
): Promise<boolean> {
  if (ref.resumeId === undefined || !RESUME_ID.test(ref.resumeId)) return false;
  const rows = await sql.query<{ id: string }>(
    `UPDATE bot_session SET resume_id = $3, resume_run_id = $4, updated_at = now()
      WHERE workspace_id = $1 AND id = $2 AND resume_run_id IS DISTINCT FROM $4
      RETURNING id`,
    [ref.workspaceId, ref.sessionId, ref.resumeId, ref.runId],
  );
  return rows.length > 0;
}

/** The CLI can no longer resume this session: the next turn starts a new one, in the same scope. */
export async function clearResume(sql: SqlExecutor, ref: { workspaceId: string; sessionId: string }): Promise<void> {
  await sql.query(
    `UPDATE bot_session SET resume_id = NULL, resume_run_id = NULL, updated_at = now()
      WHERE workspace_id = $1 AND id = $2`,
    [ref.workspaceId, ref.sessionId],
  );
}

export async function getSession(
  sql: SqlExecutor,
  workspaceId: string,
  sessionId: string,
): Promise<(SessionScope & SessionRef & { brainKind: BrainKind }) | undefined> {
  const [row] = await sql.query<{
    id: string;
    bot_id: string;
    project_id: string;
    conversation_id: string;
    slot: number;
    brain_kind: BrainKind;
    resume_id: string | null;
  }>(
    `SELECT id, bot_id, project_id, conversation_id, slot, brain_kind, resume_id
       FROM bot_session WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, sessionId],
  );
  if (!row) return undefined;
  return {
    workspaceId,
    sessionId: row.id,
    botId: row.bot_id,
    projectId: row.project_id,
    conversationId: row.conversation_id,
    slot: row.slot,
    brainKind: row.brain_kind,
    ...(row.resume_id ? { resumeId: row.resume_id } : {}),
  };
}
