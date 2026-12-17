/**
 * Assumir e devolver o browser do bot (spec M4-05 §Regras de segurança 4 e 10; issue #295).
 *
 * Porte reduzido de agentes.chat (`packages/engine/src/browser/handoff.ts`, desktop-v0.9.12, AGPL-3.0-only): o controle
 * é exclusivo e quem chega depois numa corrida recebe conflito. Sem pedidos de ajuda do agente, sem prazo de controle,
 * sem desktop nem máquinas compartilhadas: um perfil por bot, um dono, um dispositivo no controle por vez.
 *
 * - Assumir: só com o Chrome de pé (`starting`, `active` ou `idle`) e o bot no controle; a `version` decide a corrida
 *   entre dois dispositivos (o segundo recebe 409). O bot fica sem controle: suas ferramentas respondem `browser_taken`.
 * - Devolver: só o dispositivo que assumiu. A nota vai para `browser_handoff` e entra na DM como mensagem do dono; a
 *   auditoria nunca leva a nota.
 * - Fechar e apagar o perfil: ações do dono, auditadas. Apagar o perfil fecha a sessão antes.
 *
 * Toda função aqui roda dentro da transação da rota, depois de `lockQueue` e da trava da auditoria.
 */
import { type AuditActor, appendAudit } from "../audit/chain.ts";
import type { SqlExecutor } from "../db/client.ts";
import { promote } from "./queue.ts";
import {
  auditSession,
  type BrowserChanges,
  closeSession,
  getSession,
  linkActive,
  openSessionOfBot,
  type SessionRow,
  updateSession,
} from "./sessions.ts";

export type HandoffError = "not_found" | "conflict" | "forbidden";

const device = (deviceId: string): AuditActor => ({ type: "device", id: deviceId });

/** A sessão do workspace com vínculo ativo do bot com o projeto dela; senão `not_found` (sem revelar nada). */
async function visibleSession(
  tx: SqlExecutor,
  workspaceId: string,
  sessionId: string,
): Promise<SessionRow | "not_found"> {
  const row = await getSession(tx, workspaceId, sessionId, true);
  if (!row) return "not_found";
  if (!(await linkActive(tx, workspaceId, row.bot_id, row.project_id))) return "not_found";
  return row;
}

export async function takeSession(
  tx: SqlExecutor,
  input: { workspaceId: string; sessionId: string; deviceId: string; version: number },
  changes: BrowserChanges,
): Promise<SessionRow | HandoffError> {
  const row = await visibleSession(tx, input.workspaceId, input.sessionId);
  if (row === "not_found") return row;
  if (row.version !== input.version) return "conflict";
  if (row.holder !== "bot" || !["starting", "active", "idle"].includes(row.state)) return "conflict";
  const taken = await updateSession(
    tx,
    row,
    "state = 'taken', holder = 'owner', taken_by_device_id = $3, last_activity_at = now()",
    [input.deviceId],
  );
  await tx.query(
    "INSERT INTO browser_handoff (workspace_id, session_id, kind, device_id) VALUES ($1, $2, 'take', $3)",
    [input.workspaceId, taken.id, input.deviceId],
  );
  await auditSession(tx, taken, "browser.taken", device(input.deviceId));
  await changes.changed(tx, taken);
  changes.control.push({ row: taken, holder: "owner" });
  return taken;
}

export async function returnSession(
  tx: SqlExecutor,
  input: { workspaceId: string; sessionId: string; deviceId: string; version: number; note?: string },
  changes: BrowserChanges,
): Promise<{ row: SessionRow; handoffId: string } | HandoffError> {
  const row = await visibleSession(tx, input.workspaceId, input.sessionId);
  if (row === "not_found") return row;
  if (row.state !== "taken") return "conflict";
  if (row.taken_by_device_id !== input.deviceId) return "forbidden";
  if (row.version !== input.version) return "conflict";
  const back = await updateSession(
    tx,
    row,
    `holder = 'bot', taken_by_device_id = NULL, last_activity_at = now(),
     state = CASE WHEN run_id IS NULL THEN 'idle' ELSE 'active' END`,
  );
  const [handoff] = await tx.query<{ id: string }>(
    `INSERT INTO browser_handoff (workspace_id, session_id, kind, device_id, note)
     VALUES ($1, $2, 'return', $3, $4) RETURNING id`,
    [input.workspaceId, back.id, input.deviceId, input.note ?? null],
  );
  if (!handoff) throw new Error("browser_handoff_insert");
  // Só o host: a nota nunca entra na auditoria.
  await auditSession(tx, back, "browser.returned", device(input.deviceId));
  await changes.changed(tx, back);
  changes.control.push({ row: back, holder: "bot" });
  // Com a vaga livre de novo (idle sem turno), a fila pode precisar dela.
  await promote(tx, changes);
  return { row: changes.rows.get(back.id) ?? back, handoffId: handoff.id };
}

export async function closeByOwner(
  tx: SqlExecutor,
  input: { workspaceId: string; sessionId: string; deviceId: string; version: number },
  changes: BrowserChanges,
): Promise<SessionRow | HandoffError> {
  const row = await visibleSession(tx, input.workspaceId, input.sessionId);
  if (row === "not_found") return row;
  if (row.state === "closed" || row.state === "failed") return "conflict";
  if (row.version !== input.version) return "conflict";
  const closed = await closeSession(tx, row, "owner", device(input.deviceId), changes);
  await promote(tx, changes);
  return closed;
}

/**
 * Apaga os logins do bot: fecha a sessão aberta (`profile_cleared`) e audita. O runner apaga o perfil depois do commit
 * (`browser.profile.clear`). Bot de outro workspace: `not_found`.
 */
export async function clearProfile(
  tx: SqlExecutor,
  input: { workspaceId: string; botId: string; deviceId: string },
  changes: BrowserChanges,
): Promise<{ closed?: SessionRow } | HandoffError> {
  const [bot] = await tx.query<{ id: string }>("SELECT id FROM bot WHERE workspace_id = $1 AND id = $2", [
    input.workspaceId,
    input.botId,
  ]);
  if (!bot) return "not_found";
  const open = await openSessionOfBot(tx, input.workspaceId, input.botId, true);
  const closed = open ? await closeSession(tx, open, "profile_cleared", device(input.deviceId), changes) : undefined;
  await appendAudit(tx, {
    workspaceId: input.workspaceId,
    actor: device(input.deviceId),
    botId: input.botId,
    action: "browser.profile_cleared",
    target: `bot:${input.botId}`,
    purpose: "browser",
    result: "succeeded",
  });
  if (closed) await promote(tx, changes);
  return closed ? { closed } : {};
}
