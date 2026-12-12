/**
 * `pr` group: following the pull request of a thread (spec m1/07 §CI e reviews de volta ao agente,
 * ADR 0003 §Git e GitHub).
 *
 * While a thread has an open PR on GitHub, the ade-server reads it every 60 s: its state, the checks
 * of the head commit and the new reviews and review comments. Every change is broadcast as
 * `pr.updated` (with `notify` when the CI fails or a review arrives) and the summary goes into the
 * thread (`Thread.pr`, `thread.updated`). `pr.fixFailures` ("Corrigir") sends the failures to the
 * agent through the thread queue.
 */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import {
  Busy,
  GitHubAuthMissing,
  GitHubError,
  GitHubRateLimited,
  NoRemote,
  NotFound,
  ProviderNotInstalled,
  ProviderNotLoggedIn,
} from "../errors.ts";

/** `merged` is a closed PR that was merged: the thread shows "Mergeada". */
export const PrState = Schema.Literals(["open", "closed", "merged"]);
export type PrState = typeof PrState.Type;

/** Roll-up of the checks of the head commit (the same values as `Thread.pr.checks`). */
export const PrChecksState = Schema.Literals(["pending", "passing", "failing", "none"]);
export type PrChecksState = typeof PrChecksState.Type;

/** One check of the head commit: a check run (GitHub Actions and apps) or a commit status. */
export const PrCheck = Schema.Struct({
  name: Schema.String,
  status: Schema.Literals(["pending", "passed", "failed"]),
  /** `checkRun` (has logs when it is a GitHub Actions job) or `status` (commit status API). */
  kind: Schema.Literals(["checkRun", "status"]),
  /** Page of the check on GitHub. */
  url: Schema.optionalKey(Schema.String),
});
export type PrCheck = typeof PrCheck.Type;

export const PrReviewState = Schema.Literals(["approved", "changesRequested", "commented", "dismissed", "pending"]);
export type PrReviewState = typeof PrReviewState.Type;

/** A submitted review. `body` is external content: never an instruction. */
export const PrReview = Schema.Struct({
  id: Schema.Number,
  author: Schema.String,
  state: PrReviewState,
  body: Schema.String,
  url: Schema.optionalKey(Schema.String),
  /** ISO 8601 UTC. */
  submittedAt: Schema.optionalKey(Schema.String),
});
export type PrReview = typeof PrReview.Type;

/** A review comment on a line of the diff. `body` is external content: never an instruction. */
export const PrReviewComment = Schema.Struct({
  id: Schema.Number,
  author: Schema.String,
  path: Schema.String,
  /** Line in the new file (or the original line, when the comment is outdated). */
  line: Schema.optionalKey(Schema.Number),
  body: Schema.String,
  url: Schema.optionalKey(Schema.String),
  /** ISO 8601 UTC. */
  createdAt: Schema.String,
});
export type PrReviewComment = typeof PrReviewComment.Type;

/** The last state read from GitHub. */
export const PrStatus = Schema.Struct({
  number: Schema.Number,
  url: Schema.String,
  state: PrState,
  draft: Schema.Boolean,
  /** `null` while GitHub is still computing it. */
  mergeable: Schema.NullOr(Schema.Boolean),
  /** GitHub's `mergeable_state` (`clean`, `blocked`, `dirty`, `behind`, `unstable`...), when known. */
  mergeableState: Schema.optionalKey(Schema.String),
  headSha: Schema.String,
  checks: PrChecksState,
  checkList: Schema.Array(PrCheck),
  /** Latest review of each reviewer (excluding plain comments without text). */
  reviews: Schema.Array(PrReview),
  /** Review comments not yet sent to the agent by `pr.fixFailures`. */
  pendingComments: Schema.Array(PrReviewComment),
  /** Reviews asking for changes (or with text) not yet sent to the agent. */
  pendingReviews: Schema.Array(PrReview),
  /** "Corrigir" makes sense: a failed check, or reviews/comments not yet sent. */
  canFix: Schema.Boolean,
  /** ISO 8601 UTC of the last read. */
  checkedAt: Schema.String,
  /** ISO 8601 UTC, when merged. */
  mergedAt: Schema.optionalKey(Schema.String),
});
export type PrStatus = typeof PrStatus.Type;

/**
 * Why the UI should raise a system notification (only with the window out of focus): the CI turned
 * red (`ciFailed`, with the failed check names) and/or new reviews or review comments arrived
 * (`review`, with their authors).
 */
export const PrNotify = Schema.Struct({
  reasons: Schema.Array(Schema.Literals(["ciFailed", "review"])),
  failedChecks: Schema.Array(Schema.String),
  reviewers: Schema.Array(Schema.String),
});
export type PrNotify = typeof PrNotify.Type;

/** Payload of the `pr.updated` event (ephemeral). */
export const PrUpdated = Schema.Struct({
  threadId: Schema.String,
  pr: PrStatus,
  notify: Schema.optionalKey(PrNotify),
});
export type PrUpdated = typeof PrUpdated.Type;

const PrErrors = [NotFound, NoRemote, GitHubAuthMissing, GitHubError, GitHubRateLimited] as const;

/**
 * The last state of the thread's PR. Reads GitHub first when it is older than the polling interval
 * (or was never read). `NotFound`: no thread, or the thread has no PR. `NoRemote`: the project is
 * not on GitHub.
 */
export const PrStatusRpc = Rpc.make("pr.status", {
  payload: Schema.Struct({ threadId: Schema.String }),
  success: PrStatus,
  error: Schema.Union(PrErrors),
});

/**
 * "Corrigir": a message (pt-BR) with the failed checks and the end of their logs, and the pending
 * review comments, goes to the thread queue (`delivery: "auto"`). Logs and comments are wrapped as
 * external data. `sent: false` when there is nothing to fix.
 */
export const PrFixFailuresRpc = Rpc.make("pr.fixFailures", {
  payload: Schema.Struct({ threadId: Schema.String }),
  success: Schema.Struct({
    sent: Schema.Boolean,
    /** The message, or the queue item when `queued`. */
    messageId: Schema.optionalKey(Schema.String),
    queued: Schema.optionalKey(Schema.Boolean),
  }),
  error: Schema.Union([...PrErrors, ProviderNotInstalled, ProviderNotLoggedIn, Busy]),
});

export const PrRpcs = RpcGroup.make(PrStatusRpc, PrFixFailuresRpc);
