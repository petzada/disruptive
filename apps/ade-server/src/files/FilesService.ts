/**
 * `files.*` RPCs (spec m1/06 §Arquivos; docs/contracts/ade-rpc.md §Arquivos): the tree, read and save
 * of the Files tab, confined to the thread's worktree (or folder) by `paths.ts`.
 *
 * - `files.tree`: one folder at a time, folders first. `.git` never; `node_modules` and what
 *   `.gitignore` ignores (`git check-ignore`) only with `showIgnored`.
 * - `files.read`: text with its encoding and line ending; over `maxReadBytes` or binary, only the
 *   metadata. Reading also starts the worktree watcher of `DiffService`, so an edit by the agent comes
 *   back as `git.changed` and the open editor can reload.
 * - `files.write`: atomic; with `expectedMtime`, `FileConflict` if the file changed since the read.
 *   Then `git.changed {threadId}` (the watcher would see it too, but debounced and only for paths
 *   `.gitignore` does not ignore).
 */
import type { Dirent, Stats } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import {
  FileConflict,
  type FileContent,
  type FileEncoding,
  type FileEntry,
  type FilesTreeResult,
  InvalidPath,
  NotFound,
} from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DiffService } from "../diff/DiffService.ts";
import { type DiffGitContext, ignoredPaths } from "../diff/diffGit.ts";
import type { Env } from "../git/runGit.ts";
import { ProjectEvents } from "../project/ProjectEvents.ts";
import { ThreadService } from "../thread/ThreadService.ts";
import { atomicWrite, decodeText, encodeText } from "./fileIo.ts";
import { resolveInside } from "./paths.ts";

/** Above this the editor gets only the metadata (`tooLarge`). */
export const DEFAULT_MAX_READ_BYTES = 2 * 1024 * 1024;
/** Paths per `git check-ignore` (the Windows command line has a limit). */
const CHECK_IGNORE_BATCH = 200;
/** Always hidden, even with `showIgnored`. */
const NEVER = new Set([".git"]);
/** Hidden unless `showIgnored`, even without a `.gitignore` rule. */
const ALWAYS_IGNORED = new Set(["node_modules"]);

export interface FilesServiceOptions {
  readonly env?: Env;
  readonly gitTimeoutMs?: number;
  readonly maxReadBytes?: number;
}

export interface FilesWriteInput {
  readonly threadId: string;
  readonly path: string;
  readonly content: string;
  readonly encoding?: FileEncoding;
  readonly expectedMtime?: number;
}

export interface FilesServiceShape {
  readonly tree: (input: {
    readonly threadId: string;
    readonly dir?: string;
    readonly showIgnored?: boolean;
  }) => Effect.Effect<FilesTreeResult, NotFound | InvalidPath>;
  readonly read: (input: {
    readonly threadId: string;
    readonly path: string;
  }) => Effect.Effect<FileContent, NotFound | InvalidPath>;
  readonly write: (
    input: FilesWriteInput,
  ) => Effect.Effect<{ readonly size: number; readonly mtime: number }, NotFound | InvalidPath | FileConflict>;
}

export class FilesService extends Context.Service<FilesService, FilesServiceShape>()("disruptive/ade/FilesService") {}

const isCode = (error: unknown, ...codes: string[]) =>
  typeof error === "object" && error !== null && codes.includes((error as NodeJS.ErrnoException).code ?? "");

/** The typed error a filesystem failure stands for, or `undefined` (a defect). */
const typed = (path: string, cause: unknown): NotFound | InvalidPath | FileConflict | undefined => {
  if (cause instanceof InvalidPath || cause instanceof NotFound || cause instanceof FileConflict) return cause;
  if (isCode(cause, "ENOENT", "ENOTDIR")) return new NotFound();
  if (isCode(cause, "EISDIR", "ELOOP", "ENAMETOOLONG", "EINVAL")) return new InvalidPath({ path });
  return undefined;
};

/** A filesystem step: typed errors pass, a missing file is `NotFound`, anything else a defect. */
const io = <A>(path: string, run: () => Promise<A>): Effect.Effect<A, NotFound | InvalidPath | FileConflict> =>
  Effect.tryPromise({ try: run, catch: (cause) => cause }).pipe(
    Effect.catch((cause) => {
      const error = typed(path, cause);
      return error === undefined ? Effect.die(cause) : Effect.fail(error);
    }),
  );

/** `io` for steps that cannot conflict (only `files.write` checks the `mtime`). */
const readIo = <A>(path: string, run: () => Promise<A>): Effect.Effect<A, NotFound | InvalidPath> =>
  io(path, run).pipe(Effect.catchTag("FileConflict", (conflict) => Effect.die(conflict)));

const statOrNull = (path: string): Promise<Stats | null> =>
  stat(path).catch((error: unknown) => {
    if (isCode(error, "ENOENT", "ENOTDIR")) return null;
    throw error;
  });

const byName = (a: FileEntry, b: FileEntry) =>
  a.kind === b.kind
    ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }) || a.name.localeCompare(b.name)
    : a.kind === "dir"
      ? -1
      : 1;

export const make = (options: FilesServiceOptions = {}) =>
  Effect.gen(function* () {
    const threads = yield* ThreadService;
    const events = yield* ProjectEvents;
    const diff = yield* DiffService;
    const ctx: DiffGitContext = {
      env: options.env ?? process.env,
      ...(options.gitTimeoutMs === undefined ? {} : { timeoutMs: options.gitTimeoutMs }),
    };
    const maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;

    const rootOf = (threadId: string) => threads.find(threadId).pipe(Effect.map((thread) => thread.workspace.path));

    /** Follow the worktree from now on (agent edits → `git.changed`); a failure here is only logged. */
    const follow = (threadId: string) =>
      diff
        .watch(threadId)
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("files.watch.failed").pipe(Effect.annotateLogs({ threadId, tag: error._tag })),
          ),
        );

    /** Which of `paths` (dirs end in `/`) `.gitignore` ignores, in batches. */
    const ignoredAmong = async (root: string, paths: ReadonlyArray<string>) => {
      const ignored = new Set<string>();
      for (let start = 0; start < paths.length; start += CHECK_IGNORE_BATCH) {
        for (const path of await ignoredPaths(ctx, root, paths.slice(start, start + CHECK_IGNORE_BATCH))) {
          ignored.add(path);
        }
      }
      return ignored;
    };

    const tree: FilesServiceShape["tree"] = (input) =>
      Effect.gen(function* () {
        const root = yield* rootOf(input.threadId);
        const dir = input.dir ?? "";
        const showIgnored = input.showIgnored === true;
        const entries = yield* readIo(dir, async () => {
          const resolved = await resolveInside(root, dir, { allowRoot: true });
          const info = await stat(resolved.target);
          if (!info.isDirectory()) throw new InvalidPath({ path: dir });
          const dirents: Dirent[] = await readdir(resolved.target, { withFileTypes: true });
          const prefix = resolved.relative === "" ? "" : `${resolved.relative}/`;
          const listed: FileEntry[] = [];
          for (const dirent of dirents) {
            if (NEVER.has(dirent.name.toLowerCase())) continue;
            let kind: FileEntry["kind"] | undefined;
            if (dirent.isDirectory()) kind = "dir";
            else if (dirent.isFile()) kind = "file";
            else if (dirent.isSymbolicLink()) {
              // Follow the link for its kind; a broken one is left out.
              const target = await statOrNull(join(resolved.target, dirent.name)).catch(() => null);
              kind = target === null ? undefined : target.isDirectory() ? "dir" : target.isFile() ? "file" : undefined;
            }
            if (kind === undefined) continue;
            listed.push({ name: dirent.name, path: `${prefix}${dirent.name}`, kind });
          }
          // Everything under an ignored folder is ignored too.
          const parentIgnored =
            resolved.relative !== "" &&
            (resolved.relative.split("/").some((segment) => ALWAYS_IGNORED.has(segment)) ||
              (await ignoredAmong(root, [`${resolved.relative}/`])).size > 0);
          const queried = listed.map((entry) => (entry.kind === "dir" ? `${entry.path}/` : entry.path));
          const ignored = parentIgnored ? new Set<string>() : await ignoredAmong(root, queried);
          const result: FileEntry[] = [];
          for (const entry of listed) {
            const isIgnored =
              parentIgnored ||
              (entry.kind === "dir" && ALWAYS_IGNORED.has(entry.name)) ||
              ignored.has(entry.path) ||
              ignored.has(`${entry.path}/`);
            if (isIgnored && !showIgnored) continue;
            result.push(isIgnored ? { ...entry, ignored: true } : entry);
          }
          return { dir: resolved.relative, entries: result.sort(byName) } satisfies FilesTreeResult;
        });
        yield* follow(input.threadId);
        return entries;
      }).pipe(Effect.withSpan("FilesService.tree"));

    const read: FilesServiceShape["read"] = (input) =>
      Effect.gen(function* () {
        const root = yield* rootOf(input.threadId);
        const content = yield* readIo(input.path, async () => {
          const resolved = await resolveInside(root, input.path);
          const info = await stat(resolved.target);
          if (!info.isFile()) throw new InvalidPath({ path: input.path });
          const meta = { path: resolved.relative, size: info.size, mtime: info.mtimeMs };
          if (info.size > maxReadBytes) return { ...meta, kind: "tooLarge" } satisfies FileContent;
          const decoded = decodeText(await readFile(resolved.target));
          if (decoded.kind === "binary") return { ...meta, kind: "binary" } satisfies FileContent;
          return {
            ...meta,
            kind: "text",
            content: decoded.content,
            encoding: decoded.encoding,
            eol: decoded.eol,
          } satisfies FileContent;
        });
        yield* follow(input.threadId);
        return content;
      }).pipe(Effect.withSpan("FilesService.read"));

    const write: FilesServiceShape["write"] = (input) =>
      Effect.gen(function* () {
        const root = yield* rootOf(input.threadId);
        const written = yield* io(input.path, async () => {
          const resolved = await resolveInside(root, input.path);
          const current = await statOrNull(resolved.target);
          if (current !== null && !current.isFile()) throw new InvalidPath({ path: input.path });
          if (input.expectedMtime !== undefined && (current === null || current.mtimeMs !== input.expectedMtime)) {
            throw new FileConflict({ mtime: current?.mtimeMs ?? 0 });
          }
          let encoding = input.encoding;
          if (encoding === undefined && current !== null && current.size <= maxReadBytes) {
            const decoded = decodeText(await readFile(resolved.target));
            if (decoded.kind === "text") encoding = decoded.encoding;
          }
          const bytes = encodeText(input.content, encoding ?? "utf-8");
          await atomicWrite(resolved.target, bytes, current?.mode);
          const after = await stat(resolved.target);
          return { size: after.size, mtime: after.mtimeMs };
        });
        yield* Effect.logInfo("files.written").pipe(Effect.annotateLogs({ threadId: input.threadId }));
        yield* events.publishEphemeral("git.changed", { threadId: input.threadId });
        return written;
      }).pipe(Effect.withSpan("FilesService.write"));

    return FilesService.of({ tree, read, write });
  });

/** `FilesService` over the threads, the diff watcher and the live events. */
export const layer = (options: FilesServiceOptions = {}) => Layer.effect(FilesService, make(options));
