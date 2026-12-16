/**
 * Life cycle of a thread (issue 1.2.3, spec m1/02 §Ciclo de vida, ADR 0003 §Thread = worktree):
 * archive, reopen, the automatic cleanup after a merge, and the sweep of orphan worktrees.
 *
 * - **Archive** (`thread.archive`): ends the agent session (a running turn ends `interrupted`), cancels
 *   the worktree setup (`WorktreeSetup.cancel`) and closes the terminals opened in the worktree; with
 *   `removeWorktree`, removes the worktree (`git/worktreeRemoval.ts`), only with `git status` clean
 *   unless `force` ("Remover mesmo assim"). The branch `dsr/<slug>` always stays, so no commit is lost.
 *   The thread becomes `archived` (it leaves the sidebar; `thread.list` with `includeArchived` has it).
 *   A worktree kept on purpose is marked `kept`, and the sweep leaves it alone. A `folder` thread is
 *   archived without touching the folder.
 * - **Reopen** (`thread.unarchive`, or a message sent to an archived thread): recreates the worktree
 *   from the local branch, else from `origin/dsr/<slug>`, runs its setup again, and the agent resumes
 *   the saved `providerSessionId` on the next message (the orchestrator opens a new session with it).
 *   A message sent while archived is held until the setup ends, like the first message of a thread.
 * - **Cleanup after a merge** (`onPrMerged`, also called by the sweep): for a thread with a worktree,
 *   no turn and no setup running, whose PR was merged (or whose branch is already in
 *   `origin/<default>`): with `git status` clean and no commit outside the remote (or outside the
 *   merged PR head, for squash merges), removes the worktree, deletes the local branch, adds the
 *   marker `worktree-removed` and archives the thread. Otherwise marks the thread `cleanup: "notified"`
 *   (the UI shows the card "PR mergeada; há mudanças locais", with "Remover" and "Manter") and sends
 *   an ephemeral `notification`, once.
 * - **Sweep** (every 10 minutes, at start and on `thread.cleanup`, which the UI calls when the window
 *   gains focus): the cleanup above for merged threads, then the orphan worktrees: a folder of the
 *   worktrees folder that no open thread uses (no thread, or an archived thread that did not keep it),
 *   is removed when it is a clean linked worktree, older than 15 minutes (a thread being created has
 *   its worktree before its row). Never anything outside the worktrees folder, never with changes.
 *
 * Contract for the PR watcher (1.7.3): `onPrMerged(threadId, { headSha })` from this module, through
 * the `ThreadLifecycle` service; `server.ts` hands it to `PrWatcher` as its `onPrMerged` hook
 * (`onPrMergedHook`). `headSha` is the head commit of the merged PR (GitHub `head.sha`); without it,
 * the one saved by the PR watch (`pr_watch.status.headSha`) is used.
 * Port: T3 Code (v0.1.15) `vcs/worktreeRemoval.ts` and the idea of `ThreadSettlementService.ts`.
 */
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { GitError, type NotFound, type Part, type Thread, WorktreeDirty } from "@disruptive/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { defaultDataDir } from "../config.ts";
import type { Env } from "../git/runGit.ts";
import { GitCommandFailed, type GitContext, repositoryRoot } from "../git/worktree.ts";
import {
  branchExists,
  branchTipTime,
  commitsOnlyLocal,
  deleteBranch,
  fetchOrigin,
  isAncestor,
  isInside,
  isWorktreeClean,
  looksLikeLinkedWorktree,
  originDefaultRef,
  pruneWorktrees,
  recreateWorktree,
  refExists,
  removeWorktree,
  samePath,
  WorktreeHasChanges,
} from "../git/worktreeRemoval.ts";
import { Orchestrator } from "../orchestration/Orchestrator.ts";
import { ProjectEvents } from "../project/ProjectEvents.ts";
import * as SettingsService from "../settings/Settings.ts";
import { TerminalManager } from "../terminal/TerminalManager.ts";
import { WorktreeSetup } from "../worktreeSetup/WorktreeSetup.ts";
import { ThreadService } from "./ThreadService.ts";

/** Sweep period: 10 minutes (spec m1/02 §Ciclo de vida). */
export const DEFAULT_SWEEP_INTERVAL_MS = 10 * 60_000;
/** An orphan folder younger than this is left alone (its thread may be being created). */
export const DEFAULT_ORPHAN_MIN_AGE_MS = 15 * 60_000;

export interface ThreadLifecycleOptions {
  /** The worktrees folder (the same as `ThreadService`). Default `%LOCALAPPDATA%\disruptive\worktrees`. */
  readonly worktreesDir?: string;
  /** Environment of the git processes. Default `process.env`. */
  readonly env?: Env;
  readonly gitTimeoutMs?: number;
  readonly fetchTimeoutMs?: number;
  /** The automatic cleanup after a merge. Default on; off, `onPrMerged` and the sweep only skip. */
  readonly autoCleanup?: boolean;
  /** Period of the sweep. Default 10 min; `0` turns the timer off (the sweep still runs on demand). */
  readonly sweepIntervalMs?: number;
  /** Runs a sweep right after the start. Default true. */
  readonly sweepOnStart?: boolean;
  /** Minimum age of an orphan folder before the sweep removes it. Default 15 min. */
  readonly orphanMinAgeMs?: number;
}

/**
 * What `onPrMerged` did: `archived` (worktree and branch removed), `notified` (the card was added now),
 * `kept` (local changes, and the card was already shown or the user chose "Manter"), `skipped` (not a
 * worktree thread, archived, busy, cleanup off), `failed` (git failed; logged, retried by the sweep).
 */
export type PrMergedOutcome = "archived" | "notified" | "kept" | "skipped" | "failed";

export interface SweepResult {
  readonly archived: number;
  readonly notified: number;
  readonly orphans: number;
}

export interface ThreadLifecycleShape {
  /** `thread.archive`. `WorktreeDirty`: changes and no `force` (nothing was stopped or removed). */
  readonly archive: (input: {
    readonly id: string;
    readonly removeWorktree: boolean;
    readonly force?: boolean;
  }) => Effect.Effect<Thread, NotFound | WorktreeDirty | GitError>;
  /**
   * `thread.unarchive`. With `pending`, a message to send once the thread is ready: when the setup runs,
   * it is held and sent after it (`held: true`); otherwise the caller sends it (`held: false`).
   */
  readonly unarchive: (input: {
    readonly id: string;
    readonly pending?: ReadonlyArray<Part>;
  }) => Effect.Effect<{ readonly thread: Thread; readonly held: boolean }, NotFound | GitError>;
  /** "Manter" on the card: the cleanup leaves this worktree alone. */
  readonly keepWorktree: (id: string) => Effect.Effect<Thread, NotFound>;
  /** The PR of the thread was merged (1.7.3 calls it). Never fails. */
  readonly onPrMerged: (threadId: string, options?: { readonly headSha?: string }) => Effect.Effect<PrMergedOutcome>;
  /** One sweep now (merged threads, then orphan worktrees). Never fails; one sweep at a time. */
  readonly sweep: Effect.Effect<SweepResult>;
}

export class ThreadLifecycle extends Context.Service<ThreadLifecycle, ThreadLifecycleShape>()(
  "disruptive/ade/ThreadLifecycle",
) {}

interface WorktreeThreadRow {
  readonly id: string;
  readonly status: string;
  readonly workspace: string;
  readonly pr: string | null;
  readonly setup: string | null;
  readonly cleanup: string | null;
  readonly created_at: string;
  readonly project_path: string | null;
}

const gitMessage = (cause: unknown) =>
  cause instanceof GitCommandFailed ? cause.stderr : cause instanceof Error ? cause.message : String(cause);

export const make = (options: ThreadLifecycleOptions = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threads = yield* ThreadService;
    const orchestrator = yield* Orchestrator;
    const setup = yield* WorktreeSetup;
    const terminals = yield* TerminalManager;
    const events = yield* ProjectEvents;
    const scope = yield* Effect.scope;

    const worktreesDir = options.worktreesDir ?? join(defaultDataDir(), "worktrees");
    // The worktrees folder can change in Ajustes (1.8.2): new worktrees go to the new one, and the ones
    // already in the old (default) folder are still removed and swept from there.
    const settings = yield* SettingsService.optional;
    const worktreeRoots = (): ReadonlyArray<string> => {
      const configured = settings?.current().worktreesDir;
      return configured == null || samePath(configured, worktreesDir) ? [worktreesDir] : [configured, worktreesDir];
    };
    const rootOf = (path: string) => worktreeRoots().find((root) => isInside(root, path)) ?? worktreesDir;
    const gitCtx: GitContext = {
      env: options.env ?? process.env,
      ...(options.gitTimeoutMs === undefined ? {} : { timeoutMs: options.gitTimeoutMs }),
      ...(options.fetchTimeoutMs === undefined ? {} : { fetchTimeoutMs: options.fetchTimeoutMs }),
    };
    const autoCleanup = options.autoCleanup ?? true;
    const orphanMinAgeMs = options.orphanMinAgeMs ?? DEFAULT_ORPHAN_MIN_AGE_MS;

    /** One life-cycle change per thread at a time (archive, reopen, cleanup). */
    const locks = new Map<string, Semaphore.Semaphore>();
    const withThreadLock = <A, E, R>(id: string, effect: Effect.Effect<A, E, R>) => {
      let lock = locks.get(id);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(id, lock);
      }
      return lock.withPermits(1)(effect);
    };
    const sweepLock = yield* Semaphore.make(1);

    const git = <A>(run: () => Promise<A>) =>
      Effect.tryPromise({ try: run, catch: (cause) => new GitError({ stderr: gitMessage(cause) }) });

    /** Main checkout of the thread's project, or `null` (project gone, not a repository any more). */
    const repoRootOf = (thread: Thread) =>
      Effect.gen(function* () {
        const rows = yield* sql<{
          readonly path: string;
        }>`SELECT path FROM projects WHERE id = ${thread.projectId}`.pipe(Effect.orDie);
        const path = rows[0]?.path;
        if (path === undefined || !existsSync(path)) return null;
        return yield* git(() => repositoryRoot(gitCtx, path)).pipe(Effect.catch(() => Effect.succeed(null)));
      });

    /** Ends the agent session (interrupting a turn), the setup, and the terminals inside the worktree. */
    const stopThread = (thread: Thread) =>
      Effect.gen(function* () {
        yield* orchestrator.release(thread.id);
        yield* setup.cancel(thread.id);
        if (thread.workspace.kind !== "worktree") return;
        const path = thread.workspace.path;
        const open = yield* terminals.list;
        for (const terminal of open) {
          if (!samePath(terminal.cwd, path) && !isInside(path, terminal.cwd)) continue;
          yield* terminals.close(terminal.id).pipe(Effect.catch(() => Effect.void));
        }
      });

    /** Removes the worktree of a thread. `WorktreeDirty` when it has changes and `force` is off. */
    const removeThreadWorktree = (thread: Thread, root: string | null, force: boolean) =>
      Effect.tryPromise({
        try: () =>
          removeWorktree(gitCtx, {
            root,
            path: thread.workspace.path,
            force,
            allowedRoot: rootOf(thread.workspace.path),
          }),
        catch: (cause) =>
          cause instanceof WorktreeHasChanges ? new WorktreeDirty() : new GitError({ stderr: gitMessage(cause) }),
      });

    const marker = (id: string, kind: "worktree-removed") =>
      threads.addSystemPart(id, { type: "marker", kind }).pipe(Effect.catch(() => Effect.void));

    const archive: ThreadLifecycleShape["archive"] = (input) =>
      withThreadLock(
        input.id,
        Effect.gen(function* () {
          const thread = yield* threads.find(input.id);
          const workspace = thread.workspace;
          const remove = workspace.kind === "worktree" && input.removeWorktree;
          const force = input.force ?? false;
          const exists = existsSync(workspace.path);
          if (thread.status === "archived" && !(remove && exists)) return thread;
          // Changes and no "Remover mesmo assim": refused before anything stops.
          if (remove && exists && !force) {
            const clean = yield* git(() => isWorktreeClean(gitCtx, workspace.path));
            if (!clean) return yield* Effect.fail(new WorktreeDirty());
          }
          yield* stopThread(thread);
          if (remove) {
            const root = yield* repoRootOf(thread);
            yield* removeThreadWorktree(thread, root, force);
            yield* marker(thread.id, "worktree-removed");
          }
          const archived = yield* threads.markArchived(thread.id, {
            reason: "manual",
            worktreeRemoved: remove,
            keep: workspace.kind === "worktree" && !remove,
          });
          yield* Effect.logInfo("thread.archived").pipe(
            Effect.annotateLogs({ threadId: thread.id, worktreeRemoved: remove, force }),
          );
          return archived;
        }),
      ).pipe(Effect.withSpan("ThreadLifecycle.archive"));

    const unarchive: ThreadLifecycleShape["unarchive"] = (input) =>
      withThreadLock(
        input.id,
        Effect.gen(function* () {
          const thread = yield* threads.find(input.id);
          if (thread.status !== "archived") return { thread, held: false };
          const workspace = thread.workspace;
          let recreated = false;
          if (workspace.kind === "worktree" && !looksLikeLinkedWorktree(workspace.path)) {
            const root = yield* repoRootOf(thread);
            if (root === null) {
              return yield* Effect.fail(new GitError({ stderr: "the project is no longer a git repository" }));
            }
            yield* git(() => mkdir(dirname(workspace.path), { recursive: true }));
            yield* git(() => recreateWorktree(gitCtx, { root, branch: workspace.branch, path: workspace.path }));
            recreated = true;
          }
          const reopened = yield* threads.markUnarchived(thread.id);
          yield* Effect.logInfo("thread.unarchived").pipe(Effect.annotateLogs({ threadId: thread.id, recreated }));
          // A new worktree has no dependencies yet; a setup cancelled by the archiving runs again.
          const needsSetup = workspace.kind === "worktree" && (recreated || reopened.setup?.status === "failed");
          if (!needsSetup) return { thread: reopened, held: false };
          const held = input.pending !== undefined && input.pending.length > 0;
          if (held) {
            yield* threads.updateSetup(thread.id, { setup: reopened.setup ?? null, pending: input.pending ?? null });
          }
          const after = yield* setup.rerun(thread.id).pipe(Effect.catchTag("Busy", () => threads.find(thread.id)));
          return { thread: after, held };
        }),
      ).pipe(Effect.withSpan("ThreadLifecycle.unarchive"));

    const keepWorktree: ThreadLifecycleShape["keepWorktree"] = (id) =>
      withThreadLock(
        id,
        Effect.gen(function* () {
          return yield* threads.setCleanup(id, "kept");
        }),
      );

    /** `headSha` of the PR as the PR watch last read it, if any. */
    const watchedHeadSha = (threadId: string) =>
      sql<{ readonly head: string | null }>`
        SELECT json_extract(status, '$.headSha') AS head FROM pr_watch WHERE thread_id = ${threadId}
      `.pipe(
        Effect.map((rows) => rows[0]?.head ?? undefined),
        Effect.catch(() => Effect.succeed(undefined)),
      );

    /** The cleanup of one merged thread, under its lock. */
    const settleMerged = (threadId: string, headSha: string | undefined) =>
      Effect.gen(function* () {
        const found = yield* Effect.result(threads.find(threadId));
        if (found._tag === "Failure") return "skipped" as const;
        const thread = found.success;
        const workspace = thread.workspace;
        if (!autoCleanup || workspace.kind !== "worktree" || thread.status === "archived") return "skipped" as const;
        // Never under a running turn, a pending approval or a running setup.
        if (thread.status === "running" || thread.status === "waiting" || thread.setup?.status === "running") {
          return "skipped" as const;
        }
        const cleanup = yield* threads.cleanupOf(threadId);
        if (cleanup === "kept") return "kept" as const;
        const root = yield* repoRootOf(thread);
        if (root === null) return "skipped" as const;

        // Without the head from the caller, the last one the PR watch read (1.7.3, `pr_watch.status`).
        const head = headSha ?? (yield* watchedHeadSha(threadId));
        const exists = existsSync(workspace.path);
        const clean = exists ? yield* git(() => isWorktreeClean(gitCtx, workspace.path)) : true;
        const hasBranch = yield* git(() => branchExists(gitCtx, root, workspace.branch));
        const onlyLocal = hasBranch ? yield* git(() => commitsOnlyLocal(gitCtx, root, workspace.branch, head)) : 0;

        if (clean && onlyLocal === 0) {
          yield* stopThread(thread);
          const removed = yield* Effect.result(removeThreadWorktree(thread, root, false));
          // Something changed meanwhile: it becomes the card below.
          if (removed._tag === "Success") {
            // An explicit PR merge authorizes worktree cleanup only.
            const [policy] = yield* sql<{ keep_local_branch: number; review_pr_number: number | null }>`
              SELECT keep_local_branch,review_pr_number FROM threads WHERE id = ${threadId}
            `.pipe(Effect.orDie);
            if (hasBranch && policy?.keep_local_branch === 0 && policy.review_pr_number === null)
              yield* git(() => deleteBranch(gitCtx, root, workspace.branch));
            yield* marker(thread.id, "worktree-removed");
            yield* threads.markArchived(thread.id, { reason: "merged", worktreeRemoved: true, keep: false });
            yield* Effect.logInfo("thread.cleanup.archived").pipe(Effect.annotateLogs({ threadId }));
            return "archived" as const;
          }
          if (removed.failure._tag !== "WorktreeDirty") return yield* Effect.fail(removed.failure);
        }

        if (cleanup === "notified") return "kept" as const;
        yield* threads.setCleanup(threadId, "notified");
        yield* events.publishEphemeral("notification", {
          level: "warning",
          titleKey: "notifications.prMergedWithChanges.title",
          bodyKey: "notifications.prMergedWithChanges.body",
          vars: { title: thread.title, files: clean ? 0 : 1, commits: Number.isFinite(onlyLocal) ? onlyLocal : 0 },
          threadId,
        });
        yield* Effect.logInfo("thread.cleanup.notified").pipe(Effect.annotateLogs({ threadId, clean, onlyLocal }));
        return "notified" as const;
      });

    const onPrMerged: ThreadLifecycleShape["onPrMerged"] = (threadId, mergedOptions) =>
      withThreadLock(threadId, settleMerged(threadId, mergedOptions?.headSha)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("thread.cleanup.failed").pipe(
            Effect.annotateLogs({ threadId, cause: Cause.pretty(cause) }),
            Effect.as("failed" as const),
          ),
        ),
        Effect.withSpan("ThreadLifecycle.onPrMerged"),
      );

    /**
     * The branch of the thread is already in `origin/<default>` and has work of its own: it was pushed
     * (or has a PR), and its tip was committed after the thread was created (a fresh branch is trivially
     * "contained" in its own base).
     */
    const branchMerged = (row: WorktreeThreadRow, root: string, defaultRef: string, branch: string) =>
      git(async () => {
        if (!(await branchExists(gitCtx, root, branch))) return false;
        if (!(await isAncestor(gitCtx, root, `refs/heads/${branch}`, defaultRef))) return false;
        const pushed = row.pr !== null || (await refExists(gitCtx, root, `refs/remotes/origin/${branch}`));
        if (!pushed) return false;
        const tip = await branchTipTime(gitCtx, root, branch);
        return tip !== null && tip * 1000 > Date.parse(row.created_at);
      });

    const sweepMerged = Effect.gen(function* () {
      let archived = 0;
      let notified = 0;
      if (!autoCleanup) return { archived, notified };
      const rows = yield* sql<WorktreeThreadRow>`
        SELECT t.id, t.status, t.workspace, t.pr, t.setup, t.cleanup, t.created_at, p.path AS project_path
        FROM threads t LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.status NOT IN ('archived', 'running', 'waiting')
          AND json_extract(t.workspace, '$.kind') = 'worktree'
          AND (t.cleanup IS NULL OR t.cleanup != 'kept')
      `.pipe(Effect.orDie);
      /** Per project folder: the repository root and `origin/<default>` after a fetch. */
      const repos = new Map<string, { readonly root: string; readonly defaultRef: string | null } | null>();
      for (const row of rows) {
        const pr = row.pr === null ? null : (JSON.parse(row.pr) as { readonly state?: string });
        const prMerged = pr?.state?.toLowerCase() === "merged";
        let merged = prMerged;
        if (!merged && row.project_path !== null) {
          let repo = repos.get(row.project_path);
          if (repo === undefined) {
            const path = row.project_path;
            repo = yield* git(async () => {
              if (!existsSync(path)) return null;
              const root = await repositoryRoot(gitCtx, path);
              if (root === null) return null;
              await fetchOrigin(gitCtx, root);
              return { root, defaultRef: await originDefaultRef(gitCtx, root) };
            }).pipe(Effect.catch(() => Effect.succeed(null)));
            repos.set(path, repo);
          }
          const workspace = JSON.parse(row.workspace) as { readonly branch?: string };
          if (repo !== null && repo.defaultRef !== null && workspace.branch !== undefined) {
            merged = yield* branchMerged(row, repo.root, repo.defaultRef, workspace.branch).pipe(
              Effect.catch(() => Effect.succeed(false)),
            );
          }
        }
        if (!merged) continue;
        const outcome = yield* onPrMerged(row.id);
        if (outcome === "archived") archived += 1;
        if (outcome === "notified") notified += 1;
      }
      return { archived, notified };
    });

    /** Orphan worktree folders: `<worktrees>/<repo>/<slug>` that no open thread uses. */
    const sweepOrphans = Effect.gen(function* () {
      if (!worktreeRoots().some((root) => existsSync(root))) return 0;
      const rows = yield* sql<{ readonly status: string; readonly workspace: string; readonly cleanup: string | null }>`
        SELECT status, workspace, cleanup FROM threads WHERE json_extract(workspace, '$.kind') = 'worktree'
      `.pipe(Effect.orDie);
      const used = rows.map((row) => ({
        path: (JSON.parse(row.workspace) as { readonly path: string }).path,
        keep: row.status !== "archived" || row.cleanup === "kept",
      }));
      const now = yield* Clock.currentTimeMillis;
      const candidates: Array<string> = [];
      const dirsOf = (dir: string) => {
        try {
          return readdirSync(dir)
            .map((name) => join(dir, name))
            .filter((path) => {
              const info = lstatSync(path);
              return info.isDirectory() && !info.isSymbolicLink();
            });
        } catch {
          return [];
        }
      };
      const repoDirs = worktreeRoots().flatMap((root) => (existsSync(root) ? dirsOf(root) : []));
      for (const repoDir of repoDirs) {
        for (const path of dirsOf(repoDir)) {
          const owner = used.find((entry) => samePath(entry.path, path));
          if (owner?.keep === true) continue;
          if (!looksLikeLinkedWorktree(path)) continue;
          let age = 0;
          try {
            age = now - statSync(join(path, ".git")).mtimeMs;
          } catch {
            continue;
          }
          if (age < orphanMinAgeMs) continue;
          candidates.push(path);
        }
      }
      let removed = 0;
      for (const path of candidates) {
        const result = yield* Effect.result(
          git(() => removeWorktree(gitCtx, { root: null, path, force: false, allowedRoot: rootOf(path) })),
        );
        if (result._tag === "Success") {
          removed += 1;
          yield* Effect.logInfo("thread.cleanup.orphan.removed").pipe(Effect.annotateLogs({ path }));
        } else {
          yield* Effect.logInfo("thread.cleanup.orphan.kept").pipe(
            Effect.annotateLogs({ path, reason: result.failure.stderr }),
          );
        }
      }
      // Stale metadata of worktree folders deleted by hand.
      const projectPaths = yield* sql<{ readonly path: string }>`SELECT path FROM projects`.pipe(Effect.orDie);
      for (const { path } of projectPaths) {
        yield* git(async () => {
          if (!existsSync(path)) return;
          const root = await repositoryRoot(gitCtx, path);
          if (root !== null) await pruneWorktrees(gitCtx, root);
        }).pipe(Effect.catch(() => Effect.void));
      }
      return removed;
    });

    const sweep: ThreadLifecycleShape["sweep"] = sweepLock
      .withPermits(1)(
        Effect.gen(function* () {
          const merged = yield* sweepMerged;
          const orphans = yield* sweepOrphans;
          return { ...merged, orphans };
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("thread.cleanup.sweep.failed").pipe(
            Effect.annotateLogs({ cause: Cause.pretty(cause) }),
            Effect.as({ archived: 0, notified: 0, orphans: 0 }),
          ),
        ),
        Effect.withSpan("ThreadLifecycle.sweep"),
      );

    const interval = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    const startSweep = options.sweepOnStart ?? true;
    if (startSweep || interval > 0) {
      const loop = Effect.gen(function* () {
        if (startSweep) yield* sweep;
        if (interval <= 0) return;
        for (;;) {
          yield* Effect.sleep(interval);
          yield* sweep;
        }
      });
      yield* Effect.forkIn(scope)(loop);
    }

    return ThreadLifecycle.of({ archive, unarchive, keepWorktree, onPrMerged, sweep });
  });

/**
 * A late-bound hook for `PrWatchOptions.onPrMerged`: the PR watch is built before the life cycle (which
 * needs the terminals), so `server.ts` passes `hook.onPrMerged` to it and `bind` plugs the service in
 * once it exists. Before that (and after the app stops), a merge is left to the next sweep.
 */
export function onPrMergedHook() {
  let target: ((threadId: string) => Promise<unknown>) | undefined;
  return {
    onPrMerged: async (threadId: string): Promise<void> => {
      if (target !== undefined) await target(threadId);
    },
    bind: Layer.effectDiscard(
      Effect.gen(function* () {
        const lifecycle = yield* ThreadLifecycle;
        const context = yield* Effect.context<never>();
        target = (threadId) => Effect.runPromiseWith(context)(lifecycle.onPrMerged(threadId));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            target = undefined;
          }),
        );
      }),
    ),
  };
}

/** `ThreadLifecycle` over the threads, the orchestrator, the setup and the terminals. */
export const layer = (options: ThreadLifecycleOptions = {}) => Layer.effect(ThreadLifecycle, make(options));
