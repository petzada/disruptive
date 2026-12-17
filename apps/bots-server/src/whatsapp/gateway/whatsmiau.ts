/**
 * `WhatsAppGateway` sobre a API REST do WhatsMiau (spec M4-03 [4.3.2]; ADR 0007).
 *
 * Toda chamada sai pela saída protegida (`net/guarded-fetch.ts`): só HTTPS público, sem rede privada, sem seguir
 * redirecionamento para fora, e pelo `egress-server` quando configurado. A chave (`apikey`) chega a cada chamada,
 * lida do Vault pelo chamador, e nunca é guardada, registrada nem repassada em erro: uma falha vira um código curto.
 *
 * Rotas usadas (contrato Swagger do WhatsMiau, `docs/swagger.json`, conferido em 2026-12-16):
 * - `POST /v1/instance` `{id, instanceName, readMessages:false, syncFullHistory:true, webhook:{enabled, url, base64:false, events}}`;
 * - `POST /v1/instance/{id}/connect` (`{number?}`) → `{connected, base64?, pairingCode?}`;
 * - `GET /v1/instance/{id}/status` → `{state}` (`open`, `connecting`, `qr-code`, `closed`);
 * - `PUT /v1/instance/update/{id}` `{webhook:{...}}`; `POST /v1/instance/{id}/logout`; `DELETE /v1/instance/{id}`;
 * - `POST /v1/instance/{id}/message/text` `{number, text}` → `{key:{id}, messageTimestamp}`;
 * - `POST /v1/instance/{id}/chat/syncMessages` `{number, id, fromMe, count}` → `[WookMessageData]`;
 * - `POST /v1/instance/{id}/chat/presence` `{number, presence:"composing", delay}` ("digitando", melhor esforço; #291);
 * - `GET /v1/instance/{id}/group/participants?groupJid=` → `{participants:[{id}]}` (cálculo de `owner_only`; #291).
 *
 * As duas últimas seguem o formato da Evolution API v2, com que o WhatsMiau é compatível, e ainda precisam ser
 * conferidas com a conta real: se não existirem, o "digitando" não aparece (o envio sai igual) e nenhum grupo vira
 * `owner_only` (falha segura).
 *
 * Suposições a confirmar com a conta real do dono (documentadas na PR):
 * - o WhatsMiau não tem rota de "buscar mensagem por id". `getMessage` usa o `syncMessages` ancorado na própria
 *   mensagem e só confirma se ela voltar na lista. Se o gateway não devolver a âncora, a confirmação falha e a
 *   mensagem fica como não confiável (falha segura);
 * - o WhatsMiau tem uma chave só (`apikey`); não há token por instância, então `instance_secret_id` fica nulo;
 * - o QR não chega por webhook: vem na resposta de `connect`, chamada de novo para renovar.
 *
 * Os formatos de evento seguem os do WhatsMiau (compatíveis com a Evolution API v2): `{event, instance, data}` com
 * `messages.upsert`, `messages.set` (com `isLatest`) e `connection.update`. O campo `apikey` que o WhatsMiau pode pôr
 * no corpo do evento é ignorado e nunca guardado.
 */
import { type GuardedFetch, GuardedFetchError, parsePublicUrl } from "../../net/guarded-fetch.ts";
import {
  bareJid,
  type WhatsAppConnection,
  type WhatsAppEvent,
  type WhatsAppGateway,
  WhatsAppGatewayError,
  type WhatsAppInboundMessage,
  type WhatsAppMessageKind,
} from "./types.ts";

const TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** Eventos assinados no webhook. Sem recibos, presença, chamadas nem contatos. */
export const WHATSMIAU_EVENTS = ["MESSAGES_UPSERT", "MESSAGES_SET", "CONNECTION_UPDATE"] as const;

/** Valida `WHATSMIAU_URL`: `https://host[:porta]` público, sem caminho além de `/`. Vazia: sem WhatsApp. */
export function whatsmiauUrlFromEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") return undefined;
  const parsed = parsePublicUrl(trimmed);
  if (!parsed.ok || (parsed.url.pathname !== "/" && parsed.url.pathname !== "") || parsed.url.search !== "")
    throw new Error("WHATSMIAU_URL inválida");
  return parsed.url.origin;
}

export interface WhatsMiauOptions {
  /** Origem HTTPS da API do WhatsMiau (`WHATSMIAU_URL`). */
  readonly baseUrl: string;
  readonly fetch: GuardedFetch;
  readonly timeoutMs?: number;
}

const rec = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const str = (value: unknown): string => (typeof value === "string" ? value : "");

async function readLimited(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new WhatsAppGatewayError("invalid_response");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createWhatsMiauGateway(options: WhatsMiauOptions): WhatsAppGateway {
  const base = options.baseUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;

  async function call(apiKey: string, method: string, path: string, body?: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await options.fetch(`${base}${path}`, {
        method,
        headers: {
          apikey: apiKey,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new WhatsAppGatewayError(
        error instanceof GuardedFetchError && error.code === "blocked" ? "blocked_target" : "unreachable",
      );
    }
    let text: string;
    try {
      text = await readLimited(response);
    } catch (error) {
      if (error instanceof WhatsAppGatewayError) throw error;
      throw new WhatsAppGatewayError("unreachable");
    }
    if (!response.ok) {
      // O texto do provedor nunca sai daqui.
      if (response.status === 401 || response.status === 403) throw new WhatsAppGatewayError("unauthorized");
      if (response.status === 404) throw new WhatsAppGatewayError("not_found");
      if (response.status === 409) throw new WhatsAppGatewayError("conflict");
      if (response.status >= 500) throw new WhatsAppGatewayError("unreachable");
      throw new WhatsAppGatewayError("rejected");
    }
    if (text === "") return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new WhatsAppGatewayError("invalid_response");
    }
  }

  const id = (instanceId: string) => encodeURIComponent(instanceId);
  const webhook = (url: string) => ({ enabled: true, url, base64: false, events: [...WHATSMIAU_EVENTS] });

  return {
    name: "whatsmiau",
    async createInstance(apiKey, { instanceId, webhookUrl }) {
      const data = rec(
        await call(apiKey, "POST", "/v1/instance", {
          id: instanceId,
          instanceName: instanceId,
          // Os bots nunca marcam mensagens como lidas (spec M4-03 §Fora de escopo).
          readMessages: false,
          syncFullHistory: true,
          webhook: webhook(webhookUrl),
        }),
      );
      const created = str(data.id) || instanceId;
      if (created.length > 128) throw new WhatsAppGatewayError("invalid_response");
      return { instanceId: created };
    },
    async connect(apiKey, instanceId, input) {
      const data = rec(
        await call(
          apiKey,
          "POST",
          `/v1/instance/${id(instanceId)}/connect`,
          input?.phone ? { number: input.phone } : {},
        ),
      );
      const qr = str(data.base64);
      const pairingCode = str(data.pairingCode);
      return {
        connected: data.connected === true,
        ...(qr && qr.length <= 64 * 1024 ? { qr } : {}),
        ...(pairingCode && pairingCode.length <= 32 ? { pairingCode } : {}),
      };
    },
    async status(apiKey, instanceId) {
      const data = rec(await call(apiKey, "GET", `/v1/instance/${id(instanceId)}/status`));
      return connectionOf(str(data.state) || str(rec(data.instance).state));
    },
    async setWebhook(apiKey, instanceId, webhookUrl) {
      await call(apiKey, "PUT", `/v1/instance/update/${id(instanceId)}`, { webhook: webhook(webhookUrl) });
    },
    async logout(apiKey, instanceId) {
      await call(apiKey, "POST", `/v1/instance/${id(instanceId)}/logout`);
    },
    async deleteInstance(apiKey, instanceId) {
      await call(apiKey, "DELETE", `/v1/instance/${id(instanceId)}`);
    },
    async sendText(apiKey, instanceId, { to, text }) {
      const data = rec(await call(apiKey, "POST", `/v1/instance/${id(instanceId)}/message/text`, { number: to, text }));
      const sentId = str(rec(data.key).id);
      if (!sentId) throw new WhatsAppGatewayError("invalid_response");
      return { id: sentId, at: dateOf(data.messageTimestamp) };
    },
    async getMessage(apiKey, instanceId, { chatJid, id: messageId, fromMe }) {
      const data = await call(apiKey, "POST", `/v1/instance/${id(instanceId)}/chat/syncMessages`, {
        number: chatJid,
        id: messageId,
        fromMe,
        count: 1,
      });
      for (const item of Array.isArray(data) ? data : []) {
        const message = messageOf(rec(item));
        if (message && message.id === messageId && bareJid(message.chatJid) === bareJid(chatJid)) return message;
      }
      return null;
    },
    async sendTyping(apiKey, instanceId, { to, ms }) {
      await call(apiKey, "POST", `/v1/instance/${id(instanceId)}/chat/presence`, {
        number: to,
        presence: "composing",
        delay: Math.max(0, Math.min(10_000, Math.round(ms))),
      });
    },
    async groupParticipants(apiKey, instanceId, groupJid) {
      const data = rec(
        await call(
          apiKey,
          "GET",
          `/v1/instance/${id(instanceId)}/group/participants?groupJid=${encodeURIComponent(groupJid)}`,
        ),
      );
      const list = Array.isArray(data.participants) ? data.participants : null;
      if (!list || list.length > 1024) return null;
      const out: string[] = [];
      for (const item of list) {
        const jid = bareJid(str(rec(item).id) || str(rec(item).jid));
        if (!jid || jid.length > 128) return null;
        out.push(jid);
      }
      return out;
    },
    parseEvent: parseWhatsMiauEvent,
  };
}

function connectionOf(state: string): WhatsAppConnection {
  if (state === "open") return "connected";
  if (state === "connecting") return "connecting";
  if (state === "qr-code") return "pending_qr";
  return "logged_out";
}

/** Segundos (ou milissegundos) desde a época; inválido vira "agora". */
function dateOf(value: unknown): Date {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) return new Date();
  return new Date(n < 1e12 ? n * 1000 : n);
}

const MEDIA: ReadonlyArray<readonly [string, WhatsAppMessageKind]> = [
  ["imageMessage", "image"],
  ["videoMessage", "video"],
  ["ptvMessage", "video"],
  ["audioMessage", "audio"],
  ["documentMessage", "document"],
  ["stickerMessage", "sticker"],
];

/** Tipo e texto de uma mensagem (porte reduzido de `contentOf` do DougBot). */
function contentOf(raw: Record<string, unknown>): { kind: WhatsAppMessageKind; text: string } {
  if (typeof raw.conversation === "string" && raw.conversation) return { kind: "text", text: raw.conversation };
  if (raw.extendedTextMessage !== undefined) return { kind: "text", text: str(rec(raw.extendedTextMessage).text) };
  for (const [field, kind] of MEDIA) if (raw[field] !== undefined) return { kind, text: str(rec(raw[field]).caption) };
  return { kind: "other", text: "" };
}

/** Uma `WookMessageData` do WhatsMiau. `null`: não é mensagem que se guarde. */
function messageOf(data: Record<string, unknown>): WhatsAppInboundMessage | null {
  const key = rec(data.key);
  const messageId = str(key.id);
  const chat = bareJid(str(key.remoteJid));
  if (!messageId || !chat || chat.endsWith("@broadcast") || chat.endsWith("@newsletter")) return null;
  const raw = rec(data.message);
  if (raw.protocolMessage !== undefined || raw.reactionMessage !== undefined) return null;
  const { kind, text } = contentOf(raw);
  const fromMe = key.fromMe === true;
  const participant = bareJid(str(key.participant));
  return {
    id: messageId,
    chatJid: chat,
    fromMe,
    senderJid: participant || (fromMe ? null : chat),
    senderName: fromMe ? "" : str(data.pushName),
    kind,
    text,
    sentAt: dateOf(data.messageTimestamp),
  };
}

/** Um evento do webhook do WhatsMiau: `{event, instance, data, isLatest?}`. */
export function parseWhatsMiauEvent(payload: unknown): WhatsAppEvent | null {
  const root = rec(payload);
  const data = root.data;
  const instanceId = str(root.instance) || str(rec(data).instanceId) || str(rec(data).instance);
  if (!instanceId) return null;
  switch (str(root.event)) {
    case "messages.upsert": {
      const message = messageOf(rec(data));
      return message ? { kind: "message", instanceId, message } : null;
    }
    case "messages.set": {
      const list = Array.isArray(data) ? data : [];
      const messages = list.map((item) => messageOf(rec(item))).filter((m): m is WhatsAppInboundMessage => m !== null);
      return { kind: "history", instanceId, messages, done: root.isLatest === true };
    }
    case "connection.update": {
      const body = rec(data);
      const state = str(body.state);
      if (state === "open") {
        const owner = bareJid(str(body.wuid));
        return { kind: "connection", instanceId, state: "connected", ...(owner ? { ownerJid: owner } : {}) };
      }
      if (state === "connecting") return { kind: "connection", instanceId, state: "connecting" };
      if (state === "close")
        // 401: o celular removeu este aparelho; só um QR novo traz de volta. Outra queda reconecta sozinha.
        return { kind: "connection", instanceId, state: body.statusReason === 401 ? "logged_out" : "connecting" };
      return null;
    }
    default:
      return null;
  }
}
