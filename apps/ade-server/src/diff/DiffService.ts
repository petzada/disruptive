/**
 * `diff.*` RPCs and the `git.changed` event (spec m1/05; docs/contracts/ade-rpc.md §Diff).
 *
 * - `diff.get`: the thread's worktree against the merge-base with `origin/<default>` (or `HEAD`),
 *   untracked files included (see `diffGit.ts`). It also starts watching the worktree.
 * - `diff.discardFile`: restores one file (and the old path of a rename) from `HEAD`, or deletes it
 *   when it is new. Paths are checked against the worktree first.
 * - `git.changed {threadId}` (ephemeral): from the worktree watcher (debounced; paths `.gitignore`
 *   ignores do not count), after `turn.finished`, after `git.shipIt` and after a discard.
 *
 * Watchers are lazy (the first `diff.get` of a thread), capped (`maxWatchers`, the least recently
 * used goes first), released when the thread is archived or removed, and all closed on shutdown.
 */
import { type DiffBase, type DiffResult, GitError, type NotFound, type Thread } from "@disruptive/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import type { Env } from "../git/runGit.ts";
import { mergeBase, refExists } from "../git/shipGit.ts";
import { ProjectEvents } from "../project/ProjectEvents.ts";
import { ThreadService } from "../thread/ThreadService.ts";
import {
  changedFiles,
  type DiffGitContext,
  discardPaths,
  EMPTY_TREE,
  gitDir,
  headCommit,
  ignoredPaths,
  insideWorktree,
} from "./diffGit.ts";
import { type WorktreeChange, watchWorktree } from "./worktreeWatcher.ts";

export const DEFAULT_DEBOUNCE_MS = 500;
/** One file's patch: 512 Ki characters (far more than the 5 thousand lines the screen must handle). */
export const DEFAULT_MAX_PATCH_CHARS = 512 * 1024;
/** All patches of one `diff.get`: 8 Mi characters. */
export const DEFAULT_MAX_TOTAL_PATCH_CHARS = 8 * 1024 * 1024;
export const DEFAULT_MAX_WATCHERS = 16;

export interface DiffServiceOptions {
  /** Environment of the git processes. Default `process.env`. */
  readonly env?: Env;
  readonly gitTimeoutMs?: number;
  /** Quiet time before `git.changed`. Default 500 ms. */
  readonly debounceMs?: number;
  readonly maxPatchChars?: number;
  readonly maxTotalPatchChars?: number;
  /** Worktrees watched at once. Default 16. */
  readonly maxWatchers?: number;
}

export interface DiffGetInput {
  readonly threadId: string;
  readonly base?: DiffBase;
  readonly path?: string;
  readonly patches?: boolean;
}

export interface DiffServiceShape {
  readonly get: (input: DiffGetInput) => Effect.Effect<DiffResult, NotFound | GitError>;
  readonly discardFile: (input: {
    readonly threadId: string;
    readonly path: string;
    readonly from?: string;
  }) => Effect.Effect<void, NotFound | GitError>;
  /** Starts watching the thread's worktree (no-op if it already is). */
  readonly watch: (threadId: string) => Effect.Effect<void, NotFound | GitError>;
  /** Stops watching the thread's worktree. */
  readonly release: (threadId: string) => Effect.Effect<void>;
  /** Threads being watched, least recently used first. */
  readonly watching: Effect.Effect<ReadonlyArray<string>>;
}

export class DiffService extends Context.Service<DiffService, DiffServiceShape>()("disruptive/ade/DiffService") {}

/** A git step as an Effect: `GitError` stays as it is, anything else becomes one. */
const gitRead = <A>(run: () => Promise<A>): Effect.Effect<A, GitError> =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      cause instanceof GitError
        ? cause
        : new GitError({ stderr: cause instanceof Error ? cause.message : String(cause) }),
  });

export const make = (options: DiffServiceOptions = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threads = yield* ThreadService;
    const events = yield* ProjectEvents;
    const context = yield* Effect.context<never>();
    const runFork = Effect.runForkWith(context);

    const ctx: DiffGitContext = {
      env: options.env ?? process.env,
      ...(options.gitTimeoutMs === undefined ? {} : { timeoutMs: options.gitTimeoutMs }),
    };
    const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    const maxWatchers = Math.max(1, options.maxWatchers ?? DEFAULT_MAX_WATCHERS);

    const changed = (threadId: string) => events.publishEphemeral("git.changed", { threadId });

    const threadOf = (threadId: string) => threads.get(threadId).pipe(Effect.map((detail) => detail.thread));

    /** The default branch the merge-base is taken with: the project's, else the thread's base. */
    const defaultBranchOf = (thread: Thread) =>
      sql<{ readonly default_branch: string | null }>`
        SELECT default_branch FROM projects WHERE id = ${thread.projectId}
      `.pipe(
        Effect.orDie,
        Effect.map((rows) => {
          const recorded = rows[0]?.default_branch ?? null;
          if (recorded !== null) return recorded;
          return thread.workspace.kind === "worktree" ? thread.workspace.baseRef.replace(/^origin\//, "") : null;
        }),
      );

    /** The commit to compare with, and the ref the merge-base came from. */
    const baseOf = (thread: Thread, base: DiffBase) =>
      Effect.gen(function* () {
        const cwd = thread.workspace.path;
        const head = yield* gitRead(() => headCommit(ctx, cwd));
        if (head === null) return { sha: EMPTY_TREE, ref: undefined };
        if (base === "head") return { sha: head, ref: undefined };
        const branch = yield* defaultBranchOf(thread);
        const candidates = [
          ...(branch === null ? [] : [`origin/${branch}`]),
          ...(thread.workspace.kind === "worktree" ? [thread.workspace.baseRef] : []),
        ];
        for (const ref of candidates) {
          if (yield* gitRead(() => refExists(ctx, cwd, ref))) {
            const sha = yield* gitRead(() => mergeBase(ctx, cwd, ref));
            return { sha, ref };
          }
        }
        // Nothing to measure against (no remote, no recorded base): the uncommitted changes.
        return { sha: head, ref: undefined };
      });

    // ---- watchers ----

    interface Watch {
      readonly root: string;
      readonly close: () => void;
    }
    /** Insertion order = least recently used first. */
    const watches = new Map<string, Watch>();

    const closeWatch = (threadId: string) => {
      const current = watches.get(threadId);
      if (current === undefined) return false;
      watches.delete(threadId);
      current.close();
      return true;
    };

    /** Emits `git.changed` for a batch, unless every path in it is ignored by `.gitignore`. */
    const onChange = (threadId: string, root: string, change: WorktreeChange) =>
      Effect.gen(function* () {
        if (!change.git && !change.overflow) {
          // A folder event (`build`) only matches a `build/` rule with the trailing slash.
          const queried = change.paths.flatMap((path) => [path, `${path}/`]);
          const ignored = yield* Effect.promise(() => ignoredPaths(ctx, root, queried));
          if (change.paths.every((path) => ignored.has(path) || ignored.has(`${path}/`))) return;
        }
        if (watches.get(threadId)?.root !== root) return;
        yield* changed(threadId);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("diff.watch.failed").pipe(Effect.annotateLogs({ threadId, cause: Cause.pretty(cause) })),
        ),
      );

    const watch: DiffServiceShape["watch"] = (threadId) =>
      Effect.gen(function* () {
        const existing = watches.get(threadId);
        if (existing !== undefined) {
          // Most recently used goes to the end.
          watches.delete(threadId);
          watches.set(threadId, existing);
          return;
        }
        const thread = yield* threadOf(threadId);
        if (thread.status === "archived") return;
        const root = thread.workspace.path;
        const dir = yield* gitRead(() => gitDir(ctx, root));
        if (watches.has(threadId)) return;
        const handle = yield* Effect.try({
          try: () =>
            watchWorktree({
              root,
              gitDir: dir,
              debounceMs,
              onChange: (change) => {
                runFork(onChange(threadId, root, change));
              },
              onError: (error) => {
                runFork(
                  Effect.logWarning("diff.watch.error").pipe(
                    Effect.annotateLogs({ threadId, error: error instanceof Error ? error.message : String(error) }),
                  ),
                );
              },
            }),
          catch: (cause) => new GitError({ stderr: cause instanceof Error ? cause.message : String(cause) }),
        });
        watches.set(threadId, { root, close: handle.close });
        while (watches.size > maxWatchers) {
          const oldest = watches.keys().next().value;
          if (oldest === undefined) break;
          closeWatch(oldest);
        }
      });

    const release: DiffServiceShape["release"] = (threadId) => Effect.sync(() => void closeWatch(threadId));

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const threadId of [...watches.keys()]) closeWatch(threadId);
      }),
    );

    // Turns and ships change the worktree too; archived and removed threads stop being watched.
    const subscription = yield* events.subscribe;
    yield* Stream.fromSubscription(subscription).pipe(
      Stream.runForEach((event) => {
        const payload = (event.payload ?? {}) as Record<string, unknown>;
        switch (event.type) {
          case "turn.finished":
            return typeof payload.threadId === "string" ? changed(payload.threadId) : Effect.void;
          case "git.progress":
            return payload.step === "done" && typeof payload.threadId === "string"
              ? changed(payload.threadId)
              : Effect.void;
          case "thread.updated": {
            const thread = payload.thread as Thread | undefined;
            return thread !== undefined && thread.status === "archived" ? release(thread.id) : Effect.void;
          }
          case "thread.removed":
          case "thread.deleted":
            return typeof payload.id === "string" ? release(payload.id) : Effect.void;
          default:
            return Effect.void;
        }
      }),
      Effect.forkScoped,
    );

    // ---- diff.get / diff.discardFile ----

    const get: DiffServiceShape["get"] = (input) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(input.threadId);
        const cwd = thread.workspace.path;
        const base = input.base ?? "merge-base";
        const resolved = yield* baseOf(thread, base);
        const files = yield* gitRead(() =>
          changedFiles(ctx, cwd, resolved.sha, {
            ...(input.path === undefined ? {} : { path: input.path }),
            patches: input.patches === true,
            maxPatchChars: options.maxPatchChars ?? DEFAULT_MAX_PATCH_CHARS,
            maxTotalPatchChars: options.maxTotalPatchChars ?? DEFAULT_MAX_TOTAL_PATCH_CHARS,
          }),
        );
        // The screen is open: follow the worktree from now on. A failure here does not fail the diff.
        yield* watch(input.threadId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("diff.watch.failed").pipe(
              Effect.annotateLogs({ threadId: input.threadId, tag: error._tag }),
            ),
          ),
        );
        return {
          base,
          baseSha: resolved.sha,
          ...(resolved.ref === undefined ? {} : { baseRef: resolved.ref }),
          files,
        } satisfies DiffResult;
      }).pipe(Effect.withSpan("DiffService.get"));

    const discardFile: DiffServiceShape["discardFile"] = (input) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(input.threadId);
        const cwd = thread.workspace.path;
        const targets = [input.path, ...(input.from === undefined || input.from === "" ? [] : [input.from])];
        const checked = yield* gitRead(() =>
          Promise.all(targets.map(async (path) => ({ path, absolute: await insideWorktree(cwd, path) }))),
        );
        yield* gitRead(() => discardPaths(ctx, cwd, checked));
        yield* Effect.logInfo("diff.discarded").pipe(Effect.annotateLogs({ threadId: input.threadId }));
        yield* changed(input.threadId);
      }).pipe(Effect.withSpan("DiffService.discardFile"));

    return DiffService.of({
      get,
      discardFile,
      watch,
      release,
      watching: Effect.sync(() => [...watches.keys()]),
    });
  });

/** `DiffService` over the threads, the live events and the database. */
export const layer = (options: DiffServiceOptions = {}) => Layer.effect(DiffService, make(options));
