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
  GitError,
  GitHubAuthMissing,
  GitHubError,
  GitHubRateLimited,
  NoRemote,
  NotFound,
  ProviderNotInstalled,
  ProviderNotLoggedIn,
  RepoNotCloned,
} from "../errors.ts";
import { DiffFile } from "./diff.ts";
import { Thread } from "./thread.ts";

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

const positive = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }));
const sha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
const side = Schema.Literals(["LEFT", "RIGHT"]);
export const PrDetail = Schema.Struct({
  number: positive,
  url: Schema.String,
  state: PrState,
  title: Schema.String,
  body: Schema.String,
  author: Schema.String,
  headSha: sha,
  branch: Schema.String,
  baseBranch: Schema.String,
  draft: Schema.Boolean,
  mergeable: Schema.NullOr(Schema.Boolean),
  mergeableState: Schema.optionalKey(Schema.String),
  mergedAt: Schema.optionalKey(Schema.String),
});
export type PrDetail = typeof PrDetail.Type;

export const PrReviewCommentThread = Schema.Struct({
  id: positive,
  path: Schema.String,
  line: Schema.optionalKey(positive),
  side,
  comments: Schema.Array(PrReviewComment),
});
export type PrReviewCommentThread = typeof PrReviewCommentThread.Type;

export const PrOpenForReviewRpc = Rpc.make("pr.openForReview", {
  payload: Schema.Struct({
    repo: Schema.String,
    prNumber: positive,
    branch: Schema.optionalKey(Schema.String),
    botId: Schema.optionalKey(Schema.String),
    suggestionId: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({ thread: Thread, projectId: Schema.String, pr: PrDetail }),
  error: Schema.Union([...PrErrors, RepoNotCloned, GitError]),
});
export const PrGetReviewRpc = Rpc.make("pr.getReview", {
  payload: Schema.Struct({ threadId: Schema.String }),
  success: Schema.Struct({
    pr: PrDetail,
    files: Schema.Array(DiffFile),
    reviews: Schema.Array(PrReview),
    threads: Schema.Array(PrReviewCommentThread),
    checks: Schema.Array(PrCheck),
  }),
  error: Schema.Union(PrErrors),
});
export const PrSubmitReviewRpc = Rpc.make("pr.submitReview", {
  payload: Schema.Struct({
    threadId: Schema.String,
    event: Schema.Literals(["APPROVE", "REQUEST_CHANGES", "COMMENT"]),
    body: Schema.optionalKey(Schema.String),
    comments: Schema.optionalKey(
      Schema.Array(Schema.Struct({ path: Schema.String, line: positive, side, body: Schema.String })),
    ),
  }),
  success: Schema.Struct({ reviewId: positive, state: PrReviewState }),
  error: Schema.Union(PrErrors),
});
export const PrMergeRpc = Rpc.make("pr.merge", {
  payload: Schema.Struct({
    threadId: Schema.String,
    expectedHeadSha: sha,
    method: Schema.Literals(["squash", "merge", "rebase"]),
    commitTitle: Schema.optionalKey(Schema.String),
    commitMessage: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({ merged: Schema.Literal(true), sha }),
  error: Schema.Union(PrErrors),
});

export const PrRpcs = RpcGroup.make(
  PrStatusRpc,
  PrFixFailuresRpc,
  PrOpenForReviewRpc,
  PrGetReviewRpc,
  PrSubmitReviewRpc,
  PrMergeRpc,
);
