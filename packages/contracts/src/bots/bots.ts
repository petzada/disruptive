/**
 * Bots, DMs, mensagens e execuções do bots-server (contrato `docs/contracts/bots-rpc.md` § Bots, DM e execuções,
 * spec M2-05, issue #168).
 */

import * as Schema from "effect/Schema";

export const BOT_NAME_MAX_LENGTH = 40;
export const BOT_DESCRIPTION_MAX_LENGTH = 500;
export const BOT_INSTRUCTIONS_MAX_LENGTH = 100_000;
export const BOT_FACE_FIELD_MAX_LENGTH = 64;
export const BOT_MODEL_MAX_LENGTH = 200;
export const MESSAGE_TEXT_MAX_LENGTH = 100_000;

export const BotBrainKind = Schema.Literals(["claude", "acp", "api"]);
export type BotBrainKind = typeof BotBrainKind.Type;

export const BotStatus = Schema.Literals(["starting", "idle", "busy", "waiting", "stopped", "failed"]);
export type BotStatus = typeof BotStatus.Type;

export const MessageRole = Schema.Literals(["owner", "bot", "tool"]);
export type MessageRole = typeof MessageRole.Type;

export const RunState = Schema.Literals(["queued", "running", "waiting", "completed", "failed", "interrupted"]);
export type RunState = typeof RunState.Type;

export const BotFace = Schema.Struct({
  color: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(BOT_FACE_FIELD_MAX_LENGTH)),
  accessory: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(BOT_FACE_FIELD_MAX_LENGTH)),
});
export type BotFace = typeof BotFace.Type;

export const BotBrain = Schema.Struct({
  kind: BotBrainKind,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(BOT_MODEL_MAX_LENGTH)),
});
export type BotBrain = typeof BotBrain.Type;

/** Reserva opcional do bot. `authorized` só é `true` quando o dono autorizou explicitamente. */
export const BotFallback = Schema.Struct({
  kind: BotBrainKind,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(BOT_MODEL_MAX_LENGTH)),
  authorized: Schema.Boolean,
});
export type BotFallback = typeof BotFallback.Type;

export const BotFallbackInput = Schema.Struct({
  kind: BotBrainKind,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(BOT_MODEL_MAX_LENGTH)),
  authorized: Schema.optionalKey(Schema.Boolean),
});
export type BotFallbackInput = typeof BotFallbackInput.Type;

export const Bot = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  face: BotFace,
  description: Schema.String,
  instructions: Schema.String,
  brain: BotBrain,
  fallback: Schema.optionalKey(BotFallback),
  status: BotStatus,
});
export type Bot = typeof Bot.Type;

/** `POST /api/v1/bots`: resposta 201 inclui a DM aberta no projeto Pessoal. */
export const BotCreated = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  face: BotFace,
  description: Schema.String,
  instructions: Schema.String,
  brain: BotBrain,
  fallback: Schema.optionalKey(BotFallback),
  status: BotStatus,
  conversationId: Schema.String,
  projectId: Schema.String,
});
export type BotCreated = typeof BotCreated.Type;

export const BotList = Schema.Struct({
  items: Schema.Array(Bot),
  nextCursor: Schema.NullOr(Schema.String),
});
export type BotList = typeof BotList.Type;

export const BotCreateRequest = Schema.Struct({
  name: Schema.String,
  face: BotFace,
  description: Schema.optionalKey(Schema.String),
  instructions: Schema.optionalKey(Schema.String),
  brain: BotBrain,
  fallback: Schema.optionalKey(Schema.NullOr(BotFallbackInput)),
});
export type BotCreateRequest = typeof BotCreateRequest.Type;

export const BotPatchRequest = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  face: Schema.optionalKey(BotFace),
  description: Schema.optionalKey(Schema.String),
  instructions: Schema.optionalKey(Schema.String),
  brain: Schema.optionalKey(BotBrain),
  fallback: Schema.optionalKey(Schema.NullOr(BotFallbackInput)),
});
export type BotPatchRequest = typeof BotPatchRequest.Type;

export const DmOpenRequest = Schema.Struct({
  projectId: Schema.optionalKey(Schema.String),
});
export type DmOpenRequest = typeof DmOpenRequest.Type;

export const DmOpened = Schema.Struct({
  conversationId: Schema.String,
  projectId: Schema.String,
});
export type DmOpened = typeof DmOpened.Type;

export const ConversationMessage = Schema.Struct({
  id: Schema.String,
  conversationId: Schema.String,
  parentId: Schema.optionalKey(Schema.String),
  role: MessageRole,
  text: Schema.String,
  createdAt: Schema.String,
  runId: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
  untrusted: Schema.optionalKey(Schema.Boolean),
});
export type ConversationMessage = typeof ConversationMessage.Type;

export const ConversationMessageList = Schema.Struct({
  items: Schema.Array(ConversationMessage),
  nextCursor: Schema.NullOr(Schema.String),
});
export type ConversationMessageList = typeof ConversationMessageList.Type;

export const MessageCreateRequest = Schema.Struct({
  clientMessageId: Schema.String,
  text: Schema.String,
  parentId: Schema.optionalKey(Schema.String),
  replyToRunId: Schema.optionalKey(Schema.String),
});
export type MessageCreateRequest = typeof MessageCreateRequest.Type;

export const MessageAccepted = Schema.Struct({
  messageId: Schema.String,
  runId: Schema.String,
});
export type MessageAccepted = typeof MessageAccepted.Type;

export const RunView = Schema.Struct({
  id: Schema.String,
  conversationId: Schema.String,
  sessionId: Schema.String,
  state: RunState,
  lastSeq: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
});
export type RunView = typeof RunView.Type;

export const RunInterruptAccepted = Schema.Struct({
  runId: Schema.String,
});
export type RunInterruptAccepted = typeof RunInterruptAccepted.Type;

export const decodeBot = Schema.decodeUnknownSync(Bot);
export const decodeBotCreated = Schema.decodeUnknownSync(BotCreated);
export const decodeBotList = Schema.decodeUnknownSync(BotList);
export const decodeDmOpened = Schema.decodeUnknownSync(DmOpened);
export const decodeConversationMessageList = Schema.decodeUnknownSync(ConversationMessageList);
export const decodeMessageAccepted = Schema.decodeUnknownSync(MessageAccepted);
export const decodeRunView = Schema.decodeUnknownSync(RunView);
export const decodeRunInterruptAccepted = Schema.decodeUnknownSync(RunInterruptAccepted);
