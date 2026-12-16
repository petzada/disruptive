import {
  decodePushNotificationPayload,
  type PushNotificationPayload,
} from "../../../../packages/contracts/src/bots/push.ts";
import type { SqlClient } from "../db/client.ts";
import { log as defaultLog, errorCode } from "../log.ts";
import { createVapidAuthorization, encryptWebPushPayload, loadVapidKeyPair, type VapidKeyPair } from "./crypto.ts";
import { type PushDnsResolve, validatePushEndpoint } from "./egress.ts";
import { claimPushDelivery, listActivePushSubscriptions, removeGoneSubscription } from "./store.ts";

const DEFAULT_SUBJECT = "mailto:noreply@disruptive.local";
const DEFAULT_TTL_SECONDS = 86_400;
const SEND_TIMEOUT_MS = 10_000;

export interface PushRequestInit {
  method: "POST";
  headers: Record<string, string>;
  body: Uint8Array;
  redirect: "error";
  signal: AbortSignal;
}

export type PushSender = (endpoint: string, init: PushRequestInit) => Promise<{ status: number }>;

export interface PushDeliverySummary {
  sent: number;
  skipped: number;
  removed: number;
  failed: number;
}

export interface PushService {
  readonly publicKey: string | undefined;
  notifyEvent(workspaceId: string, payload: PushNotificationPayload): Promise<PushDeliverySummary>;
}

export interface PushServiceOptions {
  client: SqlClient;
  /** Chave privada VAPID (hex 64 chars ou base64url 43 chars) ou par já carregado. */
  vapidPrivateKey?: string;
  vapidKeyPair?: VapidKeyPair;
  /** Assunto VAPID (`https://...` ou `mailto:...`). */
  subject?: string;
  /** Resolvedor DNS injetável (para testes sem rede). */
  resolve?: PushDnsResolve;
  /** Transporte HTTP injetável (para testes sem rede). */
  send?: PushSender;
  now?: () => number;
  log?: typeof defaultLog;
}

const defaultSend: PushSender = async (endpoint, init) => {
  const response = await fetch(endpoint, init);
  return { status: response.status };
};

export function createPushService(options: PushServiceOptions): PushService {
  const keyPair =
    options.vapidKeyPair ?? (options.vapidPrivateKey ? loadVapidKeyPair(options.vapidPrivateKey) : undefined);
  const subject = options.subject ?? DEFAULT_SUBJECT;
  const send = options.send ?? defaultSend;
  const now = options.now ?? (() => Date.now());
  const writeLog = options.log ?? defaultLog;

  async function notifyEvent(workspaceId: string, rawPayload: PushNotificationPayload): Promise<PushDeliverySummary> {
    const summary: PushDeliverySummary = { sent: 0, skipped: 0, removed: 0, failed: 0 };
    if (keyPair === undefined) return summary;

    // Garante estritamente o formato do contrato: sem texto da DM, sem credenciais e sem ações de aprovação.
    const validated = decodePushNotificationPayload({
      kind: rawPayload.kind,
      conversationId: rawPayload.conversationId,
      eventId: rawPayload.eventId,
      ...(rawPayload.botId !== undefined ? { botId: rawPayload.botId } : {}),
    });
    const encodedPayload = Buffer.from(JSON.stringify(validated), "utf8");

    const subscriptions = await listActivePushSubscriptions(options.client, workspaceId);
    for (const sub of subscriptions) {
      try {
        const target = await validatePushEndpoint(
          sub.endpoint,
          options.resolve ? { resolve: options.resolve } : undefined,
        );
        if (!target.ok) {
          summary.skipped++;
          writeLog("warn", "destino push recusado pelo controle de saída", { reason: target.reason });
          continue;
        }

        const claimed = await claimPushDelivery(options.client, workspaceId, sub.id, validated.eventId);
        if (!claimed) {
          summary.skipped++;
          continue;
        }

        const body = encryptWebPushPayload(encodedPayload, sub.p256dh, sub.auth);
        const authorization = createVapidAuthorization({
          endpoint: sub.endpoint,
          subject,
          keyPair,
          nowSec: Math.floor(now() / 1000),
        });

        const response = await send(sub.endpoint, {
          method: "POST",
          headers: {
            Authorization: authorization,
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            TTL: String(DEFAULT_TTL_SECONDS),
            Urgency: validated.kind === "approval" ? "high" : "normal",
          },
          body,
          redirect: "error",
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });

        if (response.status === 404 || response.status === 410) {
          await removeGoneSubscription(options.client, sub.id);
          summary.removed++;
          writeLog("info", "assinatura push removida", { status: response.status });
        } else if (response.status >= 200 && response.status < 300) {
          summary.sent++;
        } else {
          summary.failed++;
          writeLog("warn", "envio push recusado pelo provedor", { status: response.status });
        }
      } catch (err) {
        summary.failed++;
        writeLog("warn", "falha ao enviar push", { code: errorCode(err) });
      }
    }

    return summary;
  }

  return {
    publicKey: keyPair?.publicKey,
    notifyEvent,
  };
}
