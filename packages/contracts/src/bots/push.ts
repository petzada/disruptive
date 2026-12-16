/**
 * Web Push por dispositivo no bots-server (contrato `docs/contracts/bots-rpc.md` § Push, uso e auditoria,
 * spec M2-10, issue #184).
 *
 * - `GET /api/v1/push/key` (dispositivo): 200 {@link PushKeyResponse}.
 * - `POST /api/v1/push/subscriptions` (dispositivo): 201 {@link PushSubscriptionCreated}.
 * - `DELETE /api/v1/push/subscriptions/:id` (dispositivo): 204, só no próprio dispositivo.
 * - Payload cifrado: {@link PushNotificationPayload}, sempre genérico e sem texto da DM ou credencial.
 */

import * as Schema from "effect/Schema";

export const PUSH_KEY_PATH = "/api/v1/push/key";
export const PUSH_SUBSCRIPTIONS_PATH = "/api/v1/push/subscriptions";

export const PushKeyResponse = Schema.Struct({
  publicKey: Schema.String,
});
export type PushKeyResponse = typeof PushKeyResponse.Type;

export const PushSubscriptionKeys = Schema.Struct({
  p256dh: Schema.String,
  auth: Schema.String,
});
export type PushSubscriptionKeys = typeof PushSubscriptionKeys.Type;

export const PushSubscriptionCreateRequest = Schema.Struct({
  endpoint: Schema.String,
  keys: PushSubscriptionKeys,
});
export type PushSubscriptionCreateRequest = typeof PushSubscriptionCreateRequest.Type;

export const PushSubscriptionCreated = Schema.Struct({
  id: Schema.String,
});
export type PushSubscriptionCreated = typeof PushSubscriptionCreated.Type;

export const PushNotificationKind = Schema.Literals(["message", "approval"]);
export type PushNotificationKind = typeof PushNotificationKind.Type;

export const PushNotificationPayload = Schema.Struct({
  kind: PushNotificationKind,
  conversationId: Schema.String,
  eventId: Schema.String,
  botId: Schema.optionalKey(Schema.String),
});
export type PushNotificationPayload = typeof PushNotificationPayload.Type;

export const decodePushKeyResponse = Schema.decodeUnknownSync(PushKeyResponse);
export const decodePushSubscriptionCreateRequest = Schema.decodeUnknownSync(PushSubscriptionCreateRequest);
export const decodePushSubscriptionCreated = Schema.decodeUnknownSync(PushSubscriptionCreated);
export const decodePushNotificationPayload = Schema.decodeUnknownSync(PushNotificationPayload);
