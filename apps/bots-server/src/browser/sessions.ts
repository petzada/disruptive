/**
 * Sessões do browser do bot no banco (spec M4-05 §Modelo de dados; issue #295).
 *
 * Uma sessão é o Chrome de um bot: no máximo uma aberta por bot (o perfil é um só). Toda mudança de estado sobe a
 * `version`, grava `browser.changed` na mesma transação e entra num {@link BrowserChanges}, que quem chamou aplica
 * depois do commit (quadros de controle ao runner, estado na visão ao vivo e aviso aos clientes).
 */
import type {
  BrowserCloseReason,
  BrowserHolder,
  BrowserSessionState,
} from "../../../../packages/contracts/src/bots/browser.ts";
import { type AuditActor, appendAudit } from "../audit/chain.ts";
import type { SqlExecutor } from "../db/client.ts";
import { appendEvent } from "../events/log.ts";

export const SESSION_COLUMNS = `id, workspace_id, bot_id, project_id, run_id, state, holder, taken_by_device_id,
  current_host, queued_at, started_at, last_activity_at, closed_at, close_reason, version`;

export interface SessionRow extends Record<string, unknown> {
  id: string;
  workspace_id: string;
  bot_id: string;
  project_id: string;
  run_id: string | null;
  state: BrowserSessionState;
  holder: BrowserHolder;
  taken_by_device_id: string | null;
  current_host: string | null;
  queued_at: Date | string;
  started_at: Date | string | null;
  last_activity_at: Date | string | null;
  closed_at: Date | string | null;
  close_reason: BrowserCloseReason | null;
  version: number;
}

/** Estados que ocupam uma vaga de Chrome. */
export const RUNNING_STATES = ["starting", "active", "idle", "taken"] as const;

const iso = (value: Date | string | null): string | undefined =>
  value === null ? undefined : (value instanceof Date ? value : new Date(value)).toISOString();

/** O formato do contrato (`BrowserSession`). */
export function sessionView(row: SessionRow, queuePosition?: number) {
  const lastActivityAt = iso(row.last_activity_at);
  return {
    id: row.id,
    botId: row.bot_id,
    projectId: row.project_id,
    state: row.state,
    holder: row.holder,
    ...(row.current_host !== null ? { currentHost: row.current_host } : {}),
    ...(queuePosition !== undefined ? { queuePosition } : {}),
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
    version: row.version,
  };
}

/** A sessão aberta (ou na fila) do bot, se houver. */
export async function openSessionOfBot(
  sql: SqlExecutor,
  workspaceId: string,
  botId: string,
  lock = false,
): Promise<SessionRow | undefined> {
  const [row] = await sql.query<SessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM browser_session
      WHERE workspace_id = $1 AND bot_id = $2 AND state NOT IN ('closed', 'failed')${lock ? " FOR UPDATE" : ""}`,
    [workspaceId, botId],
  );
  return row;
}

export async function getSession(
  sql: SqlExecutor,
  workspaceId: string,
  sessionId: string,
  lock = false,
): Promise<SessionRow | undefined> {
  const [row] = await sql.query<SessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM browser_session WHERE workspace_id = $1 AND id = $2${lock ? " FOR UPDATE" : ""}`,
    [workspaceId, sessionId],
  );
  return row;
}

/** Vínculo ativo do bot com o projeto (`bot_project.removed_at IS NULL`). Sem ele, tudo falha fechado. */
export async function linkActive(sql: SqlExecutor, workspaceId: string, botId: string, projectId: string) {
  const [row] = await sql.query<{ ok: boolean }>(
    `SELECT true AS ok FROM bot_project
      WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3 AND removed_at IS NULL`,
    [workspaceId, botId, projectId],
  );
  return row !== undefined;
}

/** Posição na fila global (1 = a próxima), por ordem de chegada. */
export async function queuePosition(sql: SqlExecutor, row: Pick<SessionRow, "id">): Promise<number> {
  // Comparado no banco: `queued_at` tem microssegundos, que um `Date` perderia.
  const [found] = await sql.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM browser_session q, browser_session me
      WHERE me.id = $1 AND q.state = 'queued' AND (q.queued_at, q.id) <= (me.queued_at, me.id)`,
    [row.id],
  );
  return found?.n ?? 1;
}

/** Registra um comando do bot no browser: o prazo de inatividade recomeça. Não muda a versão. */
export async function touchSession(sql: SqlExecutor, workspaceId: string, sessionId: string): Promise<void> {
  await sql.query(
    `UPDATE browser_session SET last_activity_at = now()
      WHERE workspace_id = $1 AND id = $2 AND state NOT IN ('closed', 'failed')`,
    [workspaceId, sessionId],
  );
}

/** Finalidade de auditoria com o host apenas (nada de caminho, consulta ou título). */
export function hostPurpose(host: string | null): string {
  const value = host?.toLowerCase() ?? "";
  return /^[a-z][a-z0-9.-]{0,63}$/.test(value) ? value : "browser";
}

export async function auditSession(
  tx: SqlExecutor,
  row: SessionRow,
  action: string,
  actor: AuditActor,
  purpose: string = hostPurpose(row.current_host),
): Promise<void> {
  await appendAudit(tx, {
    workspaceId: row.workspace_id,
    actor,
    botId: row.bot_id,
    action,
    target: `browser:${row.id}`,
    purpose,
    result: "succeeded",
  });
}

/**
 * O que mudou numa transação, para aplicar depois do commit. `granted`, `closed` e `control` viram quadros ao runner;
 * `rows` atualizam a visão ao vivo; `workspaces` recebem o aviso de eventos.
 */
export class BrowserChanges {
  readonly rows = new Map<string, SessionRow>();
  readonly granted: SessionRow[] = [];
  readonly closed: SessionRow[] = [];
  readonly control: { row: SessionRow; holder: BrowserHolder }[] = [];
  readonly queued = new Map<string, { row: SessionRow; position: number }>();
  readonly workspaces = new Set<string>();

  /** Grava `browser.changed` na transação e guarda a linha nova. */
  async changed(tx: SqlExecutor, row: SessionRow, position?: number): Promise<void> {
    await appendEvent(tx, row.workspace_id, "browser.changed", {
      botId: row.bot_id,
      sessionId: row.id,
      state: row.state,
      holder: row.holder,
      ...(position !== undefined ? { queuePosition: position } : {}),
    });
    this.rows.set(row.id, row);
    this.workspaces.add(row.workspace_id);
    if (row.state === "queued" && position !== undefined) this.queued.set(row.id, { row, position });
    else this.queued.delete(row.id);
  }

  get empty(): boolean {
    return this.rows.size === 0;
  }
}

/**
 * Atualiza a sessão com `set` (fragmento SQL sobre as colunas) e sobe a versão. Os valores vão como `$3...`.
 * Devolve a linha nova.
 */
export async function updateSession(
  tx: SqlExecutor,
  row: Pick<SessionRow, "workspace_id" | "id">,
  set: string,
  params: readonly unknown[] = [],
): Promise<SessionRow> {
  const [updated] = await tx.query<SessionRow>(
    `UPDATE browser_session SET ${set}, version = version + 1
      WHERE workspace_id = $1 AND id = $2 RETURNING ${SESSION_COLUMNS}`,
    [row.workspace_id, row.id, ...params],
  );
  if (updated === undefined) throw new Error("browser_session_update");
  return updated;
}

/**
 * Encerra a sessão (`closed`, ou `failed` quando o Chrome falhou), solta o controle e o turno, audita e grava o evento.
 * Quem chama promove a fila depois (`promote`), na mesma transação.
 */
export async function closeSession(
  tx: SqlExecutor,
  row: SessionRow,
  reason: BrowserCloseReason,
  actor: AuditActor,
  changes: BrowserChanges,
  failed = false,
): Promise<SessionRow> {
  const wasRunning = row.state !== "queued";
  const closed = await updateSession(
    tx,
    row,
    `state = $3, closed_at = now(), close_reason = $4, holder = 'bot', taken_by_device_id = NULL, run_id = NULL`,
    [failed ? "failed" : "closed", reason],
  );
  await auditSession(tx, closed, "browser.closed", actor, reason);
  await changes.changed(tx, closed);
  if (wasRunning) changes.closed.push(closed);
  return closed;
}
