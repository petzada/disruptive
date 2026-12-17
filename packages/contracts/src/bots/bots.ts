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
export const FEEDBACK_TEXT_MAX_LENGTH = 8_000;
export const APPROVAL_REASON_MAX_LENGTH = 1_000;

export const BotApprovalState = Schema.Literals(["pending", "approved", "denied", "expired", "cancelled"]);
export type BotApprovalState = typeof BotApprovalState.Type;

export const BotApprovalDecisionKind = Schema.Literals(["approve", "deny"]);
export type BotApprovalDecisionKind = typeof BotApprovalDecisionKind.Type;

export const BotApprovalRisk = Schema.Literals(["low", "medium", "high"]);
export type BotApprovalRisk = typeof BotApprovalRisk.Type;

export const FeedbackKind = Schema.Literals(["correction", "refusal"]);
export type FeedbackKind = typeof FeedbackKind.Type;

export const ProposalState = Schema.Literals(["pending", "accepted", "rejected", "obsolete"]);
export type ProposalState = typeof ProposalState.Type;

export const ProposalDecisionKind = Schema.Literals(["accept", "reject"]);
export type ProposalDecisionKind = typeof ProposalDecisionKind.Type;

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
  /** Num canal, o bot que escreveu a mensagem (`role: "bot"`). */
  authorBotId: Schema.optionalKey(Schema.String),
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

/**
 * Por que um turno `failed` falhou, quando o dono resolve com uma ação (#350). Só códigos tipados, nunca texto do
 * provedor. `login_required`: o Claude Code do bot não está logado; a ação é "Entrar no Claude".
 */
export const RunFailure = Schema.Literal("login_required");
export type RunFailure = typeof RunFailure.Type;

export const RunView = Schema.Struct({
  id: Schema.String,
  conversationId: Schema.String,
  sessionId: Schema.String,
  state: RunState,
  lastSeq: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  failure: Schema.optionalKey(RunFailure),
});
export type RunView = typeof RunView.Type;

export const RunInterruptAccepted = Schema.Struct({
  runId: Schema.String,
});
export type RunInterruptAccepted = typeof RunInterruptAccepted.Type;

export const MessageFeedbackRequest = Schema.Struct({
  kind: FeedbackKind,
  text: Schema.optionalKey(Schema.String),
});
export type MessageFeedbackRequest = typeof MessageFeedbackRequest.Type;

export const MessageFeedbackCreated = Schema.Struct({
  id: Schema.String,
  proposalId: Schema.optionalKey(Schema.String),
});
export type MessageFeedbackCreated = typeof MessageFeedbackCreated.Type;

export const InstructionProposal = Schema.Struct({
  id: Schema.String,
  botId: Schema.String,
  projectId: Schema.String,
  conversationId: Schema.String,
  messageId: Schema.String,
  feedbackId: Schema.String,
  kind: FeedbackKind,
  before: Schema.String,
  after: Schema.String,
  version: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
  state: ProposalState,
  createdAt: Schema.String,
  decidedAt: Schema.optionalKey(Schema.String),
  runId: Schema.optionalKey(Schema.String),
});
export type InstructionProposal = typeof InstructionProposal.Type;

export const InstructionProposalList = Schema.Struct({
  items: Schema.Array(InstructionProposal),
  nextCursor: Schema.NullOr(Schema.String),
});
export type InstructionProposalList = typeof InstructionProposalList.Type;

export const ProposalDecisionRequest = Schema.Struct({
  version: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
  decision: ProposalDecisionKind,
});
export type ProposalDecisionRequest = typeof ProposalDecisionRequest.Type;

export const BotApprovalCard = Schema.Struct({
  id: Schema.String,
  botId: Schema.String,
  projectId: Schema.String,
  runId: Schema.String,
  action: Schema.String,
  target: Schema.String,
  risk: BotApprovalRisk,
  cost: Schema.optionalKey(Schema.String),
  expiresAt: Schema.String,
  state: BotApprovalState,
  version: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
});
export type BotApprovalCard = typeof BotApprovalCard.Type;

export const BotApprovalList = Schema.Struct({
  items: Schema.Array(BotApprovalCard),
  nextCursor: Schema.NullOr(Schema.String),
});
export type BotApprovalList = typeof BotApprovalList.Type;

export const BotApprovalDecisionRequest = Schema.Struct({
  version: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
  decision: BotApprovalDecisionKind,
  reason: Schema.optionalKey(Schema.String),
});
export type BotApprovalDecisionRequest = typeof BotApprovalDecisionRequest.Type;

export const KeyRequestState = Schema.Literals(["pending", "resolved", "denied", "expired", "cancelled"]);
export type KeyRequestState = typeof KeyRequestState.Type;

export const SecretPurpose = Schema.Literals(["github_master", "cloudflare_master", "environment", "oauth"]);
export type SecretPurpose = typeof SecretPurpose.Type;

export const SecretAccess = Schema.Struct({
  botIds: Schema.Array(Schema.String),
  projectIds: Schema.Array(Schema.String),
  allBots: Schema.Boolean,
  ade: Schema.Boolean,
});
export type SecretAccess = typeof SecretAccess.Type;

export const KeyRequestCard = Schema.Struct({
  id: Schema.String,
  botId: Schema.String,
  projectId: Schema.String,
  runId: Schema.String,
  purpose: SecretPurpose,
  state: KeyRequestState,
  version: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
  expiresAt: Schema.String,
  secretName: Schema.optionalKey(Schema.String),
  secretId: Schema.optionalKey(Schema.String),
  access: Schema.optionalKey(SecretAccess),
});
export type KeyRequestCard = typeof KeyRequestCard.Type;

export const KeyRequestList = Schema.Struct({
  items: Schema.Array(KeyRequestCard),
  nextCursor: Schema.NullOr(Schema.String),
});
export type KeyRequestList = typeof KeyRequestList.Type;

export const KeyRequestResolveRequest = Schema.Struct({
  secretId: Schema.String,
  access: SecretAccess,
  version: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
});
export type KeyRequestResolveRequest = typeof KeyRequestResolveRequest.Type;

export const decodeBot = Schema.decodeUnknownSync(Bot);
export const decodeBotCreated = Schema.decodeUnknownSync(BotCreated);
export const decodeBotList = Schema.decodeUnknownSync(BotList);
export const decodeDmOpened = Schema.decodeUnknownSync(DmOpened);
export const decodeConversationMessageList = Schema.decodeUnknownSync(ConversationMessageList);
export const decodeMessageAccepted = Schema.decodeUnknownSync(MessageAccepted);
export const decodeRunView = Schema.decodeUnknownSync(RunView);
export const decodeRunInterruptAccepted = Schema.decodeUnknownSync(RunInterruptAccepted);
export const decodeMessageFeedbackCreated = Schema.decodeUnknownSync(MessageFeedbackCreated);
export const decodeInstructionProposal = Schema.decodeUnknownSync(InstructionProposal);
export const decodeInstructionProposalList = Schema.decodeUnknownSync(InstructionProposalList);
export const decodeBotApprovalCard = Schema.decodeUnknownSync(BotApprovalCard);
export const decodeBotApprovalList = Schema.decodeUnknownSync(BotApprovalList);
export const decodeKeyRequestCard = Schema.decodeUnknownSync(KeyRequestCard);
export const decodeKeyRequestList = Schema.decodeUnknownSync(KeyRequestList);
