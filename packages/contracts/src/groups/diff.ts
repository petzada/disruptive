/**
 * `diff` group: what a thread changed in its worktree (spec m1/05, ADR 0003 §Layout), for the
 * "Revisar" screen.
 *
 * `diff.get` compares the worktree (staged, unstaged and untracked files, respecting `.gitignore`)
 * with a base: the merge-base with `origin/<default>` (everything the thread changed, commits
 * included) or `HEAD` (only what is not committed). It is exactly `git diff <base>` plus the
 * untracked files. The list is cheap; the patches come on demand (`path` or `patches: true`), each
 * one with a size limit and a `truncated` flag.
 *
 * `diff.discardFile` throws away the uncommitted changes of one file (restores it from `HEAD`, or
 * deletes it when it is new). The event `git.changed {threadId}` tells the UI to reload.
 */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { GitError, NotFound } from "../errors.ts";

/** `merge-base`: against `git merge-base HEAD origin/<default>`. `head`: only the uncommitted changes. */
export const DiffBase = Schema.Literals(["merge-base", "head"]);
export type DiffBase = typeof DiffBase.Type;

/** A (added), M (modified, type changes included), D (deleted), R (renamed, with `from`). */
export const DiffFileStatus = Schema.Literals(["A", "M", "D", "R"]);
export type DiffFileStatus = typeof DiffFileStatus.Type;

export const DiffFile = Schema.Struct({
  /** Relative to the worktree, with `/`. For a deleted file, the path it had. */
  path: Schema.String,
  status: DiffFileStatus,
  /** The old path of a rename. */
  from: Schema.optionalKey(Schema.String),
  /** Lines added and removed (0 for a binary file). */
  additions: Schema.Number,
  deletions: Schema.Number,
  binary: Schema.Boolean,
  /**
   * Unified patch of this file (`diff --git` header included), only when asked for (`path` or
   * `patches`). Absent for a binary file or when the total budget ran out (`truncated: true`).
   */
  patch: Schema.optionalKey(Schema.String),
  /** The patch was cut at the size limit (or left out because the budget ran out). */
  truncated: Schema.optionalKey(Schema.Boolean),
});
export type DiffFile = typeof DiffFile.Type;

export const DiffResult = Schema.Struct({
  base: DiffBase,
  /** The commit compared with (the merge-base or `HEAD`). */
  baseSha: Schema.String,
  /** Ref the merge-base came from (`origin/main`...); absent for `head`. */
  baseRef: Schema.optionalKey(Schema.String),
  /** Sorted by path, as git prints them. */
  files: Schema.Array(DiffFile),
});
export type DiffResult = typeof DiffResult.Type;

export const DiffGetRpc = Rpc.make("diff.get", {
  payload: Schema.Struct({
    threadId: Schema.String,
    /** Default `merge-base`. */
    base: Schema.optionalKey(DiffBase),
    /** Only this file (new path), with its patch. */
    path: Schema.optionalKey(Schema.String),
    /** Every file with its patch (within the size budget). Ignored with `path`. */
    patches: Schema.optionalKey(Schema.Boolean),
  }),
  success: DiffResult,
  error: Schema.Union([NotFound, GitError]),
});

export const DiffDiscardFileRpc = Rpc.make("diff.discardFile", {
  /**
   * `path` relative to the worktree; `from` is the old path of a rename (restored too). A path outside
   * the worktree (absolute, `..`, `.git/`) fails with `GitError`.
   */
  payload: Schema.Struct({
    threadId: Schema.String,
    path: Schema.String,
    from: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({}),
  error: Schema.Union([NotFound, GitError]),
});

/** Payload of the ephemeral event `git.changed`. */
export const GitChanged = Schema.Struct({ threadId: Schema.String });
export type GitChanged = typeof GitChanged.Type;

export const DiffRpcs = RpcGroup.make(DiffGetRpc, DiffDiscardFileRpc);
