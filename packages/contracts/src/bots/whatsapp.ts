/**
 * WhatsApp: níveis por bot, conversa e projeto, padrões para conversas novas e ligações do dono
 * (spec M4-03; docs/contracts/bots-rpc.md §M4 · WhatsApp).
 *
 * - O nível de um bot numa conversa de terceiros é `blocked` (padrão), `draft` (lê e rascunha; enviar pede decisão) ou
 *   `auto` (responde sozinho). No máximo um bot é `auto` em cada conversa (409 no segundo).
 * - O padrão para conversas novas é `blocked` ou `draft`: `auto` nunca é padrão.
 * - Sem linha gravada, o nível é `blocked` com `version: 0`; o primeiro `PUT` usa `version: 0` e cada `PUT` aceito
 *   soma 1 (409 se divergir).
 * - Ligações do dono só valem para a conversa comigo mesmo (`self`) ou grupo `ownerOnly`.
 */
import * as Schema from "effect/Schema";

const id = Schema.String.check(Schema.isUUID());
const version = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2147483647 }));
const strict = { onExcessProperty: "error" } as const;

export const WhatsAppLevel = Schema.Literals(["blocked", "draft", "auto"]);
export type WhatsAppLevel = typeof WhatsAppLevel.Type;

/** Nível aceito como padrão para conversas novas (`auto` nunca é padrão). */
export const WhatsAppDefaultLevel = Schema.Literals(["blocked", "draft"]);
export type WhatsAppDefaultLevel = typeof WhatsAppDefaultLevel.Type;

export const WhatsAppChatKind = Schema.Literals(["self", "direct", "group"]);
export type WhatsAppChatKind = typeof WhatsAppChatKind.Type;

/** Item de `GET /whatsapp/chats/:id/scopes`: um por vínculo ativo de bot e projeto. */
export const WhatsAppChatScope = Schema.Struct({ botId: id, projectId: id, level: WhatsAppLevel, version });
export type WhatsAppChatScope = typeof WhatsAppChatScope.Type;
export const WhatsAppChatScopeList = Schema.Array(WhatsAppChatScope);

/** Corpo de `PUT /whatsapp/chats/:id/scopes/:botId`. */
export const WhatsAppScopePut = Schema.Struct({ projectId: id, level: WhatsAppLevel, version });
export type WhatsAppScopePut = typeof WhatsAppScopePut.Type;

/** Item de `GET /bots/:id/whatsapp-defaults`: um por projeto ativo do bot. */
export const WhatsAppDefault = Schema.Struct({ projectId: id, level: WhatsAppDefaultLevel, version });
export type WhatsAppDefault = typeof WhatsAppDefault.Type;
export const WhatsAppDefaultList = Schema.Array(WhatsAppDefault);

/** Corpo de `PUT /bots/:id/whatsapp-defaults/:projectId`. */
export const WhatsAppDefaultPut = Schema.Struct({ level: WhatsAppDefaultLevel, version });
export type WhatsAppDefaultPut = typeof WhatsAppDefaultPut.Type;

/** Item de `GET /whatsapp/links`. */
export const WhatsAppLink = Schema.Struct({
  chatId: id,
  botId: id,
  projectId: id,
  chatKind: Schema.Literals(["self", "group"]),
  createdAt: Schema.String,
});
export type WhatsAppLink = typeof WhatsAppLink.Type;
export const WhatsAppLinkList = Schema.Array(WhatsAppLink);

/** Corpo de `PUT /whatsapp/links/:chatId/:botId`. */
export const WhatsAppLinkPut = Schema.Struct({ projectId: id });
export type WhatsAppLinkPut = typeof WhatsAppLinkPut.Type;

export const decodeWhatsAppChatScopeList = Schema.decodeUnknownSync(WhatsAppChatScopeList);
export const decodeWhatsAppScopePut = Schema.decodeUnknownSync(WhatsAppScopePut, strict);
export const decodeWhatsAppDefaultList = Schema.decodeUnknownSync(WhatsAppDefaultList);
export const decodeWhatsAppDefaultPut = Schema.decodeUnknownSync(WhatsAppDefaultPut, strict);
export const decodeWhatsAppLinkList = Schema.decodeUnknownSync(WhatsAppLinkList);
export const decodeWhatsAppLinkPut = Schema.decodeUnknownSync(WhatsAppLinkPut, strict);

// ---------------------------------------------------------------------------------------------------------------
// Conta, conversas, mensagens e eventos ([4.3.2], issue #290).
// ---------------------------------------------------------------------------------------------------------------

export const WhatsAppAccountState = Schema.Literals(["pending_qr", "connecting", "connected", "logged_out", "error"]);
export type WhatsAppAccountState = typeof WhatsAppAccountState.Type;

/**
 * `GET /whatsapp/account` (e resposta de `POST /whatsapp/account`). Nunca traz chave, token da instância, token do
 * webhook, QR nem código de pareamento: esses dois só existem no evento `whatsapp.changed`.
 */
export const WhatsAppAccount = Schema.Struct({
  id,
  state: WhatsAppAccountState,
  ownerJid: Schema.optionalKey(Schema.String),
  historyImportedAt: Schema.optionalKey(Schema.String),
  version,
});
export type WhatsAppAccount = typeof WhatsAppAccount.Type;

/** Corpo de `POST /whatsapp/account`: o segredo do Vault (finalidade `connector`) com a chave do WhatsMiau. */
export const WhatsAppAccountCreate = Schema.Struct({ apiSecretId: id });
export type WhatsAppAccountCreate = typeof WhatsAppAccountCreate.Type;

/** Corpo de `POST /whatsapp/account/pairing-code`: número com DDI, só dígitos (8 a 15). */
export const WhatsAppPairingCodeRequest = Schema.Struct({
  phone: Schema.String.check(Schema.isPattern(/^\d{8,15}$/)),
});
export type WhatsAppPairingCodeRequest = typeof WhatsAppPairingCodeRequest.Type;

/** Item de `GET /whatsapp/chats`. O nome é conteúdo externo (não confiável). */
export const WhatsAppChat = Schema.Struct({
  id,
  kind: WhatsAppChatKind,
  name: Schema.String,
  ownerOnly: Schema.Boolean,
  lastMessageAt: Schema.NullOr(Schema.String),
});
export type WhatsAppChat = typeof WhatsAppChat.Type;
export const WhatsAppChatPage = Schema.Struct({
  items: Schema.Array(WhatsAppChat),
  nextCursor: Schema.NullOr(Schema.String),
});
export type WhatsAppChatPage = typeof WhatsAppChatPage.Type;

export const WhatsAppMessageKind = Schema.Literals(["text", "image", "audio", "video", "document", "sticker", "other"]);
export type WhatsAppMessageKind = typeof WhatsAppMessageKind.Type;

/** Item de `GET /whatsapp/chats/:id/messages`: sempre `untrusted: true` e `source: "whatsapp"`. */
export const WhatsAppMessage = Schema.Struct({
  id,
  fromMe: Schema.Boolean,
  senderName: Schema.optionalKey(Schema.String),
  kind: WhatsAppMessageKind,
  text: Schema.String,
  sentAt: Schema.String,
  untrusted: Schema.Literal(true),
  source: Schema.Literal("whatsapp"),
});
export type WhatsAppMessage = typeof WhatsAppMessage.Type;
export const WhatsAppMessagePage = Schema.Struct({
  items: Schema.Array(WhatsAppMessage),
  nextCursor: Schema.NullOr(Schema.String),
});
export type WhatsAppMessagePage = typeof WhatsAppMessagePage.Type;

/** `data` do evento `whatsapp.changed`. `qr` (PNG em base64) e `pairingCode` só existem no evento entregue ao vivo. */
export const WhatsAppChanged = Schema.Struct({
  state: WhatsAppAccountState,
  qr: Schema.optionalKey(Schema.String),
  pairingCode: Schema.optionalKey(Schema.String),
});
export type WhatsAppChanged = typeof WhatsAppChanged.Type;

/** `data` do evento `whatsapp-chat.changed`. */
export const WhatsAppChatChanged = Schema.Struct({ chatId: id, lastMessageAt: Schema.String });
export type WhatsAppChatChanged = typeof WhatsAppChatChanged.Type;

export const decodeWhatsAppAccount = Schema.decodeUnknownSync(WhatsAppAccount);
export const decodeWhatsAppAccountCreate = Schema.decodeUnknownSync(WhatsAppAccountCreate, strict);
export const decodeWhatsAppPairingCodeRequest = Schema.decodeUnknownSync(WhatsAppPairingCodeRequest, strict);
export const decodeWhatsAppChatPage = Schema.decodeUnknownSync(WhatsAppChatPage);
export const decodeWhatsAppMessagePage = Schema.decodeUnknownSync(WhatsAppMessagePage);
export const decodeWhatsAppChanged = Schema.decodeUnknownSync(WhatsAppChanged);
