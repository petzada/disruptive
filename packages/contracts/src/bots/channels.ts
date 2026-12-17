/**
 * Canais com vários bots (spec M4-07; docs/contracts/bots-rpc.md §M4 · Canais e roteador; issue #301).
 *
 * Um canal vive num projeto de bots: o dono e alguns bots ativos no projeto, sem líder. As mensagens usam a rota de
 * conversas (`GET/POST /conversations/:id/messages`) com o `conversationId` do canal. Uma mensagem com `@nome` chama só
 * os bots mencionados; sem menção, o roteador decide (nesta versão, só regras). O roteador nunca concede permissão.
 */
import * as Schema from "effect/Schema";

export const CHANNEL_NAME_MAX_LENGTH = 60;
export const CHANNEL_TOPIC_MAX_LENGTH = 300;
/** Membros por canal na criação. */
export const CHANNEL_MEMBERS_MAX = 32;
/** Bots chamados por uma mensagem, por menção ou pelo roteador. */
export const CHANNEL_MAX_CALLED = 4;
/** Mensagens seguidas de bots, sem o dono, que pausam o canal. */
export const CHANNEL_BOT_STREAK_LIMIT = 6;

const Uuid = Schema.String.check(Schema.isUUID());
const noControl = (value: string) => !/\p{Cc}/u.test(value);

const ChannelName = Schema.String.check(
  Schema.makeFilter((value) => {
    const trimmed = value.trim();
    return noControl(value) && trimmed.length >= 1 && trimmed.length <= CHANNEL_NAME_MAX_LENGTH;
  }),
);

const ChannelTopic = Schema.String.check(
  Schema.makeFilter((value) => !value.includes("\0") && value.length <= CHANNEL_TOPIC_MAX_LENGTH),
);

export const BotChannelMember = Schema.Struct({
  botId: Uuid,
  readsAll: Schema.Boolean,
});
export type BotChannelMember = typeof BotChannelMember.Type;

export const BotChannel = Schema.Struct({
  id: Uuid,
  projectId: Uuid,
  conversationId: Uuid,
  name: Schema.String,
  topic: Schema.String,
  /** Só membros ativos: vínculo no canal e no projeto. */
  members: Schema.Array(BotChannelMember),
  pausedAt: Schema.optionalKey(Schema.String),
  archivedAt: Schema.optionalKey(Schema.String),
  version: Schema.Number,
  updatedAt: Schema.String,
});
export type BotChannel = typeof BotChannel.Type;

export const BotChannelList = Schema.Struct({
  items: Schema.Array(BotChannel),
  nextCursor: Schema.NullOr(Schema.String),
});
export type BotChannelList = typeof BotChannelList.Type;

export const BotChannelCreateRequest = Schema.Struct({
  name: ChannelName,
  topic: Schema.optionalKey(ChannelTopic),
  members: Schema.Array(
    Schema.Struct({
      botId: Uuid,
      readsAll: Schema.optionalKey(Schema.Boolean),
    }),
  ).check(Schema.isMaxLength(CHANNEL_MEMBERS_MAX)),
});
export type BotChannelCreateRequest = typeof BotChannelCreateRequest.Type;

export const BotChannelPatchRequest = Schema.Struct({
  version: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
  name: Schema.optionalKey(ChannelName),
  topic: Schema.optionalKey(ChannelTopic),
}).check(Schema.makeFilter((patch) => patch.name !== undefined || patch.topic !== undefined));
export type BotChannelPatchRequest = typeof BotChannelPatchRequest.Type;

export const BotChannelMemberPut = Schema.Struct({ readsAll: Schema.Boolean });
export type BotChannelMemberPut = typeof BotChannelMemberPut.Type;

/**
 * `mention`: menção explícita (pula o roteador). Sem menção, o roteador tenta `jev` (TypeSafe), depois `haiku`
 * (Claude Haiku 5.5) e por fim `rules` (regras sem modelo).
 */
export const ChannelRoutingStrategy = Schema.Literals(["mention", "jev", "haiku", "rules"]);
export type ChannelRoutingStrategy = typeof ChannelRoutingStrategy.Type;

export const ChannelRouting = Schema.Struct({
  strategy: ChannelRoutingStrategy,
  botIds: Schema.Array(Uuid),
});
export type ChannelRouting = typeof ChannelRouting.Type;

/** `POST /conversations/:id/messages` num canal: 202. `runIds` são os turnos abertos, um por bot chamado. */
export const ChannelMessageAccepted = Schema.Struct({
  messageId: Uuid,
  runIds: Schema.Array(Uuid),
  routing: ChannelRouting,
});
export type ChannelMessageAccepted = typeof ChannelMessageAccepted.Type;

/** `data` do evento `channel.changed`. */
export const ChannelChanged = Schema.Struct({
  channelId: Uuid,
  projectId: Uuid,
  pausedAt: Schema.optionalKey(Schema.String),
  archived: Schema.optionalKey(Schema.Boolean),
});
export type ChannelChanged = typeof ChannelChanged.Type;

/** `GET /channels/:id/routing/:messageId`: por que cada bot foi chamado. `errorCode`: o passo que falhou antes. */
export const ChannelRoutingDetail = Schema.Struct({
  strategy: ChannelRoutingStrategy,
  botIds: Schema.Array(Uuid),
  latencyMs: Schema.optionalKey(Schema.Number),
  errorCode: Schema.optionalKey(Schema.String),
});
export type ChannelRoutingDetail = typeof ChannelRoutingDetail.Type;

/** `GET /router/status`: estado das chaves do roteador no workspace. Nunca traz a chave nem parte dela. */
export const RouterStatus = Schema.Struct({
  jev: Schema.Literals(["off", "ok", "invalid", "no_credit"]),
  haiku: Schema.Literals(["off", "ok", "invalid"]),
});
export type RouterStatus = typeof RouterStatus.Type;

/** `data` do evento `router.decided`. */
export const RouterDecided = Schema.Struct({
  channelId: Uuid,
  messageId: Uuid,
  strategy: ChannelRoutingStrategy,
  botIds: Schema.Array(Uuid),
});
export type RouterDecided = typeof RouterDecided.Type;

export const decodeBotChannel = Schema.decodeUnknownSync(BotChannel);
export const decodeBotChannelList = Schema.decodeUnknownSync(BotChannelList);
/** Pedidos recusam chaves desconhecidas antes de qualquer efeito. */
const strict = { onExcessProperty: "error" } as const;
export const decodeBotChannelCreateRequest = Schema.decodeUnknownSync(BotChannelCreateRequest, strict);
export const decodeBotChannelPatchRequest = Schema.decodeUnknownSync(BotChannelPatchRequest, strict);
export const decodeBotChannelMemberPut = Schema.decodeUnknownSync(BotChannelMemberPut, strict);
export const decodeChannelMessageAccepted = Schema.decodeUnknownSync(ChannelMessageAccepted);
export const decodeChannelRoutingDetail = Schema.decodeUnknownSync(ChannelRoutingDetail);
export const decodeRouterStatus = Schema.decodeUnknownSync(RouterStatus);
export const decodeRouterDecided = Schema.decodeUnknownSync(RouterDecided);
