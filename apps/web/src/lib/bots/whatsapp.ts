/**
 * WhatsApp no cliente (spec M4-03 [4.3.4], docs/contracts/bots-rpc.md §M4 · WhatsApp): as rotas que o tile usa e as
 * regras puras da tela (estado da conta, QR aceito, número do código de pareamento, eventos ao vivo e falhas).
 *
 * - Nomes de contatos e grupos e o texto das mensagens são conteúdo externo: a tela mostra só como texto.
 * - O QR e o código de pareamento chegam só no evento `whatsapp.changed`, ao vivo. Ficam em memória por até 60 s e
 *   nunca vão para log, armazenamento ou URL.
 * - A chave do WhatsMiau vai direto ao Vault (finalidade `connector`, sem concessão) e nunca volta.
 */
import {
  decodeWhatsAppAccount,
  decodeWhatsAppAccountCreate,
  decodeWhatsAppChatPage,
  decodeWhatsAppChatScopeList,
  decodeWhatsAppDefaultList,
  decodeWhatsAppDefaultPut,
  decodeWhatsAppLinkList,
  decodeWhatsAppLinkPut,
  decodeWhatsAppMessagePage,
  decodeWhatsAppPairingCodeRequest,
  decodeWhatsAppScopePut,
  type WhatsAppAccount,
  type WhatsAppAccountState,
  type WhatsAppChat,
  type WhatsAppChatPage,
  type WhatsAppChatScope,
  type WhatsAppDefault,
  type WhatsAppDefaultLevel,
  type WhatsAppLevel,
  type WhatsAppLink,
  type WhatsAppMessage,
  type WhatsAppMessageKind,
  type WhatsAppMessagePage,
} from "@disruptive/contracts";
import type { BotsCommandError } from "@disruptive/desktop";

import type { BotsApiRequest } from "./native.ts";
import { vpsSearchTerm } from "./search.ts";

export type {
  WhatsAppAccount,
  WhatsAppAccountState,
  WhatsAppChat,
  WhatsAppChatPage,
  WhatsAppChatScope,
  WhatsAppDefault,
  WhatsAppDefaultLevel,
  WhatsAppLevel,
  WhatsAppLink,
  WhatsAppMessage,
  WhatsAppMessageKind,
  WhatsAppMessagePage,
};

type Call = <T>(request: BotsApiRequest, decode: (raw: unknown) => T) => Promise<T>;

/** O QR e o código de pareamento valem 60 s (a sobreposição do servidor também). */
export const PAIRING_TTL_MS = 60_000;
/** Página de conversas e de mensagens (o servidor aceita até 50). */
export const WHATSAPP_PAGE = 50;
/** Os níveis por bot e conversa, na ordem do seletor. */
export const WHATSAPP_LEVELS: readonly WhatsAppLevel[] = ["blocked", "draft", "auto"];
/** Os níveis aceitos como padrão para conversas novas (`auto` nunca é padrão). */
export const WHATSAPP_DEFAULT_LEVELS: readonly WhatsAppDefaultLevel[] = ["blocked", "draft"];

const decodeSecretId = (raw: unknown): string => {
  const id = (raw as { id?: unknown } | null)?.id;
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error("protocol");
  return id;
};

const decodeNothing = () => undefined;

/** Cursor opaco do servidor: base64url (o proxy recusa `%`). */
function cursorParam(after: string | undefined): string | undefined {
  if (after === undefined) return undefined;
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(after)) throw new Error("cursor");
  return after;
}

/** O caminho de `GET /whatsapp/chats`, com a busca no alfabeto que o proxy aceita (`+` no lugar do espaço). */
export function chatsPath(query: string, after?: string): string {
  const params: string[] = [];
  const term = vpsSearchTerm(query);
  if (term !== "") params.push(`query=${term}`);
  const cursor = cursorParam(after);
  if (cursor !== undefined) params.push(`after=${cursor}`);
  params.push(`limit=${WHATSAPP_PAGE}`);
  return `/whatsapp/chats?${params.join("&")}`;
}

export function whatsappApi(call: Call, key: () => string) {
  const id = (value: string) => encodeURIComponent(value);
  return {
    /** A conta do workspace, ou `undefined` quando ainda não há conta (404). */
    account: async (): Promise<WhatsAppAccount | undefined> => {
      try {
        return await call({ method: "GET", path: "/whatsapp/account" }, decodeWhatsAppAccount);
      } catch (cause) {
        if ((cause as Partial<BotsCommandError> | null)?.code === "not_found") return undefined;
        throw cause;
      }
    },
    /**
     * Guarda a chave do WhatsMiau no Vault (finalidade `connector`, sem concessão a bot nenhum) e cria a conta. O QR
     * chega depois, pelo evento. Se a conta não nasce, o segredo recém-criado é apagado (melhor esforço).
     */
    connect: async (apiKey: string, name: string): Promise<WhatsAppAccount> => {
      const secretId = await call(
        {
          method: "POST",
          path: "/secrets",
          body: {
            name: name.trim().slice(0, 120),
            type: "api_key",
            purpose: "connector",
            access: { botIds: [], projectIds: [], allBots: false, ade: false },
            value: apiKey,
          },
          idempotencyKey: key(),
        },
        decodeSecretId,
      );
      try {
        return await call(
          {
            method: "POST",
            path: "/whatsapp/account",
            body: decodeWhatsAppAccountCreate({ apiSecretId: secretId }),
            idempotencyKey: key(),
          },
          decodeWhatsAppAccount,
        );
      } catch (cause) {
        await call({ method: "DELETE", path: `/secrets/${id(secretId)}`, idempotencyKey: key() }, decodeNothing).catch(
          () => undefined,
        );
        throw cause;
      }
    },
    /** Pede o código de pareamento para o número (só dígitos, com DDI); o código chega pelo evento. */
    pairingCode: (phone: string) =>
      call(
        {
          method: "POST",
          path: "/whatsapp/account/pairing-code",
          body: decodeWhatsAppPairingCodeRequest({ phone }),
          idempotencyKey: key(),
        },
        decodeNothing,
      ),
    /** Desconecta no celular, apaga a instância e revoga o token do webhook. */
    remove: () => call({ method: "DELETE", path: "/whatsapp/account", idempotencyKey: key() }, decodeNothing),
    rotateWebhook: () =>
      call(
        { method: "POST", path: "/whatsapp/account/rotate-webhook", body: {}, idempotencyKey: key() },
        decodeNothing,
      ),
    chats: (query: string, after?: string) =>
      call({ method: "GET", path: chatsPath(query, after) }, decodeWhatsAppChatPage),
    messages: (chatId: string, after?: string) => {
      const cursor = cursorParam(after);
      const suffix = cursor === undefined ? "" : `&after=${cursor}`;
      return call(
        { method: "GET", path: `/whatsapp/chats/${id(chatId)}/messages?limit=${WHATSAPP_PAGE}${suffix}` },
        decodeWhatsAppMessagePage,
      );
    },
    scopes: (chatId: string) =>
      call({ method: "GET", path: `/whatsapp/chats/${id(chatId)}/scopes` }, decodeWhatsAppChatScopeList),
    putScope: (chatId: string, scope: WhatsAppChatScope, level: WhatsAppLevel) =>
      call(
        {
          method: "PUT",
          path: `/whatsapp/chats/${id(chatId)}/scopes/${id(scope.botId)}`,
          body: decodeWhatsAppScopePut({ projectId: scope.projectId, level, version: scope.version }),
          idempotencyKey: key(),
        },
        (raw) => decodeWhatsAppChatScopeList([raw])[0] as WhatsAppChatScope,
      ),
    defaults: (botId: string) =>
      call({ method: "GET", path: `/bots/${id(botId)}/whatsapp-defaults` }, decodeWhatsAppDefaultList),
    putDefault: (botId: string, current: WhatsAppDefault, level: WhatsAppDefaultLevel) =>
      call(
        {
          method: "PUT",
          path: `/bots/${id(botId)}/whatsapp-defaults/${id(current.projectId)}`,
          body: decodeWhatsAppDefaultPut({ level, version: current.version }),
          idempotencyKey: key(),
        },
        (raw) => decodeWhatsAppDefaultList([raw])[0] as WhatsAppDefault,
      ),
    links: () => call({ method: "GET", path: "/whatsapp/links" }, decodeWhatsAppLinkList),
    putLink: (chatId: string, botId: string, projectId: string) =>
      call(
        {
          method: "PUT",
          path: `/whatsapp/links/${id(chatId)}/${id(botId)}`,
          body: decodeWhatsAppLinkPut({ projectId }),
          idempotencyKey: key(),
        },
        (raw) => decodeWhatsAppLinkList([raw])[0] as WhatsAppLink,
      ),
    removeLink: (chatId: string, botId: string) =>
      call(
        { method: "DELETE", path: `/whatsapp/links/${id(chatId)}/${id(botId)}`, idempotencyKey: key() },
        decodeNothing,
      ),
  };
}

export type WhatsAppApi = ReturnType<typeof whatsappApi>;

// ---------------------------------------------------------------------------------------------------------------
// Regras puras da tela

/** O que o tile mostra no topo: sem conta, os estados da conta, ou sem VPS. */
export type AccountView = "none" | WhatsAppAccountState;

export function accountView(account: WhatsAppAccount | undefined): AccountView {
  return account === undefined ? "none" : account.state;
}

/** Conta que ainda precisa do celular: esperando o QR ou o código. */
export function needsPairing(state: AccountView): boolean {
  return state === "pending_qr";
}

/** Conta que acabou: o celular saiu ou o gateway deu erro. Só removendo e ligando de novo. */
export function needsRestart(state: AccountView): boolean {
  return state === "logged_out" || state === "error";
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const QR_MAX = 64 * 1024;

/**
 * A imagem do QR como `data:` PNG, ou `undefined` quando o valor não é um PNG em base64 (o gateway manda com ou sem
 * o prefixo `data:image/png;base64,`). Nunca uma URL remota.
 */
export function qrImageSource(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  const body = value.startsWith("data:image/png;base64,") ? value.slice("data:image/png;base64,".length) : value;
  if (body === "" || body.length > QR_MAX || body.length % 4 !== 0 || !BASE64.test(body)) return undefined;
  return `data:image/png;base64,${body}`;
}

/** O código de pareamento como o WhatsApp mostra: letras e dígitos, em grupos de 4 (`ABCD-1234`). */
export function formatPairingCode(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const value = raw.replace(/[\s-]/g, "").toUpperCase();
  if (!/^[A-Z0-9]{4,16}$/.test(value)) return undefined;
  return value.match(/.{1,4}/g)?.join("-");
}

/** O número para o código de pareamento: só dígitos (o `+`, espaços, traços e parênteses saem), de 8 a 15. */
export function normalizePhone(raw: string): string | undefined {
  const digits = raw.replace(/[\s()+.-]/g, "");
  return /^\d{8,15}$/.test(digits) ? digits : undefined;
}

/** O número do dono a partir do JID (`5511999990000@s.whatsapp.net` → `+55 11 99999-0000` quando é do Brasil). */
export function ownerNumber(jid: string | undefined): string | undefined {
  if (jid === undefined) return undefined;
  const digits = jid.split("@")[0]?.split(":")[0] ?? "";
  if (!/^\d{8,15}$/.test(digits)) return undefined;
  const br = /^55(\d{2})(\d{4,5})(\d{4})$/.exec(digits);
  if (br) return `+55 ${br[1]} ${br[2]}-${br[3]}`;
  return `+${digits}`;
}

/** Conversa do dono: a conversa comigo mesmo ou um grupo onde o único humano é ele. Só nelas há ligações. */
export function isOwnerChat(chat: Pick<WhatsAppChat, "kind" | "ownerOnly">): boolean {
  return chat.kind === "self" || (chat.kind === "group" && chat.ownerOnly);
}

/** Mensagem que não é texto aparece como "[imagem]", "[áudio]" etc. (sem download). */
export function isMedia(kind: WhatsAppMessageKind): boolean {
  return kind !== "text";
}

export type WhatsAppFailure =
  | { readonly kind: "conflict" }
  | { readonly kind: "notFound" }
  | { readonly kind: "invalid" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "offline" }
  | { readonly kind: "failed" };

export function whatsappFailure(cause: unknown): WhatsAppFailure {
  const error = (typeof cause === "object" && cause !== null ? cause : {}) as Partial<BotsCommandError>;
  switch (error.code) {
    case "conflict":
      return { kind: "conflict" };
    case "not_found":
      return { kind: "notFound" };
    case "invalid_input":
      return { kind: "invalid" };
    case "unavailable":
      return { kind: "unavailable" };
    case "network":
    case "not_paired":
      return { kind: "offline" };
    default:
      return { kind: "failed" };
  }
}

/** Eventos ao vivo que o tile escuta. O QR e o código só existem aqui. */
export type WhatsAppEvent =
  | {
      readonly type: "whatsapp.changed";
      readonly state: WhatsAppAccountState;
      readonly qr?: string;
      readonly pairingCode?: string;
    }
  | { readonly type: "whatsapp-chat.changed"; readonly chatId: string; readonly lastMessageAt: string }
  | { readonly type: "resync" };

const STATES: readonly string[] = ["pending_qr", "connecting", "connected", "logged_out", "error"];

/** Lê um quadro do servidor e devolve só o que interessa ao WhatsApp (o resto vira `undefined`). */
export function whatsappEvent(frame: unknown): WhatsAppEvent | undefined {
  if (typeof frame !== "object" || frame === null) return undefined;
  const { type, data } = frame as { type?: unknown; data?: unknown };
  if (type === "resync.required" || type === "resync") return { type: "resync" };
  if (typeof data !== "object" || data === null) return undefined;
  const value = data as Record<string, unknown>;
  if (type === "whatsapp.changed" && typeof value.state === "string" && STATES.includes(value.state)) {
    return {
      type,
      state: value.state as WhatsAppAccountState,
      ...(typeof value.qr === "string" ? { qr: value.qr } : {}),
      ...(typeof value.pairingCode === "string" ? { pairingCode: value.pairingCode } : {}),
    };
  }
  if (type === "whatsapp-chat.changed" && typeof value.chatId === "string" && typeof value.lastMessageAt === "string")
    return { type, chatId: value.chatId, lastMessageAt: value.lastMessageAt };
  return undefined;
}

/** Junta páginas sem repetir item (a lista pode mudar entre uma página e outra). */
export function mergeById<T extends { readonly id: string }>(current: readonly T[], next: readonly T[]): T[] {
  const seen = new Set(current.map((item) => item.id));
  return [...current, ...next.filter((item) => !seen.has(item.id))];
}
