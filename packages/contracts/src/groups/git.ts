/**
 * `git` group: the state of a thread's worktree and "Enviar alterações" (commit, push and pull
 * request on GitHub), spec m1/07 §Commit, push e PR and ADR 0003 §Git e GitHub.
 *
 * Every error is a typed card for the UI (`errorMessageKey`): no change, no remote, no GitHub auth,
 * push refused (non-fast-forward or otherwise), hook failed (with its output), conflicts, rate limit.
 */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import {
  GitError,
  GitHubAuthMissing,
  GitHubError,
  GitHubRateLimited,
  HookFailed,
  MergeConflict,
  NoChanges,
  NoRemote,
  NotFound,
  PushNonFastForward,
  PushRejected,
} from "../errors.ts";
import { ThreadPr } from "./thread.ts";

export const GitFileState = Schema.Literals(["added", "modified", "deleted", "renamed", "untracked", "conflicted"]);
export type GitFileState = typeof GitFileState.Type;

export const GitFileStatus = Schema.Struct({
  /** Relative to the worktree, with `/`. */
  path: Schema.String,
  status: GitFileState,
  /** The old path of a rename. */
  from: Schema.optionalKey(Schema.String),
});
export type GitFileStatus = typeof GitFileStatus.Type;

export const GitStatus = Schema.Struct({
  /** Checked-out branch (`dsr/<slug>`), or `HEAD` when detached. */
  branch: Schema.String,
  /** Commits not on the remote: against the upstream, or against the base before the first push. */
  ahead: Schema.Number,
  /** Commits of the upstream the branch lacks (0 before the first push). */
  behind: Schema.Number,
  /** Uncommitted changes (tracked or untracked). */
  dirty: Schema.Boolean,
  files: Schema.Array(GitFileStatus),
  /** The branch already has an upstream (it was pushed once). */
  hasUpstream: Schema.Boolean,
  /** The repository has an `origin` remote. */
  hasRemote: Schema.Boolean,
  /** The PR of the thread, when one was created. */
  pr: Schema.optionalKey(ThreadPr),
});
export type GitStatus = typeof GitStatus.Type;

/** Progress step of `git.shipIt` (event `git.progress`, ephemeral). */
export const GitShipStep = Schema.Literals(["staging", "committing", "pushing", "pullRequest", "done", "failed"]);
export type GitShipStep = typeof GitShipStep.Type;

export const GitShipProgress = Schema.Struct({
  threadId: Schema.String,
  step: GitShipStep,
});
export type GitShipProgress = typeof GitShipProgress.Type;

/** Suggested texts for the "Commit e PR" popover; the user edits them before `git.shipIt`. */
export const GitShipPreview = Schema.Struct({
  branch: Schema.String,
  /** Branch the PR goes to (the project's default branch). */
  baseBranch: Schema.String,
  /** There are changes to commit; without them there is no `commitMessage`. */
  hasChanges: Schema.Boolean,
  /** `tipo(escopo): resumo` + blank line + short body. Absent without changes. */
  commitMessage: Schema.optionalKey(Schema.String),
  prTitle: Schema.String,
  /** Markdown: what changed, why and how to test, plus `Closes #N` for a thread from an issue. */
  prBody: Schema.String,
  /** The open PR of the branch, which `git.shipIt` updates instead of creating another. */
  pr: Schema.optionalKey(ThreadPr),
  /** The texts are the fallback, because the generator failed or is not installed. */
  generated: Schema.Boolean,
});
export type GitShipPreview = typeof GitShipPreview.Type;

export const GitShipResult = Schema.Struct({
  /** `HEAD` after the commit (or the existing one when there was nothing to commit). */
  sha: Schema.String,
  /** A commit was made. */
  committed: Schema.Boolean,
  prNumber: Schema.Number,
  prUrl: Schema.String,
  /** `true`: new PR; `false`: the open PR was updated. */
  prCreated: Schema.Boolean,
});
export type GitShipResult = typeof GitShipResult.Type;

const ThreadPayload = Schema.Struct({ threadId: Schema.String });

export const GitStatusRpc = Rpc.make("git.status", {
  payload: ThreadPayload,
  success: GitStatus,
  error: Schema.Union([NotFound, GitError]),
});

export const GitPrepareShipRpc = Rpc.make("git.prepareShip", {
  payload: ThreadPayload,
  success: GitShipPreview,
  error: Schema.Union([NotFound, GitError, NoChanges, MergeConflict]),
});

export const GitCommitRpc = Rpc.make("git.commit", {
  /** Without `message`, it is generated from the diff. */
  payload: Schema.Struct({ threadId: Schema.String, message: Schema.optionalKey(Schema.String) }),
  success: Schema.Struct({ sha: Schema.String, message: Schema.String }),
  error: Schema.Union([NotFound, GitError, NoChanges, HookFailed, MergeConflict]),
});

export const GitPushRpc = Rpc.make("git.push", {
  payload: ThreadPayload,
  success: Schema.Struct({}),
  error: Schema.Union([NotFound, GitError, NoRemote, PushNonFastForward, PushRejected, HookFailed]),
});

export const GitCreatePrRpc = Rpc.make("git.createPr", {
  /** Title and body are generated when missing. Updates the open PR of the branch, if there is one. */
  payload: Schema.Struct({
    threadId: Schema.String,
    title: Schema.optionalKey(Schema.String),
    body: Schema.optionalKey(Schema.String),
    draft: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({ number: Schema.Number, url: Schema.String, created: Schema.Boolean }),
  error: Schema.Union([NotFound, GitError, NoRemote, GitHubAuthMissing, GitHubError, GitHubRateLimited]),
});

export const GitShipItRpc = Rpc.make("git.shipIt", {
  /** The texts the user confirmed (from `git.prepareShip`); missing ones are generated. */
  payload: Schema.Struct({
    threadId: Schema.String,
    commitMessage: Schema.optionalKey(Schema.String),
    prTitle: Schema.optionalKey(Schema.String),
    prBody: Schema.optionalKey(Schema.String),
    draft: Schema.optionalKey(Schema.Boolean),
  }),
  success: GitShipResult,
  error: Schema.Union([
    NotFound,
    GitError,
    NoChanges,
    NoRemote,
    GitHubAuthMissing,
    GitHubError,
    GitHubRateLimited,
    PushNonFastForward,
    PushRejected,
    HookFailed,
    MergeConflict,
  ]),
});

export const GitRpcs = RpcGroup.make(
  GitStatusRpc,
  GitPrepareShipRpc,
  GitCommitRpc,
  GitPushRpc,
  GitCreatePrRpc,
  GitShipItRpc,
);
