import * as S from "effect/Schema";

export const decisionKinds = [
  "approval",
  "key_request",
  "instruction_proposal",
  "routine_proposal",
  "memory_proposal",
  "draft",
] as const;
export const DecisionKind = S.Literals(decisionKinds);
export type DecisionKind = typeof DecisionKind.Type;
const id = S.String.check(S.isUUID());
const version = S.Int.check(S.isGreaterThan(0));
const text = (max: number) =>
  S.String.check(S.makeFilter((v) => v.trim().length > 0 && v.length <= max && !v.includes("\0")));
const scope = S.Literals(["global", "project"]);
const channelKind = S.Literals(["note", "github_comment", "email", "whatsapp"]);
export const MemoryProposalInput = S.Struct({
  scope,
  proposedContent: text(8000),
  reason: S.optionalKey(
    S.String.check(
      S.isMaxLength(500),
      S.makeFilter((v) => !v.includes("\0")),
    ),
  ),
});
export const DraftInput = S.Struct({
  channelKind,
  target: text(256),
  subject: S.optionalKey(text(256)),
  body: text(16000),
  /** Só e-mail (#287): conta de onde sai e mensagem respondida (id de `email.search` ou `<Message-ID>`). */
  accountId: S.optionalKey(id),
  inReplyTo: S.optionalKey(text(998)),
});
export const MemoryDecisionRequest = S.Union([
  S.Struct({ version, decision: S.Literal("accept"), editedContent: S.optionalKey(text(8000)) }),
  S.Struct({ version, decision: S.Literal("reject") }),
]);
export const DraftDecisionRequest = S.Union([
  S.Struct({ version, decision: S.Literal("approve"), editedBody: S.optionalKey(text(16000)) }),
  S.Struct({ version, decision: S.Literal("discard") }),
]);
export type MemoryDecisionRequest = typeof MemoryDecisionRequest.Type;
export type DraftDecisionRequest = typeof DraftDecisionRequest.Type;

const common = {
  id,
  botId: id,
  projectId: id,
  conversationId: id,
  runId: S.optionalKey(id),
  version,
  createdAt: S.String,
  decidedAt: S.optionalKey(S.String),
  external: S.Boolean,
};
const proposalState = S.Literals(["pending", "accepted", "rejected"]);
export const DecisionItem = S.Union([
  S.Struct({
    ...common,
    kind: S.Literal("approval"),
    state: S.Literals(["pending", "approved", "denied", "expired", "cancelled"]),
    action: S.String,
    target: S.String,
    risk: S.String,
    cost: S.optionalKey(S.String),
    expiresAt: S.String,
  }),
  S.Struct({
    ...common,
    kind: S.Literal("key_request"),
    state: S.Literals(["pending", "resolved", "denied", "expired", "cancelled"]),
    purpose: S.String,
    secretName: S.optionalKey(S.String),
    expiresAt: S.String,
  }),
  S.Struct({
    ...common,
    kind: S.Literal("instruction_proposal"),
    state: S.Literals(["pending", "accepted", "rejected", "obsolete"]),
    before: S.String,
    after: S.String,
  }),
  S.Struct({
    ...common,
    kind: S.Literal("routine_proposal"),
    state: S.Literals(["pending", "accepted", "rejected", "expired"]),
    name: S.String,
    prompt: S.String,
    triggerKind: S.String,
  }),
  S.Struct({
    ...common,
    kind: S.Literal("memory_proposal"),
    state: proposalState,
    scope,
    proposedContent: S.String,
    reason: S.String,
  }),
  S.Struct({
    ...common,
    kind: S.Literal("draft"),
    state: S.Literals(["pending", "approved", "discarded", "expired"]),
    channelKind,
    target: S.String,
    subject: S.optionalKey(S.String),
    body: S.String,
    accountId: S.optionalKey(S.String),
    inReplyTo: S.optionalKey(S.String),
  }),
]);
export type DecisionItem = typeof DecisionItem.Type;
const count = S.Int.check(S.isGreaterThanOrEqualTo(0));
export const DecisionList = S.Struct({
  items: S.Array(DecisionItem),
  counts: S.Struct({ pending: count, byKind: S.Record(DecisionKind, count) }),
  nextCursor: S.NullOr(S.String),
});
export type DecisionList = typeof DecisionList.Type;
export const DecisionChanged = S.Struct({ kind: DecisionKind, id, state: S.String, pendingCount: count });
const strict = { onExcessProperty: "error" } as const;
export const decodeMemoryProposalInput = S.decodeUnknownSync(MemoryProposalInput, strict);
export const decodeDraftInput = S.decodeUnknownSync(DraftInput, strict);
export const decodeMemoryDecisionRequest = S.decodeUnknownSync(MemoryDecisionRequest, strict);
export const decodeDraftDecisionRequest = S.decodeUnknownSync(DraftDecisionRequest, strict);
export const decodeDecisionList = S.decodeUnknownSync(DecisionList);
export const decodeDecisionItem = S.decodeUnknownSync(DecisionItem);
