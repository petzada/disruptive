/**
 * `handoff` group: passing a local ADE thread to a bot on the VPS (spec m3/02, ADR 0002/0003/0004,
 * docs/contracts/ade-rpc.md §Adições do M3).
 *
 * Two explicit owner-initiated stages:
 * 1. `handoff.prepare`: inspects git state, collects safe relative file suggestions and generates an
 *    editable structured summary (`{ objective, done, remaining }`) without side effects.
 * 2. Confirmation: `handoff.pushBranch` (never commits silently on a dirty worktree),
 *    `handoff.readExcerpts` (strict path/secret/symlink/size validation) and `handoff.recordSent`
 *    (idempotent `handed-off` marker in the local timeline).
 */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import {
  GitError,
  HookFailed,
  InvalidPath,
  MergeConflict,
  NoRemote,
  NotFound,
  PushNonFastForward,
  PushRejected,
  WorktreeDirty,
} from "../errors.ts";

/** Maximum number of files that can be read as excerpts in a single handoff. */
export const HANDOFF_MAX_FILES = 10;
/** Maximum UTF-8 byte size of a single excerpt file (32 KB). */
export const HANDOFF_MAX_FILE_BYTES = 32 * 1024;
/** Maximum total UTF-8 byte size across all excerpt files in a handoff (128 KB). */
export const HANDOFF_MAX_TOTAL_BYTES = 128 * 1024;

export const HandoffSummary = Schema.Struct({
  objective: Schema.String,
  done: Schema.String,
  remaining: Schema.String,
});
export type HandoffSummary = typeof HandoffSummary.Type;

export const HandoffSuggestedFile = Schema.Struct({
  /** Relative to the repository/worktree root, with `/`. */
  path: Schema.String,
  selected: Schema.Boolean,
  sizeBytes: Schema.Number,
});
export type HandoffSuggestedFile = typeof HandoffSuggestedFile.Type;

/** How the draft summary was produced: `api` (Haiku), `provider` (hidden turn) or `fallback`. */
export const HandoffGeneratedBy = Schema.Literals(["api", "provider", "fallback"]);
export type HandoffGeneratedBy = typeof HandoffGeneratedBy.Type;

export const HandoffPrepared = Schema.Struct({
  threadId: Schema.String,
  /** Normalized `owner/name` when the thread has a GitHub `origin` remote. */
  repo: Schema.optionalKey(Schema.String),
  /** Checked-out branch (e.g. `dsr/<slug>`), absent outside a git repository. */
  branch: Schema.optionalKey(Schema.String),
  dirty: Schema.Boolean,
  unpushedCommits: Schema.Number,
  summary: HandoffSummary,
  suggestedFiles: Schema.Array(HandoffSuggestedFile),
  generatedBy: HandoffGeneratedBy,
});
export type HandoffPrepared = typeof HandoffPrepared.Type;

export const HandoffPushBranchResult = Schema.Struct({
  branch: Schema.String,
  commitSha: Schema.String,
  pushed: Schema.Literal(true),
});
export type HandoffPushBranchResult = typeof HandoffPushBranchResult.Type;

export const HandoffExcerpt = Schema.Struct({
  /** Relative to the repository/worktree root, with `/`. */
  path: Schema.String,
  /** UTF-8 text content of the file (up to 32 KB). */
  excerpt: Schema.String,
  /** Lowercase hex SHA-256 of the bytes read. */
  sha256: Schema.String,
});
export type HandoffExcerpt = typeof HandoffExcerpt.Type;

export const HandoffPrepareRpc = Rpc.make("handoff.prepare", {
  payload: Schema.Struct({ threadId: Schema.String }),
  success: HandoffPrepared,
  error: Schema.Union([NotFound, GitError]),
});

export const HandoffPushBranchRpc = Rpc.make("handoff.pushBranch", {
  payload: Schema.Struct({
    threadId: Schema.String,
    /** Explicit commit message confirmed by the owner. Never commits when omitted. */
    commitMessage: Schema.optionalKey(Schema.String),
    /** Explicit owner choice to push only existing commits when the worktree is dirty. */
    allowDirty: Schema.optionalKey(Schema.Boolean),
  }),
  success: HandoffPushBranchResult,
  error: Schema.Union([
    NotFound,
    NoRemote,
    WorktreeDirty,
    GitError,
    PushNonFastForward,
    PushRejected,
    HookFailed,
    MergeConflict,
  ]),
});

export const HandoffReadExcerptsRpc = Rpc.make("handoff.readExcerpts", {
  payload: Schema.Struct({
    threadId: Schema.String,
    paths: Schema.Array(Schema.String),
  }),
  success: Schema.Struct({
    files: Schema.Array(HandoffExcerpt),
  }),
  error: Schema.Union([NotFound, InvalidPath]),
});

export const HandoffRecordSentRpc = Rpc.make("handoff.recordSent", {
  payload: Schema.Struct({
    threadId: Schema.String,
    handoffId: Schema.String,
    botName: Schema.String,
    projectName: Schema.String,
  }),
  success: Schema.Struct({
    messageId: Schema.String,
  }),
  error: NotFound,
});

export const HandoffRpcs = RpcGroup.make(
  HandoffPrepareRpc,
  HandoffPushBranchRpc,
  HandoffReadExcerptsRpc,
  HandoffRecordSentRpc,
);
