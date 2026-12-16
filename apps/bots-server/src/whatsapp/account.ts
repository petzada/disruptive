/**
 * Conta do WhatsApp do dono (spec M4-03 [4.3.2]; docs/contracts/bots-rpc.md §M4 · WhatsApp).
 *
 * - `GET /whatsapp/account` → `{id, state, ownerJid?, historyImportedAt?, version}`.
 * - `POST /whatsapp/account` (`{apiSecretId}`): cria a instância no gateway com o webhook já apontado para
 *   `/webhooks/whatsapp/<token>` e começa a conexão. O QR chega só pelo evento `whatsapp.changed`.
 * - `POST /whatsapp/account/pairing-code` (`{phone}`): o código chega só pelo evento. 204.
 * - `DELETE /whatsapp/account`: desconecta no celular, apaga a instância e revoga o token do webhook. 204.
 * - `POST /whatsapp/account/rotate-webhook`: token novo direto ao gateway e ao Vault, nunca à UI. 204.
 *
 * Mutações: dispositivo autenticado, origem aceita, `Idempotency-Key` UUID e `lockAuditChain` + `appendAudit` na
 * mesma transação. As chamadas ao gateway rodam dentro da transação: se o gateway falha, nada é gravado (e a
 * instância recém-criada é apagada). O QR e o código de pareamento nunca vão ao banco, à resposta nem ao log: o evento
 * guardado tem só `{state}`, e os dois campos entram como sobreposição em memória do hub, na entrega ao vivo.
 */
import { type Context, Hono } from "hono";
import {
  decodeWhatsAppAccountCreate,
  decodeWhatsAppPairingCodeRequest,
} from "../../../../packages/contracts/src/bots/whatsapp.ts";
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import { hashBody, lookupIdempotency, saveIdempotency } from "../bots/store.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { readBearer } from "../devices/routes.ts";
import { authenticateDevice } from "../devices/store.ts";
import type { RealtimeHub } from "../events/hub.ts";
import { appendEvent } from "../events/log.ts";
import { type ErrorCode, fail } from "../http.ts";
import { errorCode, log } from "../log.ts";
import type { VaultSocket } from "../vault/client.ts";
import { createChatReadRoutes } from "./chats.ts";
import { type WhatsAppConnectResult, type WhatsAppGateway, WhatsAppGatewayError } from "./gateway/types.ts";
import {
  connectorSecretExists,
  newWebhookToken,
  openApiKey,
  revokeWebhookSecret,
  rotateWebhookSecret,
  sealWebhookSecret,
  tokenHash,
} from "./secrets.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY_CHARS = 4 * 1024;
/** Quanto tempo o QR (ou o código) fica disponível para quem reconectar o canal de eventos. */
export const PAIRING_OVERLAY_TTL_MS = 60_000;
const FUNNEL_PORT = 8443;

export interface QrRefreshOptions {
  readonly intervalMs: number;
  readonly attempts: number;
}
export const DEFAULT_QR_REFRESH: QrRefreshOptions = { intervalMs: 20_000, attempts: 6 };

export interface WhatsAppAccountDeps {
  readonly client: SqlClient;
  readonly hub: RealtimeHub;
  readonly webOrigin: string | undefined;
  readonly socket: VaultSocket;
  /** Sem gateway (`WHATSMIAU_URL` ausente), criar a conta responde `unavailable`. */
  readonly gateway: WhatsAppGateway | undefined;
  /** Origem pública do Funnel onde o gateway entrega o webhook (`https://host:8443`). */
  readonly webhookOrigin: string | undefined;
  /** Renovação do QR enquanto ninguém lê; `false` desliga (testes). */
  readonly qrRefresh?: QrRefreshOptions | false;
}

/** Origem pública do webhook: `BOTS_PUBLIC_ORIGIN` ou, sem ela, o host da web na porta 8443 do Funnel. */
export function whatsappWebhookOrigin(webOrigin: string | undefined, publicOrigin?: string): string | undefined {
  const source = publicOrigin ?? webOrigin;
  if (!source) return undefined;
  const url = new URL(source);
  if (url.protocol !== "https:") return undefined;
  return publicOrigin ? url.origin : `https://${url.hostname}:${FUNNEL_PORT}`;
}

type AccountRow = {
  id: string;
  instance_id: string | null;
  api_secret_id: string;
  webhook_secret_id: string;
  owner_jid: string | null;
  state: "pending_qr" | "connecting" | "connected" | "logged_out" | "error";
  history_imported_at: Date | string | null;
  version: number;
};

const ACCOUNT_COLUMNS =
  "id, instance_id, api_secret_id, webhook_secret_id, owner_jid, state, history_imported_at, version";

function toAccount(row: AccountRow) {
  return {
    id: row.id,
    state: row.state,
    ...(row.owner_jid ? { ownerJid: row.owner_jid } : {}),
    ...(row.history_imported_at ? { historyImportedAt: new Date(row.history_imported_at).toISOString() } : {}),
    version: row.version,
  };
}

async function activeAccount(sql: SqlExecutor, workspaceId: string, lock: boolean): Promise<AccountRow | undefined> {
  const [row] = await sql.query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM whatsapp_account
      WHERE workspace_id = $1 AND removed_at IS NULL${lock ? " FOR UPDATE" : ""}`,
    [workspaceId],
  );
  return row;
}

/** Falha que desfaz a transação inteira e vira um código de erro da rota. */
class Abort extends Error {
  constructor(readonly code: ErrorCode) {
    super(code);
  }
}

function gatewayFailure(error: unknown): Abort {
  if (error instanceof Abort) return error;
  if (error instanceof WhatsAppGatewayError) {
    if (error.code === "unauthorized" || error.code === "rejected") return new Abort("invalid_input");
    if (error.code === "conflict") return new Abort("conflict");
    if (error.code === "not_found") return new Abort("not_found");
    log("warn", "gateway do whatsapp falhou", { code: error.code });
    return new Abort("unavailable");
  }
  log("warn", "gateway do whatsapp falhou", { code: errorCode(error) });
  return new Abort("unavailable");
}

/**
 * Grava `whatsapp.changed {state}` e, se houver QR ou código, guarda-os só na sobreposição do hub. Retorna o id do
 * evento.
 */
export async function emitWhatsAppChanged(
  tx: SqlExecutor,
  hub: RealtimeHub,
  workspaceId: string,
  state: AccountRow["state"],
  pairing?: WhatsAppConnectResult,
): Promise<string> {
  const event = await appendEvent(tx, workspaceId, "whatsapp.changed", { state });
  const secret: Record<string, string> = {};
  if (pairing?.qr) secret.qr = pairing.qr;
  if (pairing?.pairingCode) secret.pairingCode = pairing.pairingCode;
  if (Object.keys(secret).length) hub.setOverlay(event.eventId, secret, PAIRING_OVERLAY_TTL_MS);
  return event.eventId;
}

export function createWhatsAppAccountRoutes(deps: WhatsAppAccountDeps) {
  const routes = new Hono<AuthEnv>();
  const refresh = deps.qrRefresh === undefined ? DEFAULT_QR_REFRESH : deps.qrRefresh;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const webhookUrl = (token: string) => `${deps.webhookOrigin}/webhooks/whatsapp/${token}`;

  async function deviceFor(c: Context) {
    if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
    const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
    if (!device) return fail(c, "unauthenticated");
    return device;
  }

  function stopRefresh(workspaceId: string) {
    const timer = timers.get(workspaceId);
    if (timer) clearTimeout(timer);
    timers.delete(workspaceId);
  }

  /** Renova o QR enquanto a conta espera a leitura, até o limite de tentativas. */
  function scheduleRefresh(workspaceId: string, accountId: string, left: number) {
    stopRefresh(workspaceId);
    if (!refresh || left <= 0 || !deps.gateway) return;
    const gateway = deps.gateway;
    const timer = setTimeout(() => {
      timers.delete(workspaceId);
      deps.client
        .transaction(async (tx) => {
          await lockAuditChain(tx, workspaceId);
          const account = await activeAccount(tx, workspaceId, true);
          if (!account || account.id !== accountId || account.state !== "pending_qr" || !account.instance_id)
            return false;
          const apiKey = await openApiKey(tx, deps.socket, {
            workspaceId,
            secretId: account.api_secret_id,
            use: "qr",
          });
          if (apiKey === "not_found" || apiKey === "unavailable") return false;
          const result = await gateway.connect(apiKey, account.instance_id);
          if (result.connected || !result.qr) return false;
          await emitWhatsAppChanged(tx, deps.hub, workspaceId, "pending_qr", result);
          return true;
        })
        .then((again) => {
          deps.hub.notify(workspaceId);
          if (again) scheduleRefresh(workspaceId, accountId, left - 1);
        })
        .catch((error) => log("warn", "renovação do QR do whatsapp falhou", { code: errorCode(error) }));
    }, refresh.intervalMs);
    timer.unref?.();
    timers.set(workspaceId, timer);
  }

  routes.get("/whatsapp/account", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    if (Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const account = await activeAccount(deps.client, device.workspaceId, false);
    return account ? c.json(toAccount(account)) : fail(c, "not_found");
  });

  /**
   * Mutação idempotente: corpo decodificado, transação sob `lockAuditChain`, resposta repetida para a mesma chave.
   * `run` lança `Abort` para desfazer tudo.
   */
  function mutate<B>(
    method: "post" | "delete",
    path: string,
    decode: ((raw: unknown) => B) | null,
    run: (
      tx: SqlExecutor,
      ctx: { workspaceId: string; deviceId: string },
      body: B,
    ) => Promise<{ status: 201 | 204; response: Record<string, unknown>; after?: () => void }>,
  ) {
    routes[method](path, async (c) => {
      const device = await deviceFor(c);
      if (device instanceof Response) return device;
      const key = c.req.header("idempotency-key");
      if (!key || !UUID.test(key) || Object.keys(c.req.query()).length) return fail(c, "invalid_input");
      const raw = await readBodyLimited(c.req.raw, MAX_BODY_CHARS);
      if (raw === null) return fail(c, "invalid_input");
      let body: B;
      try {
        if (decode) body = decode(JSON.parse(raw));
        else {
          if (raw !== "" && raw.trim() !== "{}") return fail(c, "invalid_input");
          body = undefined as B;
        }
      } catch {
        return fail(c, "invalid_input");
      }
      const { workspaceId, deviceId } = device;
      const idem = {
        workspaceId,
        actorKey: deviceId,
        operation: `${method.toUpperCase()} ${c.req.path.toLowerCase()}`,
        key,
        bodyHash: hashBody(raw),
      };
      let after: (() => void) | undefined;
      try {
        const result = await deps.client.transaction(async (tx) => {
          await lockAuditChain(tx, workspaceId);
          const prior = await lookupIdempotency(tx, idem);
          if (prior.kind === "conflict") throw new Abort("conflict");
          if (prior.kind === "hit")
            return { status: prior.status as 201 | 204, response: prior.response, replay: true };
          const done = await run(tx, { workspaceId, deviceId }, body);
          await saveIdempotency(tx, { ...idem, status: done.status, response: done.response });
          after = done.after;
          return { ...done, replay: false };
        });
        if (!result.replay) {
          deps.hub.notify(workspaceId);
          after?.();
        }
        return result.status === 204 ? c.body(null, 204) : c.json(result.response, 201);
      } catch (error) {
        return fail(c, gatewayFailure(error).code);
      }
    });
  }

  mutate("post", "/whatsapp/account", decodeWhatsAppAccountCreate, async (tx, { workspaceId, deviceId }, body) => {
    const gateway = deps.gateway;
    if (!gateway || !deps.webhookOrigin) throw new Abort("unavailable");
    if (await activeAccount(tx, workspaceId, true)) throw new Abort("conflict");
    const apiSecretId = body.apiSecretId.toLowerCase();
    if (!(await connectorSecretExists(tx, workspaceId, apiSecretId))) throw new Abort("not_found");
    const token = newWebhookToken();
    const webhookSecretId = await sealWebhookSecret(tx, deps.socket, workspaceId, token);
    const accountId = crypto.randomUUID();
    await tx.query(
      `INSERT INTO whatsapp_account (id, workspace_id, instance_id, api_secret_id, webhook_secret_id, webhook_token_hash)
       VALUES ($1, $2, $6, $3, $4, $5)`,
      [accountId, workspaceId, apiSecretId, webhookSecretId, tokenHash(token), accountId],
    );
    const apiKey = await openApiKey(tx, deps.socket, { workspaceId, secretId: apiSecretId, use: "create" });
    if (apiKey === "not_found") throw new Abort("not_found");
    if (apiKey === "unavailable") throw new Abort("unavailable");
    let created: string | undefined;
    let pairing: WhatsAppConnectResult;
    try {
      created = (await gateway.createInstance(apiKey, { instanceId: accountId, webhookUrl: webhookUrl(token) }))
        .instanceId;
      pairing = await gateway.connect(apiKey, created);
    } catch (error) {
      // Sem conta gravada, a instância criada não pode ficar órfã no gateway.
      if (created) await gateway.deleteInstance(apiKey, created).catch(() => {});
      throw gatewayFailure(error);
    }
    const state = pairing.connected ? "connecting" : "pending_qr";
    const [row] = await tx.query<AccountRow>(
      `UPDATE whatsapp_account SET instance_id = $3, state = $4, updated_at = now()
        WHERE workspace_id = $1 AND id = $2 RETURNING ${ACCOUNT_COLUMNS}`,
      [workspaceId, accountId, created, state],
    );
    if (!row) throw new Error("whatsapp_account");
    await appendAudit(tx, {
      workspaceId,
      actor: { type: "device", id: deviceId },
      action: "whatsapp.account.created",
      target: `whatsapp_account:${accountId}`,
      purpose: "gateway.whatsmiau",
      result: "succeeded",
    });
    await emitWhatsAppChanged(tx, deps.hub, workspaceId, state, pairing);
    return {
      status: 201,
      response: toAccount(row),
      after: () => {
        if (state === "pending_qr") scheduleRefresh(workspaceId, accountId, refresh ? refresh.attempts : 0);
      },
    };
  });

  mutate(
    "post",
    "/whatsapp/account/pairing-code",
    decodeWhatsAppPairingCodeRequest,
    async (tx, { workspaceId, deviceId }, body) => {
      const gateway = deps.gateway;
      if (!gateway) throw new Abort("unavailable");
      const account = await activeAccount(tx, workspaceId, true);
      if (!account?.instance_id) throw new Abort("not_found");
      if (account.state === "connected") throw new Abort("conflict");
      const apiKey = await openApiKey(tx, deps.socket, {
        workspaceId,
        secretId: account.api_secret_id,
        use: "pairing",
      });
      if (apiKey === "not_found") throw new Abort("not_found");
      if (apiKey === "unavailable") throw new Abort("unavailable");
      let pairing: WhatsAppConnectResult;
      try {
        pairing = await gateway.connect(apiKey, account.instance_id, { phone: body.phone });
      } catch (error) {
        throw gatewayFailure(error);
      }
      if (!pairing.pairingCode) throw new Abort("unavailable");
      await appendAudit(tx, {
        workspaceId,
        actor: { type: "device", id: deviceId },
        action: "whatsapp.account.pairing_code",
        target: `whatsapp_account:${account.id}`,
        purpose: "pairing",
        result: "succeeded",
      });
      // Nem o número completo nem o código ficam guardados.
      await emitWhatsAppChanged(tx, deps.hub, workspaceId, account.state, pairing);
      return { status: 204, response: {}, after: () => stopRefresh(workspaceId) };
    },
  );

  mutate("delete", "/whatsapp/account", null, async (tx, { workspaceId, deviceId }) => {
    const account = await activeAccount(tx, workspaceId, true);
    if (!account) throw new Abort("not_found");
    if (account.instance_id) {
      const gateway = deps.gateway;
      if (!gateway) throw new Abort("unavailable");
      const apiKey = await openApiKey(tx, deps.socket, {
        workspaceId,
        secretId: account.api_secret_id,
        use: "remove",
      });
      if (apiKey === "unavailable") throw new Abort("unavailable");
      // Chave revogada pelo dono: a conta sai daqui mesmo assim; a instância fica para ele apagar no WhatsMiau.
      if (apiKey !== "not_found") {
        try {
          await gateway.logout(apiKey, account.instance_id).catch((error: unknown) => {
            // Já desconectada ou sem sessão: segue para apagar a instância.
            if (error instanceof WhatsAppGatewayError && (error.code === "not_found" || error.code === "conflict"))
              return;
            throw error;
          });
          await gateway.deleteInstance(apiKey, account.instance_id).catch((error: unknown) => {
            if (error instanceof WhatsAppGatewayError && error.code === "not_found") return;
            throw error;
          });
        } catch (error) {
          throw gatewayFailure(error);
        }
      }
    }
    await tx.query(
      `UPDATE whatsapp_account SET removed_at = now(), state = 'logged_out', version = version + 1, updated_at = now()
        WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, account.id],
    );
    await revokeWebhookSecret(tx, workspaceId, account.webhook_secret_id);
    await appendAudit(tx, {
      workspaceId,
      actor: { type: "device", id: deviceId },
      action: "whatsapp.account.removed",
      target: `whatsapp_account:${account.id}`,
      purpose: "gateway.whatsmiau",
      result: "succeeded",
    });
    await emitWhatsAppChanged(tx, deps.hub, workspaceId, "logged_out");
    return { status: 204, response: {}, after: () => stopRefresh(workspaceId) };
  });

  mutate("post", "/whatsapp/account/rotate-webhook", null, async (tx, { workspaceId, deviceId }) => {
    const gateway = deps.gateway;
    if (!gateway || !deps.webhookOrigin) throw new Abort("unavailable");
    const account = await activeAccount(tx, workspaceId, true);
    if (!account?.instance_id) throw new Abort("not_found");
    const apiKey = await openApiKey(tx, deps.socket, {
      workspaceId,
      secretId: account.api_secret_id,
      use: "rotate",
    });
    if (apiKey === "not_found") throw new Abort("not_found");
    if (apiKey === "unavailable") throw new Abort("unavailable");
    const token = newWebhookToken();
    // O gateway passa a usar o token novo antes de o banco aceitá-lo: se ele falhar, nada muda aqui.
    try {
      await gateway.setWebhook(apiKey, account.instance_id, webhookUrl(token));
    } catch (error) {
      throw gatewayFailure(error);
    }
    if (!(await rotateWebhookSecret(tx, deps.socket, workspaceId, account.webhook_secret_id, token)))
      throw new Abort("conflict");
    await tx.query(
      `UPDATE whatsapp_account SET webhook_token_hash = $3, version = version + 1, updated_at = now()
        WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, account.id, tokenHash(token)],
    );
    await appendAudit(tx, {
      workspaceId,
      actor: { type: "device", id: deviceId },
      action: "whatsapp.webhook.rotated",
      target: `whatsapp_account:${account.id}`,
      purpose: "webhook",
      result: "succeeded",
    });
    return { status: 204, response: {} };
  });

  routes.route("/", createChatReadRoutes(deps));

  return routes;
}
