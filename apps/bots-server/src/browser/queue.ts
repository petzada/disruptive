/**
 * Fila global de Chromes (spec M4-05 §Modelo de dados e §Regras de segurança 7; issue #295).
 *
 * No máximo {@link MAX_CHROMES} sessões ocupam vaga ao mesmo tempo, somando todos os workspaces da VPS: `starting`,
 * `active`, `idle` e `taken`. O pedido seguinte fica `queued`, em ordem de chegada, e sobe quando abre uma vaga.
 * Toda transação que mexe na fila começa com o bloqueio consultivo {@link lockQueue} (sempre antes da trava da
 * auditoria, para nunca inverter a ordem das travas), então dois pedidos simultâneos nunca contam a mesma vaga.
 *
 * Fim do turno não fecha o Chrome na hora: a sessão fica `idle` até o prazo de inatividade. Mas um Chrome ocioso
 * (sem turno e com o bot no controle) cede a vaga a quem espera na fila (`close_reason = 'capacity'`).
 */
import { BROWSER_LIMITS } from "../../../../packages/contracts/src/bots/browser.ts";
import type { AuditActor } from "../audit/chain.ts";
import type { SqlExecutor } from "../db/client.ts";
import {
  auditSession,
  type BrowserChanges,
  closeSession,
  linkActive,
  openSessionOfBot,
  queuePosition,
  SESSION_COLUMNS,
  type SessionRow,
  updateSession,
} from "./sessions.ts";

export const MAX_CHROMES = BROWSER_LIMITS.maxChromes;
/** Chave do bloqueio consultivo da fila (global: a VPS é uma só). */
export const BROWSER_QUEUE_LOCK = 0x6472_6272;

const SYSTEM: AuditActor = { type: "system", id: "browser-queue" };
const botActor = (row: Pick<SessionRow, "bot_id">): AuditActor => ({ type: "bot", id: row.bot_id });

export async function lockQueue(tx: SqlExecutor): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock($1)", [BROWSER_QUEUE_LOCK]);
}

export type BrowserRequestOutcome =
  | { readonly kind: "granted"; readonly row: SessionRow }
  | { readonly kind: "queued"; readonly row: SessionRow; readonly position: number }
  /** O Chrome do bot está preso a outro turno ainda vivo: o pedido espera esse turno acabar. */
  | { readonly kind: "busy"; readonly row: SessionRow }
  /** Sem vínculo ativo do bot com o projeto do turno: falha fechada. */
  | { readonly kind: "refused" };

/**
 * Um turno do bot pede o browser. Reaproveita o Chrome aberto do bot (o perfil é um só) se ele estiver livre ou já for
 * deste turno; senão entra na fila. Chame com o turno já conferido (do bot, em execução). Faz `lockQueue`.
 */
export async function requestSession(
  tx: SqlExecutor,
  input: { workspaceId: string; botId: string; projectId: string; runId: string },
  changes: BrowserChanges,
): Promise<BrowserRequestOutcome> {
  await lockQueue(tx);
  if (!(await linkActive(tx, input.workspaceId, input.botId, input.projectId))) return { kind: "refused" };
  const open = await openSessionOfBot(tx, input.workspaceId, input.botId, true);
  if (open) {
    if (open.run_id !== null && open.run_id !== input.runId) return { kind: "busy", row: open };
    if (open.state === "queued") {
      const row =
        open.run_id === input.runId && open.project_id === input.projectId
          ? open
          : await updateSession(tx, open, "run_id = $3, project_id = $4", [input.runId, input.projectId]);
      const position = await queuePosition(tx, row);
      if (row !== open) await changes.changed(tx, row, position);
      return { kind: "queued", row, position };
    }
    if (open.run_id === input.runId && open.project_id === input.projectId && open.state !== "idle") {
      return { kind: "granted", row: open };
    }
    // Chrome livre do bot (ocioso, ou subindo para este turno): passa a ser deste turno e deste projeto.
    const row = await updateSession(
      tx,
      open,
      `run_id = $3, project_id = $4, last_activity_at = now(),
       state = CASE WHEN state = 'idle' THEN 'active' ELSE state END`,
      [input.runId, input.projectId],
    );
    await auditSession(tx, row, "browser.reused", botActor(row));
    await changes.changed(tx, row);
    return { kind: "granted", row };
  }
  const [inserted] = await tx.query<SessionRow>(
    `INSERT INTO browser_session (workspace_id, bot_id, project_id, run_id, state)
     VALUES ($1, $2, $3, $4, 'queued') RETURNING ${SESSION_COLUMNS}`,
    [input.workspaceId, input.botId, input.projectId, input.runId],
  );
  if (inserted === undefined) throw new Error("browser_session_insert");
  await auditSession(tx, inserted, "browser.queued", botActor(inserted), "browser");
  await promote(tx, changes);
  const now = changes.rows.get(inserted.id) ?? inserted;
  if (now.state === "starting") return { kind: "granted", row: now };
  const known = changes.queued.get(inserted.id);
  if (known) return { kind: "queued", row: known.row, position: known.position };
  const position = await queuePosition(tx, now);
  await changes.changed(tx, now, position);
  return { kind: "queued", row: now, position };
}

/**
 * Promove a fila enquanto houver vaga: o pedido mais antigo vira `starting`. Sem vaga e com fila, o Chrome ocioso mais
 * antigo (sem turno, com o bot no controle) fecha por `capacity`. As posições de quem continua esperando são
 * reavisadas. Chame depois de `lockQueue`, na mesma transação.
 */
export async function promote(tx: SqlExecutor, changes: BrowserChanges): Promise<void> {
  let moved = false;
  for (let guard = 0; guard < 64; guard++) {
    const [next] = await tx.query<SessionRow>(
      `SELECT ${SESSION_COLUMNS} FROM browser_session WHERE state = 'queued' ORDER BY queued_at, id LIMIT 1 FOR UPDATE`,
    );
    if (next === undefined) break;
    const [used] = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM browser_session WHERE state IN ('starting', 'active', 'idle', 'taken')`,
    );
    if ((used?.n ?? 0) < MAX_CHROMES) {
      const started = await updateSession(tx, next, "state = 'starting', started_at = now(), last_activity_at = now()");
      await auditSession(tx, started, "browser.opened", botActor(started), "browser");
      await changes.changed(tx, started);
      changes.granted.push(started);
      moved = true;
      continue;
    }
    const [victim] = await tx.query<SessionRow>(
      `SELECT ${SESSION_COLUMNS} FROM browser_session
        WHERE state = 'idle' AND holder = 'bot' AND run_id IS NULL
        ORDER BY last_activity_at NULLS FIRST, id LIMIT 1 FOR UPDATE`,
    );
    if (victim === undefined) break;
    await closeSession(tx, victim, "capacity", SYSTEM, changes);
    moved = true;
  }
  if (!moved) return;
  // Quem continua na fila subiu de posição: o card e o runner recebem a nova.
  const waiting = await tx.query<SessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM browser_session WHERE state = 'queued' ORDER BY queued_at, id`,
  );
  let position = 0;
  for (const row of waiting) {
    position += 1;
    await changes.changed(tx, row, position);
  }
}

/**
 * O turno acabou (concluído, falhou, interrompido ou perdido). Pedido na fila desse turno sai da fila; o Chrome do
 * turno fica ocioso (`idle`) até o prazo, ou cede a vaga se houver fila. Com o dono no controle, só solta o turno.
 */
export async function releaseRun(tx: SqlExecutor, runId: string, changes: BrowserChanges): Promise<void> {
  await lockQueue(tx);
  const rows = await tx.query<SessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM browser_session
      WHERE run_id = $1 AND state NOT IN ('closed', 'failed') FOR UPDATE`,
    [runId],
  );
  for (const row of rows) {
    if (row.state === "queued") {
      await closeSession(tx, row, "run_end", SYSTEM, changes);
      continue;
    }
    const next = await updateSession(
      tx,
      row,
      `run_id = NULL, state = CASE WHEN state IN ('starting', 'active') THEN 'idle' ELSE state END`,
    );
    await changes.changed(tx, next);
  }
  if (rows.length > 0) await promote(tx, changes);
}

/**
 * Varredura periódica (fail-closed e recursos):
 * - sessão cujo vínculo do bot com o projeto foi removido fecha (`owner`: o dono desvinculou);
 * - sem comando por 10 min fecha (`idle`); com o dono no controle e assistindo, 30 min;
 * - pedido na fila cujo turno já não está em execução sai da fila (`run_end`).
 */
export async function sweep(
  tx: SqlExecutor,
  changes: BrowserChanges,
  watched: (sessionId: string) => boolean,
  limits: { idleMs: number; takenWatchedIdleMs: number } = BROWSER_LIMITS,
): Promise<void> {
  await lockQueue(tx);
  const unlinked = await tx.query<SessionRow>(
    `SELECT ${SESSION_COLUMNS.split(",")
      .map((c) => `s.${c.trim()}`)
      .join(", ")}
       FROM browser_session s
       JOIN bot_project bp ON bp.workspace_id = s.workspace_id AND bp.bot_id = s.bot_id AND bp.project_id = s.project_id
      WHERE s.state NOT IN ('closed', 'failed') AND bp.removed_at IS NOT NULL
      FOR UPDATE OF s`,
  );
  for (const row of unlinked) await closeSession(tx, row, "owner", SYSTEM, changes);

  const stale = await tx.query<SessionRow & { idle_ms: number }>(
    `SELECT ${SESSION_COLUMNS},
            (EXTRACT(EPOCH FROM (now() - COALESCE(last_activity_at, started_at, queued_at))) * 1000)::bigint AS idle_ms
       FROM browser_session
      WHERE state IN ('starting', 'active', 'idle', 'taken')
        AND COALESCE(last_activity_at, started_at, queued_at) < now() - ($1::bigint * interval '1 millisecond')
      FOR UPDATE`,
    [limits.idleMs],
  );
  for (const row of stale) {
    if (row.state === "taken" && watched(row.id) && Number(row.idle_ms) < limits.takenWatchedIdleMs) continue;
    await closeSession(tx, row, "idle", SYSTEM, changes);
  }

  const orphans = await tx.query<SessionRow>(
    `SELECT ${SESSION_COLUMNS.split(",")
      .map((c) => `s.${c.trim()}`)
      .join(", ")}
       FROM browser_session s
       LEFT JOIN bot_turn t ON t.run_id = s.run_id AND t.state = 'running'
      WHERE s.state = 'queued' AND t.run_id IS NULL
      FOR UPDATE OF s`,
  );
  for (const row of orphans) await closeSession(tx, row, "run_end", SYSTEM, changes);
  await promote(tx, changes);
}

/**
 * O runner do bot caiu de vez (parado, revogado, substituído): o Chrome foi junto. A sessão aberta fecha por erro e a
 * vaga volta para a fila.
 */
export async function closeForGoneRunner(tx: SqlExecutor, botId: string, changes: BrowserChanges): Promise<void> {
  await lockQueue(tx);
  const rows = await tx.query<SessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM browser_session
      WHERE bot_id = $1 AND state IN ('starting', 'active', 'idle', 'taken') FOR UPDATE`,
    [botId],
  );
  for (const row of rows) await closeSession(tx, row, "error", SYSTEM, changes);
  if (rows.length > 0) await promote(tx, changes);
}

/**
 * Reinício do servidor: o estado dos runners é desconhecido e os turnos em memória se perderam. Toda sessão aberta ou
 * na fila fecha por erro; o runner recebe `browser.close` quando voltar (ver `BrowserService.recover`).
 */
export async function recoverAll(tx: SqlExecutor, changes: BrowserChanges): Promise<SessionRow[]> {
  await lockQueue(tx);
  const rows = await tx.query<SessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM browser_session WHERE state NOT IN ('closed', 'failed') FOR UPDATE`,
  );
  const closed: SessionRow[] = [];
  for (const row of rows) closed.push(await closeSession(tx, row, "error", SYSTEM, changes));
  return closed;
}
