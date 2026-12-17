/**
 * Webhook público do WhatsApp: `POST /webhooks/whatsapp/:token` no listener de webhooks, alcançado pelo Funnel por
 * `deploy/ingress/gate.ts` (spec M4-03 §Regras 1; ADR 0002).
 *
 * - O WhatsMiau não assina: o token de 32 bytes no caminho é a credencial. A conta é localizada pelo SHA-256 do token,
 *   conferido em tempo constante; token desconhecido, malformado ou de conta removida recebe o mesmo 404, sem corpo.
 * - Corpo até 256 KB (413 acima), 120 requisições por minuto por token e por origem (429).
 * - Evento de outra instância é ignorado. Mensagem repetida (mesmo `remote_id`) não grava nada de novo.
 * - Nada do corpo vai para log; o caminho nunca é registrado (no máximo como `/webhooks/whatsapp/[token]`).
 *
 * Também aqui: `classifyMessageOrigin`, a exceção do dono (§Regras 3). Uma mensagem `from_me` numa conversa do dono só
 * vira `whatsapp_owner` depois de confirmada no gateway com a chave do Vault; sem confirmação, é `whatsapp`.
 */
import { timingSafeEqual } from "node:crypto";
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import type { RealtimeHub } from "../events/hub.ts";
import { appendEvent } from "../events/log.ts";
import { errorCode, log } from "../log.ts";
import type { VaultSocket } from "../vault/client.ts";
import type { WhatsAppConnection, WhatsAppGateway } from "./gateway/types.ts";
import { importHistory, storeMessages } from "./history.ts";
import { isOwnerChat, type WhatsAppChatKind } from "./scopes.ts";
import { openApiKey, tokenHash, WEBHOOK_TOKEN, WHATSAPP_ACTOR } from "./secrets.ts";

export const WHATSAPP_WEBHOOK_PATH = /^\/webhooks\/whatsapp\/([^/]+)$/;
export const WHATSAPP_MAX_BODY = 256 * 1024;
export const WHATSAPP_RATE_PER_MINUTE = 120;
/** Como o caminho aparece em qualquer registro: nunca com o token. */
export const WHATSAPP_LOGGED_PATH = "/webhooks/whatsapp/[token]";

type AccountRow = {
  id: string;
  workspace_id: string;
  instance_id: string | null;
  owner_jid: string | null;
  state: WhatsAppConnection | "error";
  webhook_token_hash: Uint8Array;
};

function limiter(perMinute: number) {
  const counts = new Map<string, number>();
  let minute = 0;
  return (key: string, now: Date) => {
    const current = Math.floor(now.getTime() / 60000);
    if (current !== minute) {
      minute = current;
      counts.clear();
    }
    const count = counts.get(key) ?? 0;
    if (count >= perMinute || (!count && counts.size >= 10000)) return false;
    counts.set(key, count + 1);
    return true;
  };
}

async function readLimited(request: Request): Promise<Uint8Array | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > WHATSAPP_MAX_BODY)) return null;
  if (!request.body) return new Uint8Array(0);
  const bytes = new Uint8Array(WHATSAPP_MAX_BODY);
  let size = 0;
  for await (const part of request.body) {
    if (size + part.length > WHATSAPP_MAX_BODY) return null;
    bytes.set(part, size);
    size += part.length;
  }
  return bytes.subarray(0, size);
}

export interface WhatsAppWebhookDeps {
  readonly client: SqlClient;
  readonly hub: RealtimeHub;
  readonly gateway: WhatsAppGateway;
  readonly clock?: () => Date;
  /** Mensagens novas gravadas por um evento `message`, chamado depois do commit (motor, #291). */
  readonly onMessages?: (workspaceId: string, messageIds: readonly string[]) => void;
}

/** Estado da conta a partir do evento de conexão. Sem dono conhecido, "conectando" ainda é esperar o QR. */
function nextState(event: WhatsAppConnection, ownerJid: string | null): AccountRow["state"] {
  if (event === "connecting" && ownerJid === null) return "pending_qr";
  return event;
}

/**
 * Cria o tratador de `POST /webhooks/whatsapp/:token`. Responde sempre sem corpo: 202 aceito (inclusive evento
 * ignorado), 400 JSON inválido, 404 token desconhecido, 413 corpo grande, 429 limite, 503 falha.
 */
export function createWhatsAppWebhook(deps: WhatsAppWebhookDeps) {
  const clock = deps.clock ?? (() => new Date());
  const allow = limiter(WHATSAPP_RATE_PER_MINUTE);
  const empty = (status: number) => new Response(null, { status, headers: { "cache-control": "no-store" } });

  async function receive(request: Request, ip: string): Promise<number> {
    const match = WHATSAPP_WEBHOOK_PATH.exec(new URL(request.url).pathname);
    if (!match || request.method !== "POST" || request.headers.has("upgrade")) return 404;
    const token = match[1] ?? "";
    const now = clock();
    if (!allow(`ip:${ip}`, now)) return 429;
    // Malformado é tão desconhecido quanto um token errado: mesmo 404.
    if (!WEBHOOK_TOKEN.test(token)) return 404;
    const hash = tokenHash(token);
    // O limite vale igual para token conhecido e desconhecido: a resposta não revela qual é qual.
    if (!allow(`token:${hash.toString("hex")}`, now)) return 429;
    const raw = await readLimited(request);
    if (!raw) return 413;

    const [account] = await deps.client.query<AccountRow>(
      `SELECT id, workspace_id, instance_id, owner_jid, state, webhook_token_hash
         FROM whatsapp_account WHERE webhook_token_hash = $1 AND removed_at IS NULL`,
      [hash],
    );
    const stored = account ? Buffer.from(account.webhook_token_hash) : Buffer.alloc(32);
    if (!timingSafeEqual(stored, hash) || !account) return 404;

    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    } catch {
      return 400;
    }
    const event = deps.gateway.parseEvent(payload);
    // Evento que não guardamos, ou de outra instância: aceito e ignorado.
    if (!event || !account.instance_id || event.instanceId !== account.instance_id) return 202;

    const workspaceId = account.workspace_id;
    const inserted: string[] = [];
    await deps.client.transaction(async (tx) => {
      await lockAuditChain(tx, workspaceId);
      const [current] = await tx.query<{ owner_jid: string | null; state: AccountRow["state"] }>(
        "SELECT owner_jid, state FROM whatsapp_account WHERE workspace_id = $1 AND id = $2 AND removed_at IS NULL FOR UPDATE",
        [workspaceId, account.id],
      );
      if (!current) return;
      const ref = { workspaceId, accountId: account.id, ownerJid: current.owner_jid };
      if (event.kind === "message") {
        await storeMessages(tx, ref, [event.message], inserted);
      } else if (event.kind === "history") {
        if (await importHistory(tx, ref, event.messages, event.done))
          await appendEvent(tx, workspaceId, "whatsapp.changed", { state: current.state });
      } else {
        const owner = event.ownerJid && event.ownerJid.length <= 128 ? event.ownerJid : current.owner_jid;
        const state = nextState(event.state, owner);
        if (state === current.state && owner === current.owner_jid) return;
        await tx.query(
          `UPDATE whatsapp_account SET state = $3, owner_jid = $4, version = version + 1, updated_at = now()
            WHERE workspace_id = $1 AND id = $2`,
          [workspaceId, account.id, state, owner],
        );
        // A conversa comigo mesmo é conhecida só depois de conectar: se já existia como direta, vira `self`.
        if (owner)
          await tx.query(
            "UPDATE whatsapp_chat SET kind = 'self' WHERE workspace_id = $1 AND account_id = $2 AND jid = $3 AND kind = 'direct'",
            [workspaceId, account.id, owner],
          );
        await appendAudit(tx, {
          workspaceId,
          actor: WHATSAPP_ACTOR,
          action: "whatsapp.account.state",
          target: `whatsapp_account:${account.id}`,
          purpose: `state.${state}`,
          result: "succeeded",
        });
        await appendEvent(tx, workspaceId, "whatsapp.changed", { state });
      }
    });
    deps.hub.notify(workspaceId);
    if (inserted.length > 0) deps.onMessages?.(workspaceId, inserted);
    return 202;
  }

  return async (request: Request, ip: string): Promise<Response> => {
    try {
      return empty(await receive(request, ip));
    } catch (error) {
      log("warn", "webhook do whatsapp falhou", { path: WHATSAPP_LOGGED_PATH, code: errorCode(error) });
      return empty(503);
    }
  };
}

export type MessageOrigin = "whatsapp" | "whatsapp_owner";

/**
 * Origem de uma mensagem guardada (spec M4-03 §Regras 2 e 3). `whatsapp_owner` só quando é `from_me`, está numa
 * conversa do dono (comigo mesmo ou grupo só do dono), a conta está conectada e o gateway confirma a mesma mensagem
 * (id, conversa, `fromMe` e texto). Qualquer falha resolve para `whatsapp` (não confiável).
 */
export async function classifyMessageOrigin(
  deps: { readonly client: SqlClient; readonly socket: VaultSocket; readonly gateway: WhatsAppGateway },
  input: { readonly workspaceId: string; readonly messageId: string },
): Promise<MessageOrigin> {
  try {
    return await deps.client.transaction(async (tx: SqlExecutor) => {
      const [row] = await tx.query<{
        remote_id: string;
        from_me: boolean;
        text: string;
        jid: string;
        kind: WhatsAppChatKind;
        owner_only: boolean;
        instance_id: string | null;
        api_secret_id: string;
        state: string;
      }>(
        `SELECT m.remote_id, m.from_me, m.text, c.jid, c.kind, c.owner_only, a.instance_id, a.api_secret_id, a.state
           FROM whatsapp_message m
           JOIN whatsapp_chat c ON c.workspace_id = m.workspace_id AND c.id = m.chat_id
           JOIN whatsapp_account a ON a.workspace_id = c.workspace_id AND a.id = c.account_id
          WHERE m.workspace_id = $1 AND m.id = $2 AND a.removed_at IS NULL`,
        [input.workspaceId, input.messageId],
      );
      if (!row?.from_me || !isOwnerChat({ kind: row.kind, ownerOnly: row.owner_only })) return "whatsapp";
      if (row.state !== "connected" || !row.instance_id) return "whatsapp";
      await lockAuditChain(tx, input.workspaceId);
      const apiKey = await openApiKey(tx, deps.socket, {
        workspaceId: input.workspaceId,
        secretId: row.api_secret_id,
        use: "confirm",
      });
      if (apiKey === "not_found" || apiKey === "unavailable") return "whatsapp";
      const confirmed = await deps.gateway
        .getMessage(apiKey, row.instance_id, { chatJid: row.jid, id: row.remote_id, fromMe: true })
        .catch(() => null);
      return confirmed?.fromMe && confirmed.chatJid === row.jid && confirmed.text === row.text
        ? "whatsapp_owner"
        : "whatsapp";
    });
  } catch {
    return "whatsapp";
  }
}
