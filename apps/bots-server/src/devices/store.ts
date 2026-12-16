import { type AuditActor, appendAudit } from "../audit/chain.ts";
import { hashToken, isWellFormedToken, newSessionToken } from "../auth/session.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { appendEvent, type EventEnvelope } from "../events/log.ts";
import type { DeviceKind } from "./pairing.ts";

export interface DeviceAuth {
  deviceId: string;
  workspaceId: string;
  memberId: string;
}

/** Validade do ticket do WebSocket de eventos. */
export const EVENT_TICKET_TTL_MS = 30_000;
/** Tickets ainda não usados que um dispositivo pode ter ao mesmo tempo. */
export const MAX_PENDING_TICKETS = 5;
/** `lastSeenAt` só é regravado depois deste intervalo, para não escrever a cada requisição. */
const LAST_SEEN_RESOLUTION = "60 seconds";

/** Dispositivo ativo (não revogado) dono deste token, ou `undefined`. Atualiza `lastSeenAt`. */
export async function authenticateDevice(sql: SqlExecutor, token: string | undefined): Promise<DeviceAuth | undefined> {
  if (!isWellFormedToken(token)) return undefined;
  const [row] = await sql.query<{ id: string; workspace_id: string; member_id: string; stale: boolean }>(
    `SELECT d.id, d.workspace_id, d.member_id,
            (d.last_seen_at IS NULL OR d.last_seen_at < now() - interval '${LAST_SEEN_RESOLUTION}') AS stale
       FROM device d
       JOIN member m ON m.workspace_id = d.workspace_id AND m.id = d.member_id
      WHERE d.token_hash = $1 AND d.revoked_at IS NULL AND m.role = 'owner'`,
    [hashToken(token)],
  );
  if (row === undefined) return undefined;
  if (row.stale) await touchDevice(sql, row.id);
  return { deviceId: row.id, workspaceId: row.workspace_id, memberId: row.member_id };
}

async function touchDevice(sql: SqlExecutor, deviceId: string): Promise<void> {
  await sql.query("UPDATE device SET last_seen_at = now() WHERE id = $1 AND revoked_at IS NULL", [deviceId]);
}

/** Verdadeiro se o dispositivo ainda vale (não revogado). */
export async function isDeviceActive(sql: SqlExecutor, deviceId: string): Promise<boolean> {
  const rows = await sql.query<{ id: string }>("SELECT id FROM device WHERE id = $1 AND revoked_at IS NULL", [
    deviceId,
  ]);
  return rows.length > 0;
}

export interface DeviceRow {
  id: string;
  label: string;
  kind: DeviceKind;
  lastSeenAt?: string;
}

/**
 * Dispositivos ativos do workspace, por data de criação e id. `after` é o id do último item da página anterior
 * (o cursor opaco é montado pela rota). Retorna `null` se `after` não for um dispositivo deste workspace.
 */
export async function listDevices(
  sql: SqlExecutor,
  workspaceId: string,
  after: string | undefined,
  limit: number,
): Promise<{ items: DeviceRow[]; hasMore: boolean } | null> {
  const params: unknown[] = [workspaceId, limit + 1];
  let where = "";
  if (after !== undefined) {
    const exists = await sql.query<{ id: string }>("SELECT id FROM device WHERE workspace_id = $1 AND id = $2", [
      workspaceId,
      after,
    ]);
    if (exists.length === 0) return null;
    params.push(after);
    where = "AND (d.created_at, d.id) > (SELECT created_at, id FROM device WHERE id = $3)";
  }
  const rows = await sql.query<{
    id: string;
    label: string;
    kind: DeviceKind;
    last_seen_at: Date | string | null;
  }>(
    `SELECT d.id, d.label, d.kind, d.last_seen_at FROM device d
      WHERE d.workspace_id = $1 AND d.revoked_at IS NULL ${where}
      ORDER BY d.created_at, d.id LIMIT $2`,
    params,
  );
  const items = rows.slice(0, limit).map((row) => {
    const item: DeviceRow = { id: row.id, label: row.label, kind: row.kind };
    if (row.last_seen_at !== null) item.lastSeenAt = new Date(row.last_seen_at).toISOString();
    return item;
  });
  return { items, hasMore: rows.length > limit };
}

export interface RevokeDeviceOptions {
  actor?: AuditActor;
  /** Injetável em testes para verificar que falha na auditoria aborta a revogação. */
  recordAudit?: typeof appendAudit;
}

/**
 * Revoga um dispositivo do workspace: o token deixa de valer, os tickets pendentes são invalidados, o evento
 * `device.revoked` e a entrada de auditoria encadeada são gravados na mesma transação. Se a auditoria falhar,
 * a transação inteira é desfeita e o dispositivo permanece ativo. Fechar os canais abertos e avisar os
 * assinantes fica com quem chama, depois do commit. `revoked` é falso se já estava revogado; `undefined` se
 * não existe no workspace.
 */
export async function revokeDevice(
  client: SqlClient,
  workspaceId: string,
  deviceId: string,
  options: RevokeDeviceOptions = {},
): Promise<{ revoked: boolean; event?: EventEnvelope } | undefined> {
  const writeAudit = options.recordAudit ?? appendAudit;
  const actor: AuditActor = options.actor ?? { type: "system", id: "system" };
  return client.transaction(async (tx) => {
    const [row] = await tx.query<{ id: string; revoked_at: Date | string | null }>(
      "SELECT id, revoked_at FROM device WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
      [workspaceId, deviceId],
    );
    if (row === undefined) return undefined;
    if (row.revoked_at !== null) return { revoked: false };
    await tx.query("UPDATE device SET revoked_at = now() WHERE id = $1", [deviceId]);
    await tx.query("UPDATE event_ticket SET consumed_at = now() WHERE device_id = $1 AND consumed_at IS NULL", [
      deviceId,
    ]);
    await tx.query("DELETE FROM push_subscription WHERE workspace_id = $1 AND device_id = $2", [workspaceId, deviceId]);
    const event = await appendEvent(tx, workspaceId, "device.revoked", { deviceId });
    await writeAudit(tx, {
      workspaceId,
      actor,
      action: "device.revoked",
      target: `device:${deviceId.toLowerCase()}`,
      purpose: "device_revocation",
      result: "succeeded",
    });
    return { revoked: true, event };
  });
}

/**
 * Emite um ticket de uso único para o WebSocket de eventos. Só o resumo vai para o banco. Retorna `"limit"` se o
 * dispositivo já tem `MAX_PENDING_TICKETS` tickets válidos sem uso e `"revoked"` se deixou de valer.
 */
export async function issueEventTicket(
  client: SqlClient,
  device: DeviceAuth,
  ttlMs: number = EVENT_TICKET_TTL_MS,
): Promise<{ ticket: string; expiresAt: string } | "revoked" | "limit"> {
  return client.transaction(async (tx) => {
    const [owner] = await tx.query<{ id: string }>(
      "SELECT id FROM device WHERE id = $1 AND revoked_at IS NULL FOR UPDATE",
      [device.deviceId],
    );
    if (owner === undefined) return "revoked";
    await tx.query("DELETE FROM event_ticket WHERE expires_at < now() - interval '1 hour'");
    const [pending] = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM event_ticket
        WHERE device_id = $1 AND consumed_at IS NULL AND expires_at > now()`,
      [device.deviceId],
    );
    if ((pending?.n ?? 0) >= MAX_PENDING_TICKETS) return "limit";
    const ticket = newSessionToken();
    const [row] = await tx.query<{ expires_at: Date | string }>(
      `INSERT INTO event_ticket (workspace_id, device_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + ($4::bigint * interval '1 millisecond')) RETURNING expires_at`,
      [device.workspaceId, device.deviceId, hashToken(ticket), ttlMs],
    );
    if (row === undefined) throw new Error("ticket_insert");
    return { ticket, expiresAt: new Date(row.expires_at).toISOString() };
  });
}

/**
 * Consome um ticket: um `UPDATE` condicional garante o uso único mesmo com duas conexões simultâneas. Ticket
 * vencido, repetido, desconhecido ou de dispositivo revogado retorna `undefined`.
 */
export async function consumeEventTicket(sql: SqlExecutor, ticket: string): Promise<DeviceAuth | undefined> {
  if (!isWellFormedToken(ticket)) return undefined;
  const [row] = await sql.query<{ device_id: string; workspace_id: string; member_id: string }>(
    `UPDATE event_ticket t SET consumed_at = now()
       FROM device d
      WHERE t.token_hash = $1 AND t.consumed_at IS NULL AND t.expires_at > now()
        AND d.workspace_id = t.workspace_id AND d.id = t.device_id AND d.revoked_at IS NULL
      RETURNING t.device_id, t.workspace_id, d.member_id`,
    [hashToken(ticket)],
  );
  if (row === undefined) return undefined;
  await touchDevice(sql, row.device_id);
  return { deviceId: row.device_id, workspaceId: row.workspace_id, memberId: row.member_id };
}
