/**
 * `workspace` group: what the composer needs from the thread's folder (spec m1/04 §Composer, `@`).
 *
 * `workspace.searchFiles` is a fuzzy search over the files and folders of the thread's worktree (or of
 * the project folder, before the thread exists), the way `.gitignore` sees them. Up to 50 results,
 * best first.
 */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { NotFound } from "../errors.ts";

/** The most results a search returns (and the default). */
export const WORKSPACE_SEARCH_MAX = 50;

export const WorkspaceEntryKind = Schema.Literals(["file", "dir"]);
export type WorkspaceEntryKind = typeof WorkspaceEntryKind.Type;

/** A file or folder, by its path relative to the root, with `/` separators and no trailing `/`. */
export const WorkspaceEntry = Schema.Struct({ path: Schema.String, kind: WorkspaceEntryKind });
export type WorkspaceEntry = typeof WorkspaceEntry.Type;

/**
 * Searches the worktree of `threadId` or, without it, the folder of `projectId` ("Nova thread"). An
 * empty `query` lists a first page. `limit` goes from 1 to 50 (default 50). `NotFound` when neither
 * the thread nor the project exists.
 */
export const WorkspaceSearchFilesRpc = Rpc.make("workspace.searchFiles", {
  payload: Schema.Struct({
    threadId: Schema.optionalKey(Schema.String),
    projectId: Schema.optionalKey(Schema.String),
    query: Schema.String,
    limit: Schema.optionalKey(Schema.Number),
  }),
  success: Schema.Array(WorkspaceEntry),
  error: NotFound,
});

export const WorkspaceRpcs = RpcGroup.make(WorkspaceSearchFilesRpc);
