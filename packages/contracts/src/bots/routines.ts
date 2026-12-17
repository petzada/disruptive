import * as S from "effect/Schema";

const uuid = S.String.check(S.isUUID());
const version = S.Int.check(S.isGreaterThan(0));
const text = (max: number) =>
  S.String.check(S.makeFilter((value) => value.trim().length > 0 && value.length <= max && !value.includes("\0")));
const name = text(120);
const prompt = text(8000);
const triggerKind = S.Literals(["cron", "github", "webhook", "email"]);
const triggerConfig = S.Record(S.String, S.Unknown);
const state = S.Literals(["active", "paused"]);
const preapprovals = S.Array(
  S.Struct({
    tool: S.String.check(S.isPattern(/^[a-z][a-z0-9_.-]{0,63}$/)),
    targetPattern: S.optionalKey(text(256)),
  }),
).check(S.isMaxLength(20));
const scope = { botId: uuid, projectId: uuid, conversationId: uuid };
const draft = { name, prompt, triggerKind, triggerConfig, preapprovals };
const edits = {
  name: S.optionalKey(name),
  prompt: S.optionalKey(prompt),
  triggerConfig: S.optionalKey(triggerConfig),
  preapprovals: S.optionalKey(preapprovals),
};
export const RoutineDraft = S.Struct(draft);
export type RoutineDraft = typeof RoutineDraft.Type;
export const RoutineCreateRequest = S.Struct({ ...scope, ...draft });
export type RoutineCreateRequest = typeof RoutineCreateRequest.Type;
export const RoutinePatchRequest = S.Struct({ ...edits, state: S.optionalKey(state), version });
export const RoutineDecisionRequest = S.Struct({
  version,
  decision: S.Literals(["accept", "reject"]),
  overrides: S.optionalKey(S.Struct(edits)),
});
export const Routine = S.Struct({
  ...scope,
  ...draft,
  id: uuid,
  state,
  version,
  updatedAt: S.String,
  nextRunAt: S.optionalKey(S.String),
  lastRunAt: S.optionalKey(S.String),
  lastRunStatus: S.optionalKey(S.Literals(["succeeded", "failed", "waiting", "cancelled"])),
});
export type Routine = typeof Routine.Type;
export const RoutineProposal = S.Struct({
  ...scope,
  id: uuid,
  runId: uuid,
  draft: RoutineDraft,
  state: S.Literals(["pending", "accepted", "rejected", "expired"]),
  version,
  createdAt: S.String,
  decidedAt: S.optionalKey(S.String),
  routineId: S.optionalKey(uuid),
});
export type RoutineProposal = typeof RoutineProposal.Type;
export const RoutineRun = S.Struct({
  id: uuid,
  routineId: uuid,
  runId: S.optionalKey(uuid),
  triggerSource: S.Literals(["cron", "github", "webhook", "manual", "email"]),
  status: S.Literals(["queued", "running", "waiting", "succeeded", "failed", "cancelled"]),
  startedAt: S.String,
  finishedAt: S.optionalKey(S.String),
  errorCode: S.optionalKey(S.String),
});
export type RoutineRun = typeof RoutineRun.Type;
const nextCursor = S.NullOr(S.String);
export const RoutineList = S.Struct({ items: S.Array(Routine), nextCursor });
export const RoutineProposalList = S.Struct({ items: S.Array(RoutineProposal), nextCursor });
export const RoutineRunList = S.Struct({ items: S.Array(RoutineRun), nextCursor });
const strict = { onExcessProperty: "error" } as const;
export const decodeRoutineDraft = S.decodeUnknownSync(RoutineDraft, strict);
export const decodeRoutineCreateRequest = S.decodeUnknownSync(RoutineCreateRequest, strict);
export const decodeRoutinePatchRequest = S.decodeUnknownSync(RoutinePatchRequest, strict);
export const decodeRoutineDecisionRequest = S.decodeUnknownSync(RoutineDecisionRequest, strict);
export const decodeRoutine = S.decodeUnknownSync(Routine);
export const decodeRoutineList = S.decodeUnknownSync(RoutineList);
export const decodeRoutineProposal = S.decodeUnknownSync(RoutineProposal);
export const decodeRoutineProposalList = S.decodeUnknownSync(RoutineProposalList);
export const decodeRoutineRunList = S.decodeUnknownSync(RoutineRunList);
