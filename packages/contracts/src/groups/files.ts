/**
 * `files` group: the Files tab (spec m1/06 §Arquivos, ADR 0003 §Layout): the tree of the thread's
 * folder, read one file and save it back. Everything is confined to the thread's worktree (or folder):
 * paths are relative with `/`, and an absolute path, `..`, `.git/` or a link that leaves the worktree
 * fails with `InvalidPath`.
 *
 * - `files.tree` lists one folder (lazy: the UI asks for a folder when it opens). Folders first,
 *   then files, by name. `.git` never shows; `node_modules` and what `.gitignore` ignores only with
 *   `showIgnored` (then marked `ignored`).
 * - `files.read` brings the text and how to save it back (encoding, line ending). A binary file or one
 *   over the size limit comes without content (`kind: "binary"` / `"tooLarge"`).
 * - `files.write` saves atomically (temporary file + rename). With `expectedMtime` (the `mtime` of the
 *   read), a file that changed on disk in between fails with `FileConflict` instead of being lost.
 *   After a write the server emits `git.changed {threadId}`, so the diff reloads.
 */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { FileConflict, InvalidPath, NotFound } from "../errors.ts";

export const FileEntryKind = Schema.Literals(["file", "dir"]);
export type FileEntryKind = typeof FileEntryKind.Type;

export const FileEntry = Schema.Struct({
  name: Schema.String,
  /** Relative to the worktree, with `/`. */
  path: Schema.String,
  kind: FileEntryKind,
  /** Ignored by `.gitignore` (or `node_modules`). Only listed with `showIgnored`. */
  ignored: Schema.optionalKey(Schema.Boolean),
});
export type FileEntry = typeof FileEntry.Type;

export const FilesTreeResult = Schema.Struct({
  /** The folder listed (`""` is the root). */
  dir: Schema.String,
  entries: Schema.Array(FileEntry),
});
export type FilesTreeResult = typeof FilesTreeResult.Type;

/** How the bytes become text and back. `latin1` is the fallback when the bytes are not valid UTF-8. */
export const FileEncoding = Schema.Literals(["utf-8", "utf-8-bom", "utf-16le", "utf-16be", "latin1"]);
export type FileEncoding = typeof FileEncoding.Type;

export const FileEol = Schema.Literals(["lf", "crlf"]);
export type FileEol = typeof FileEol.Type;

export const FileContentKind = Schema.Literals(["text", "binary", "tooLarge"]);
export type FileContentKind = typeof FileContentKind.Type;

export const FileContent = Schema.Struct({
  path: Schema.String,
  kind: FileContentKind,
  /** Bytes on disk. */
  size: Schema.Number,
  /** Last modification (ms since the epoch), to pass back as `expectedMtime`. */
  mtime: Schema.Number,
  /** Only for `text`: the decoded text, line endings as they are on disk. */
  content: Schema.optionalKey(Schema.String),
  encoding: Schema.optionalKey(FileEncoding),
  /** The line ending the file uses most (`lf` for a file without line breaks). */
  eol: Schema.optionalKey(FileEol),
});
export type FileContent = typeof FileContent.Type;

export const FilesTreeRpc = Rpc.make("files.tree", {
  payload: Schema.Struct({
    threadId: Schema.String,
    /** Folder relative to the worktree; absent or `""` for the root. */
    dir: Schema.optionalKey(Schema.String),
    /** List what `.gitignore` ignores and `node_modules` too (marked `ignored`). Default false. */
    showIgnored: Schema.optionalKey(Schema.Boolean),
  }),
  success: FilesTreeResult,
  error: Schema.Union([NotFound, InvalidPath]),
});

export const FilesReadRpc = Rpc.make("files.read", {
  payload: Schema.Struct({ threadId: Schema.String, path: Schema.String }),
  success: FileContent,
  error: Schema.Union([NotFound, InvalidPath]),
});

export const FilesWriteRpc = Rpc.make("files.write", {
  payload: Schema.Struct({
    threadId: Schema.String,
    path: Schema.String,
    /** The whole text, with the line endings it should have on disk. */
    content: Schema.String,
    /** Default: the file's current encoding, or `utf-8` for a new file. */
    encoding: Schema.optionalKey(FileEncoding),
    /** The `mtime` of the read. A different one on disk fails with `FileConflict`. Absent: overwrite. */
    expectedMtime: Schema.optionalKey(Schema.Number),
  }),
  success: Schema.Struct({ size: Schema.Number, mtime: Schema.Number }),
  error: Schema.Union([NotFound, InvalidPath, FileConflict]),
});

export const FilesRpcs = RpcGroup.make(FilesTreeRpc, FilesReadRpc, FilesWriteRpc);
