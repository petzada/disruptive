/**
 * `workspace.searchFiles` (spec m1/04 §Composer, `@`; docs/contracts/ade-rpc.md §Composer).
 *
 * One index per root (the thread's worktree, or the project folder before the thread exists), made on
 * the first search and reused: fff (`fffEngine.ts`) when it loads, else the git fallback
 * (`searchIndex.ts`). The first search of a root waits for the scan (up to `readyWaitMs`); the next
 * ones are answered from memory. Indexes are capped (`maxIndexes`, the least recently used goes
 * first), released when their thread is archived or removed, and all closed on shutdown.
 */
import { resolve } from "node:path";

import { NotFound, type Thread, WORKSPACE_SEARCH_MAX, type WorkspaceEntry } from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type { Env } from "../git/runGit.ts";
import { ProjectEvents } from "../project/ProjectEvents.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ThreadService } from "../thread/ThreadService.ts";
import { createFffIndex, type FffModule, loadFff } from "./fffEngine.ts";
import { createGitIndex, type SearchIndex } from "./searchIndex.ts";

export const DEFAULT_MAX_INDEXES = 8;
/** How long a search waits for the first scan of its root before answering with what there is. */
export const DEFAULT_READY_WAIT_MS = 5_000;

export interface WorkspaceSearchOptions {
  /** `auto` (default): fff, else git. `git` forces the fallback (tests, and a way out if fff misbehaves). */
  readonly engine?: "auto" | "git";
  /** Environment of the git processes of the fallback. Default `process.env`. */
  readonly env?: Env;
  /** Indexes kept at once. Default 8. */
  readonly maxIndexes?: number;
  readonly readyWaitMs?: number;
  /** Replaces the fff loader (tests: a loader that throws). */
  readonly loadFff?: () => FffModule;
}

export interface WorkspaceSearchInput {
  readonly threadId?: string;
  readonly projectId?: string;
  readonly query: string;
  readonly limit?: number;
}

export interface WorkspaceSearchShape {
  readonly search: (input: WorkspaceSearchInput) => Effect.Effect<ReadonlyArray<WorkspaceEntry>, NotFound>;
  /** Drops the index of the thread's root (no-op without one). */
  readonly release: (threadId: string) => Effect.Effect<void>;
  /** Roots with an index, least recently used first, and the engine of each. */
  readonly indexes: Effect.Effect<ReadonlyArray<{ readonly root: string; readonly engine: "fff" | "git" }>>;
}

export class WorkspaceSearch extends Context.Service<WorkspaceSearch, WorkspaceSearchShape>()(
  "disruptive/ade/WorkspaceSearch",
) {}

/** `limit` between 1 and 50; anything else (or nothing) is 50. */
export const clampLimit = (limit: number | undefined): number =>
  limit === undefined || !Number.isFinite(limit)
    ? WORKSPACE_SEARCH_MAX
    : Math.min(WORKSPACE_SEARCH_MAX, Math.max(1, Math.floor(limit)));

/** Same folder, same key (Windows paths are case-insensitive). */
const keyOf = (root: string) => {
  const absolute = resolve(root);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
};

export const make = (options: WorkspaceSearchOptions = {}) =>
  Effect.gen(function* () {
    const threads = yield* ThreadService;
    const projects = yield* ProjectService;
    const events = yield* ProjectEvents;
    const env = options.env ?? process.env;
    const maxIndexes = Math.max(1, options.maxIndexes ?? DEFAULT_MAX_INDEXES);
    const readyWaitMs = options.readyWaitMs ?? DEFAULT_READY_WAIT_MS;

    // fff loads once per server; a failure is logged once and every root uses the fallback.
    let fff: FffModule | undefined;
    let fffTried = options.engine === "git";
    const fffModule = Effect.gen(function* () {
      if (!fffTried) {
        fffTried = true;
        try {
          fff = (options.loadFff ?? loadFff)();
        } catch (error) {
          yield* Effect.logWarning("workspace search: fff did not load, using git ls-files", {
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return fff;
    });

    /** Insertion order is recency order: a used index is moved to the end. */
    const indexes = new Map<string, { readonly root: string; readonly index: SearchIndex }>();
    /** Root key of each thread that searched, to release it with the thread. */
    const threadRoots = new Map<string, string>();

    const drop = (key: string) => {
      const entry = indexes.get(key);
      if (entry === undefined) return;
      indexes.delete(key);
      entry.index.dispose();
    };

    const indexOf = (root: string) =>
      Effect.gen(function* () {
        const key = keyOf(root);
        const existing = indexes.get(key);
        if (existing !== undefined) {
          indexes.delete(key);
          indexes.set(key, existing);
          return existing.index;
        }
        const module = yield* fffModule;
        let index: SearchIndex | undefined;
        if (module !== undefined) {
          try {
            index = createFffIndex(module, root);
          } catch (error) {
            yield* Effect.logWarning("workspace search: fff index failed, using git ls-files", {
              reason: error instanceof Error ? error.message : String(error),
            });
          }
        }
        index ??= createGitIndex(root, env);
        indexes.set(key, { root, index });
        while (indexes.size > maxIndexes) {
          const oldest = indexes.keys().next().value;
          if (oldest === undefined) break;
          drop(oldest);
        }
        return index;
      });

    const rootOf = (input: WorkspaceSearchInput) =>
      Effect.gen(function* () {
        if (input.threadId !== undefined) {
          const detail = yield* threads.get(input.threadId);
          return detail.thread.workspace.path;
        }
        if (input.projectId !== undefined) {
          const project = (yield* projects.list).find((item) => item.id === input.projectId);
          if (project !== undefined) return project.path;
        }
        return yield* new NotFound();
      });

    const search: WorkspaceSearchShape["search"] = (input) =>
      Effect.gen(function* () {
        const root = yield* rootOf(input);
        if (input.threadId !== undefined) threadRoots.set(input.threadId, keyOf(root));
        const index = yield* indexOf(root);
        yield* Effect.promise(() =>
          Promise.race([index.ready, new Promise<void>((done) => setTimeout(done, readyWaitMs))]),
        );
        const limit = clampLimit(input.limit);
        try {
          return index.search(input.query, limit);
        } catch (error) {
          yield* Effect.logWarning("workspace search failed", {
            engine: index.engine,
            reason: error instanceof Error ? error.message : String(error),
          });
          return [];
        }
      });

    const release: WorkspaceSearchShape["release"] = (threadId) =>
      Effect.sync(() => {
        const key = threadRoots.get(threadId);
        threadRoots.delete(threadId);
        if (key !== undefined) drop(key);
      });

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const key of [...indexes.keys()]) drop(key);
        threadRoots.clear();
      }),
    );

    // Archived and removed threads give their index back.
    const subscription = yield* events.subscribe;
    yield* Stream.fromSubscription(subscription).pipe(
      Stream.runForEach((event) => {
        const payload = (event.payload ?? {}) as Record<string, unknown>;
        switch (event.type) {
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

    return WorkspaceSearch.of({
      search,
      release,
      indexes: Effect.sync(() =>
        [...indexes.values()].map((entry) => ({ root: entry.root, engine: entry.index.engine })),
      ),
    });
  });

export const layer = (options: WorkspaceSearchOptions = {}) => Layer.effect(WorkspaceSearch, make(options));
