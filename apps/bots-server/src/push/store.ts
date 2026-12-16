import type { SqlExecutor } from "../db/client.ts";

export interface PushSubscriptionRow {
  id: string;
  deviceId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface UpsertPushSubscriptionInput {
  workspaceId: string;
  deviceId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Cria ou atualiza a assinatura de Web Push vinculada ao dispositivo. */
export async function upsertPushSubscription(
  sql: SqlExecutor,
  input: UpsertPushSubscriptionInput,
): Promise<{ id: string }> {
  const [row] = await sql.query<{ id: string }>(
    `INSERT INTO push_subscription (workspace_id, device_id, endpoint, p256dh, auth, state, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'active', now())
     ON CONFLICT (workspace_id, device_id, endpoint)
     DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, state = 'active', updated_at = now()
     RETURNING id`,
    [input.workspaceId, input.deviceId, input.endpoint, input.p256dh, input.auth],
  );
  if (row === undefined) throw new Error("push_subscription_upsert");
  return { id: row.id.toLowerCase() };
}

/** Remove uma assinatura somente se pertencer ao próprio dispositivo autenticado. */
export async function deletePushSubscription(
  sql: SqlExecutor,
  workspaceId: string,
  deviceId: string,
  subscriptionId: string,
): Promise<boolean> {
  const rows = await sql.query<{ id: string }>(
    `DELETE FROM push_subscription
      WHERE workspace_id = $1 AND device_id = $2 AND id = $3
     RETURNING id`,
    [workspaceId, deviceId, subscriptionId],
  );
  return rows.length > 0;
}

/** Remove uma assinatura inválida/expirada (após resposta 404 ou 410 do serviço de push). */
export async function removeGoneSubscription(sql: SqlExecutor, subscriptionId: string): Promise<void> {
  await sql.query("DELETE FROM push_subscription WHERE id = $1", [subscriptionId]);
}

/** Lista assinaturas ativas de dispositivos não revogados no workspace. */
export async function listActivePushSubscriptions(
  sql: SqlExecutor,
  workspaceId: string,
): Promise<PushSubscriptionRow[]> {
  const rows = await sql.query<{
    id: string;
    device_id: string;
    endpoint: string;
    p256dh: string;
    auth: string;
  }>(
    `SELECT s.id, s.device_id, s.endpoint, s.p256dh, s.auth
       FROM push_subscription s
       JOIN device d ON d.workspace_id = s.workspace_id AND d.id = s.device_id
      WHERE s.workspace_id = $1 AND s.state = 'active' AND d.revoked_at IS NULL
      ORDER BY s.created_at, s.id`,
    [workspaceId],
  );
  return rows.map((row) => ({
    id: row.id.toLowerCase(),
    deviceId: row.device_id.toLowerCase(),
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth,
  }));
}

/**
 * Reserva a entrega de `(subscriptionId, eventId)` atomicamente.
 * Retorna `true` na primeira tentativa e `false` se o evento já foi entregue para esta assinatura.
 */
export async function claimPushDelivery(
  sql: SqlExecutor,
  workspaceId: string,
  subscriptionId: string,
  eventId: string,
): Promise<boolean> {
  const rows = await sql.query<{ event_id: string }>(
    `INSERT INTO push_delivery (workspace_id, subscription_id, event_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (subscription_id, event_id) DO NOTHING
     RETURNING event_id`,
    [workspaceId, subscriptionId, eventId],
  );
  return rows.length > 0;
}
