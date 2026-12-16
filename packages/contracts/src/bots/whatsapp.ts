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
