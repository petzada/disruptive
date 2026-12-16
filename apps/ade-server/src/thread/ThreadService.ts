/**
 * Threads: conversations with an agent, each in its own git worktree (ADR 0003 §Thread = worktree,
 * spec m1/02 §Criação items 1–6). Setup (items 7–8) is `worktreeSetup/`; archiving, reopening and the
 * cleanup after a merge are `lifecycle.ts` (#31), over `markArchived`/`markUnarchived` here.
 *
 * `thread.create`, in order:
 * 1. The provisional title is the first 40 characters of the message. Title generation starts at once,
 *    in parallel with the git work (`git fetch origin --prune` and finding the default branch).
 * 2. The slug needs a title, and the worktree needs the slug, so the creation waits for the generated
 *    title for at most `titleTimeoutMs` (4 s) counted from the start. In time: title and slug come from
 *    it. Late (or failed): title and slug come from the provisional title, and when the generated
 *    title arrives it replaces the title only (`thread.updated`); the slug and the branch never change.
 *    A title the user renamed meanwhile is kept.
 * 3. Slug, worktree and row are made under a lock, so two creations never pick the same slug.
 *
 * Like `ProjectService`, every change writes the `threads` row and appends `thread.created` or
 * `thread.updated` to the `EventStore` in one transaction, then broadcasts it on the live event bus
 * (`ProjectEvents`), for the future `events.subscribe`.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import {
  type ContextUsage,
  GitError,
  type Message,
  NotFound,
  type Part,
  type PermissionMode,
  type Thread,
  type ThreadDetail,
  type ThreadIssue,
  type ThreadPr,
  type ThreadSetup,
  type ThreadStatus,
  type ThreadWorkspace,
} from "@disruptive/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { defaultDataDir } from "../config.ts";
import type { Env } from "../git/runGit.ts";
import {
  addWorktree,
  GitCommandFailed,
  type GitContext,
  listBranches,
  repositoryRoot,
  resolveWorktreeBase,
  type WorktreeBase,
} from "../git/worktree.ts";
import { EventStore } from "../persistence/EventStore.ts";
import { ProjectEvents } from "../project/ProjectEvents.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as SettingsService from "../settings/Settings.ts";
import { TitleGenerator } from "../textGeneration/TitleGenerator.ts";
import {
  type ApprovalRow,
  type MessageRow,
  type QueuedMessageRow,
  toApproval,
  toMessage,
  toQueuedMessage,
} from "./rows.ts";
import { provisionalTitle, sanitizeGeneratedTitle, threadSlugBase, uniqueSlug } from "./slug.ts";

/** Prefix of the thread branches: `dsr/<slug>`. */
export const BRANCH_PREFIX = "dsr/";
/** Model of a new thread: the default model of Claude Code (spec m1/03 §Modelos). */
export const DEFAULT_MODEL = "default";
export const DEFAULT_TITLE_TIMEOUT_MS = 4000;
export const DEFAULT_LATE_TITLE_TIMEOUT_MS = 60_000;
/** Title when the message has no text (only attachments) and there is no issue. */
export const UNTITLED = "Nova thread";

export interface ThreadServiceOptions {
  /** Where worktrees go: `<worktreesDir>/<repo>/<slug>`. Default `%LOCALAPPDATA%\disruptive\worktrees`. */
  readonly worktreesDir?: string;
  /** Environment of the git processes. Default `process.env`. */
  readonly env?: Env;
  readonly defaultModel?: string;
  /** How long the creation waits for the generated title before using the provisional one. */
  readonly titleTimeoutMs?: number;
  /** Total time a late title may still arrive and replace the provisional one. */
  readonly lateTitleTimeoutMs?: number;
  /** Limit of each git command (default 60 s) and of `git fetch` (default 120 s). */
  readonly gitTimeoutMs?: number;
  readonly fetchTimeoutMs?: number;
}

export interface ThreadCreateInput {
  readonly projectId: string;
  readonly text?: string;
  readonly parts?: ReadonlyArray<Part>;
  readonly mode?: "worktree" | "folder";
  readonly issueNumber?: number;
  readonly issueTitle?: string;
  /** Internal only. The PR ref has already been fetched and verified. */
  readonly review?: { repo: string; pr: ThreadPr; botId?: string; headSha: string; baseBranch: string };
}

export interface ThreadServiceShape {
  /** Threads of the project, most recently updated first. Archived ones only with `includeArchived`. */
  readonly list: (input: {
    readonly projectId: string;
    readonly includeArchived?: boolean;
  }) => Effect.Effect<ReadonlyArray<Thread>>;
  readonly create: (input: ThreadCreateInput) => Effect.Effect<Thread, NotFound | GitError>;
  /** The thread with its messages (oldest first), queue and approvals. */
  readonly get: (id: string) => Effect.Effect<ThreadDetail, NotFound>;
  /** Just the thread. */
  readonly find: (id: string) => Effect.Effect<Thread, NotFound>;
  /**
   * Runtime state set by the orchestrator: status, provider session, context usage. Saved with a new
   * `updatedAt` and a `thread.updated` event. Unchanged values write nothing.
   */
  readonly updateRuntime: (
    id: string,
    patch: {
      readonly status?: ThreadStatus;
      readonly providerSessionId?: string | null;
      readonly contextUsage?: ContextUsage;
    },
  ) => Effect.Effect<Thread, NotFound>;
  /**
   * State of the worktree setup (`worktreeSetup/`): `setup` (`null` clears it), and optionally the thread
   * status, the saved output and the first message held until the setup ends (`null` clears them).
   * Saved with a `thread.updated` event.
   */
  readonly updateSetup: (
    id: string,
    patch: {
      readonly setup: ThreadSetup | null;
      readonly status?: ThreadStatus;
      readonly output?: string | null;
      readonly pending?: ReadonlyArray<Part> | null;
    },
  ) => Effect.Effect<Thread, NotFound>;
  /** The first message held while the setup runs or after it failed, if any. */
  readonly pendingMessage: (id: string) => Effect.Effect<ReadonlyArray<Part> | null, NotFound>;
  /** Threads whose setup is `running` in the database (left so by a previous run of the server). */
  readonly runningSetups: Effect.Effect<ReadonlyArray<Thread>>;
  /** New title (the slug and the branch stay). An empty title changes nothing. */
  readonly rename: (input: { readonly id: string; readonly title: string }) => Effect.Effect<Thread, NotFound>;
  readonly setPermissionMode: (input: {
    readonly id: string;
    readonly mode: PermissionMode;
  }) => Effect.Effect<Thread, NotFound>;
  /** New model; `effort` omitted clears it (another model may not support the same levels). */
  readonly setModel: (input: {
    readonly id: string;
    readonly model: string;
    readonly effort?: string;
  }) => Effect.Effect<Thread, NotFound>;
  /** Records the PR of the thread (`git.shipIt`), or clears it with `null`. Sends `thread.updated`. */
  readonly setPr: (input: { readonly id: string; readonly pr: ThreadPr | null }) => Effect.Effect<Thread, NotFound>;
  /**
   * Marks the thread `archived` (with `archivedAt`), and records whether the cleanup must leave its
   * worktree alone (`keep`). Sends `thread.updated` and `thread.archived` in one transaction.
   */
  readonly markArchived: (
    id: string,
    input: { readonly reason: "manual" | "merged"; readonly worktreeRemoved: boolean; readonly keep: boolean },
  ) => Effect.Effect<Thread, NotFound>;
  /** Back from the archive: `idle`, without `archivedAt` and without the cleanup state. Sends `thread.updated`. */
  readonly markUnarchived: (id: string) => Effect.Effect<Thread, NotFound>;
  /** What the cleanup after a merge knows (`notified`, `kept`, or `null`). Sends `thread.updated`. */
  readonly setCleanup: (id: string, cleanup: ThreadCleanup | null) => Effect.Effect<Thread, NotFound>;
  /** The cleanup state of the thread. */
  readonly cleanupOf: (id: string) => Effect.Effect<ThreadCleanup | null, NotFound>;
  /** Appends a system message with one part to the timeline (`message.added`). */
  readonly addSystemPart: (id: string, part: Part) => Effect.Effect<Message, NotFound>;
}

/** `threads.cleanup` (migration 0008). */
export type ThreadCleanup = "notified" | "kept";

export class ThreadService extends Context.Service<ThreadService, ThreadServiceShape>()(
  "disruptive/ade/ThreadService",
) {}

interface ThreadRow {
  readonly id: string;
  readonly project_id: string;
  readonly title: string;
  readonly slug: string;
  readonly status: ThreadStatus;
  readonly workspace: string;
  readonly provider: "claude";
  readonly model: string;
  readonly effort: string | null;
  readonly permission_mode: PermissionMode;
  readonly provider_session_id: string | null;
  readonly context_usage: string | null;
  readonly pr: string | null;
  readonly issue: string | null;
  readonly setup: string | null;
  readonly setup_output: string | null;
  readonly setup_pending: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly archived_at: string | null;
  readonly cleanup?: ThreadCleanup | null;
}

interface ProjectRow {
  readonly id: string;
  readonly path: string;
  readonly remote_url: string | null;
  readonly permission_mode_default: PermissionMode;
}

const toThread = (row: ThreadRow): Thread => ({
  id: row.id,
  projectId: row.project_id,
  title: row.title,
  slug: row.slug,
  status: row.status,
  workspace: JSON.parse(row.workspace) as ThreadWorkspace,
  provider: row.provider,
  model: row.model,
  ...(row.effort === null ? {} : { effort: row.effort }),
  permissionMode: row.permission_mode,
  ...(row.provider_session_id === null ? {} : { providerSessionId: row.provider_session_id }),
  ...(row.context_usage === null ? {} : { contextUsage: JSON.parse(row.context_usage) }),
  ...(row.pr === null ? {} : { pr: JSON.parse(row.pr) }),
  ...(row.issue === null ? {} : { issue: JSON.parse(row.issue) }),
  ...(row.setup === null ? {} : { setup: JSON.parse(row.setup) as ThreadSetup }),
  ...(row.setup_pending === null || row.setup_pending === undefined
    ? {}
    : { setupPending: JSON.parse(row.setup_pending) as ReadonlyArray<Part> }),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  ...(row.archived_at === null ? {} : { archivedAt: row.archived_at }),
  ...(row.cleanup === null || row.cleanup === undefined ? {} : { cleanup: row.cleanup }),
});

/** Text of the first message: `text`, else the text parts joined. */
export function messageText(input: Pick<ThreadCreateInput, "text" | "parts">): string {
  if (input.text !== undefined && input.text.trim() !== "") return input.text;
  const texts: Array<string> = [];
  for (const part of input.parts ?? []) if (part.type === "text") texts.push(part.text);
  return texts.join("\n");
}

/** Parts of the first message: `parts` when given, else `text` as one text part. */
export function messageParts(input: Pick<ThreadCreateInput, "text" | "parts">): ReadonlyArray<Part> {
  if (input.parts !== undefined && input.parts.length > 0) return input.parts;
  return input.text === undefined || input.text.trim() === "" ? [] : [{ type: "text", text: input.text }];
}

/** `https://github.com/<owner>/<repo>/issues/<n>` when `origin` is on GitHub, else `undefined`. */
export function issueUrl(remoteUrl: string | null, issueNumber: number): string | undefined {
  if (remoteUrl === null) return undefined;
  const match = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(remoteUrl);
  if (!match) return undefined;
  return `https://github.com/${match[1]}/${match[2]}/issues/${issueNumber}`;
}

/** Thread events written to the `EventStore` (`type` + `payload`). */
type ThreadEvent =
  | { readonly type: "thread.created"; readonly payload: { readonly thread: Thread } }
  | { readonly type: "thread.updated"; readonly payload: { readonly thread: Thread } }
  | {
      readonly type: "thread.archived";
      readonly payload: {
        readonly thread: Thread;
        readonly reason: "manual" | "merged";
        readonly worktreeRemoved: boolean;
      };
    }
  | { readonly type: "message.added"; readonly payload: { readonly threadId: string; readonly message: Message } };

export const make = (options: ThreadServiceOptions = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* EventStore;
    const events = yield* ProjectEvents;
    const projects = yield* ProjectService;
    const titles = yield* TitleGenerator;
    // Ajustes (1.8.2): worktrees folder, model and effort of new threads, when the app has them.
    const settings = yield* SettingsService.optional;

    const worktreesDir = options.worktreesDir ?? join(defaultDataDir(), "worktrees");
    const gitCtx: GitContext = {
      env: options.env ?? process.env,
      ...(options.gitTimeoutMs === undefined ? {} : { timeoutMs: options.gitTimeoutMs }),
      ...(options.fetchTimeoutMs === undefined ? {} : { fetchTimeoutMs: options.fetchTimeoutMs }),
    };
    const titleTimeoutMs = options.titleTimeoutMs ?? DEFAULT_TITLE_TIMEOUT_MS;
    const lateTitleTimeoutMs = options.lateTitleTimeoutMs ?? DEFAULT_LATE_TITLE_TIMEOUT_MS;
    const defaultModel = options.defaultModel ?? DEFAULT_MODEL;
    /** Slug choice + worktree + insert, one creation at a time. */
    const createLock = yield* Semaphore.make(1);

    const nowIso = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

    const selectThread = (id: string) =>
      sql<ThreadRow>`SELECT * FROM threads WHERE id = ${id}`.pipe(
        Effect.orDie,
        Effect.map((rows) => rows[0]),
      );
    const selectProject = (id: string) =>
      sql<ProjectRow>`SELECT id, path, remote_url, permission_mode_default FROM projects WHERE id = ${id}`.pipe(
        Effect.orDie,
        Effect.map((rows) => rows[0]),
      );

    /** Runs `write`, appends `event(result)` (one or more) in the same transaction, then broadcasts them. */
    const commit = <A>(
      write: Effect.Effect<A>,
      event: (result: A) => ThreadEvent | ReadonlyArray<ThreadEvent>,
      aggregateId: string,
    ) =>
      Effect.gen(function* () {
        const result = yield* write;
        const produced = event(result);
        const list: ReadonlyArray<ThreadEvent> = Array.isArray(produced) ? produced : [produced as ThreadEvent];
        const stored = yield* store.append(list.map((ev) => ({ type: ev.type, aggregateId, payload: ev.payload })));
        return { result, stored };
      }).pipe(
        sql.withTransaction,
        Effect.orDie,
        Effect.tap(({ stored }) => Effect.forEach(stored, events.publish, { discard: true })),
        Effect.map(({ result }) => result),
      );

    const saveUpdated = (row: ThreadRow) =>
      commit(
        sql`
          UPDATE threads SET
            title = ${row.title},
            model = ${row.model},
            effort = ${row.effort},
            permission_mode = ${row.permission_mode},
            status = ${row.status},
            provider_session_id = ${row.provider_session_id},
            context_usage = ${row.context_usage},
            updated_at = ${row.updated_at}
          WHERE id = ${row.id}
        `.pipe(Effect.orDie, Effect.as(row)),
        (saved) => ({ type: "thread.updated", payload: { thread: toThread(saved) } }),
        row.id,
      ).pipe(Effect.map(toThread));

    /** Applies `change` to the thread `id` and saves it with a new `updated_at`. */
    const updateThread = (id: string, change: (row: ThreadRow) => ThreadRow) =>
      Effect.gen(function* () {
        const row = yield* selectThread(id);
        if (!row) return yield* Effect.fail(new NotFound());
        const next = change(row);
        if (next === row) return toThread(row);
        return yield* saveUpdated({ ...next, updated_at: yield* nowIso });
      });

    const git = <A>(run: () => Promise<A>) =>
      Effect.tryPromise({
        try: run,
        catch: (cause) => new GitError({ stderr: cause instanceof GitCommandFailed ? cause.stderr : String(cause) }),
      });

    /** The generated title, cleaned, or `null` on failure or after `lateTitleTimeoutMs`. Never fails. */
    const generateTitle = (text: string) =>
      titles.generate({ text }).pipe(
        Effect.map(sanitizeGeneratedTitle),
        Effect.timeoutOption(lateTitleTimeoutMs),
        Effect.map((title) => Option.getOrNull(title)),
        Effect.catch((error) =>
          Effect.logWarning("thread.title.failed").pipe(Effect.annotateLogs({ reason: error.reason }), Effect.as(null)),
        ),
      );

    /** Replaces the provisional title by the late generated one, unless the user renamed it meanwhile. */
    const applyLateTitle = (id: string, provisional: string, title: string) =>
      Effect.gen(function* () {
        const row = yield* selectThread(id);
        if (!row || row.title !== provisional || title === provisional) return;
        yield* saveUpdated({ ...row, title, updated_at: yield* nowIso });
      });

    /** Where the thread will work: the worktree plan, or the project folder. */
    const planWorkspace = (project: ProjectRow, mode: "worktree" | "folder") =>
      Effect.gen(function* () {
        if (mode === "folder") return null;
        const root = yield* git(() => repositoryRoot(gitCtx, project.path));
        if (root === null) return null;
        const base = yield* git(() => resolveWorktreeBase(gitCtx, root));
        if (base === null) return null;
        if (base.fetchError !== undefined) {
          yield* Effect.logWarning("thread.fetch.failed").pipe(Effect.annotateLogs({ projectId: project.id }));
        }
        return { root, base } satisfies { root: string; base: WorktreeBase };
      });

    const list: ThreadServiceShape["list"] = (input) =>
      Effect.gen(function* () {
        const rows = input.includeArchived
          ? yield* sql<ThreadRow>`
              SELECT * FROM threads WHERE project_id = ${input.projectId} ORDER BY updated_at DESC, created_at DESC
            `.pipe(Effect.orDie)
          : yield* sql<ThreadRow>`
              SELECT * FROM threads WHERE project_id = ${input.projectId} AND status != 'archived'
              ORDER BY updated_at DESC, created_at DESC
            `.pipe(Effect.orDie);
        return rows.map(toThread);
      }).pipe(Effect.withSpan("ThreadService.list"));

    const create: ThreadServiceShape["create"] = (input) =>
      Effect.gen(function* () {
        const startedAt = yield* Clock.currentTimeMillis;
        const project = yield* selectProject(input.projectId);
        if (!project) return yield* Effect.fail(new NotFound());

        const text = messageText(input);
        const issueTitle = input.issueTitle?.trim() ?? "";
        const provisional = input.review
          ? `PR #${input.review.pr.number}`
          : provisionalTitle(text) ||
            provisionalTitle(issueTitle) ||
            (input.issueNumber === undefined ? UNTITLED : `#${input.issueNumber}`);

        // 1. Title generation, in parallel with the git work.
        const titleFiber = text.trim() === "" ? null : yield* Effect.forkDetach(generateTitle(text));
        const review = input.review;
        const plan = review
          ? { root: project.path, base: { startRef: review.headSha, baseRef: `origin/${review.baseBranch}` } }
          : yield* planWorkspace(project, input.mode ?? "worktree");

        // 2. Wait for the title only what is left of `titleTimeoutMs`.
        let generated: string | null = null;
        if (titleFiber !== null) {
          const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
          const early = yield* Fiber.join(titleFiber).pipe(Effect.timeoutOption(Math.max(0, titleTimeoutMs - elapsed)));
          generated = Option.getOrNull(early);
        }
        const title = generated ?? provisional;
        const slugBase = review
          ? `pr-${review.pr.number}`
          : threadSlugBase(
              input.issueNumber !== undefined && issueTitle !== "" ? issueTitle : title,
              input.issueNumber,
            );

        // 3. Slug, worktree and row, one creation at a time.
        const current = settings?.current();
        const thread = yield* createLock.withPermits(1)(
          Effect.gen(function* () {
            const taken = new Set(
              (yield* sql<{ readonly slug: string }>`
                SELECT slug FROM threads WHERE project_id = ${project.id}
              `.pipe(Effect.orDie)).map((row) => row.slug),
            );
            let workspace: ThreadWorkspace;
            let slug: string;
            if (plan === null) {
              slug = uniqueSlug(slugBase, (candidate) => taken.has(candidate));
              workspace = { kind: "folder", path: project.path };
            } else {
              const branches = yield* git(() => listBranches(gitCtx, plan.root, BRANCH_PREFIX));
              const repoDir = join(current?.worktreesDir ?? worktreesDir, basename(plan.root));
              slug = uniqueSlug(
                slugBase,
                (candidate) => taken.has(candidate) || branches.has(candidate) || existsSync(join(repoDir, candidate)),
              );
              const path = join(repoDir, slug);
              const branch = `${BRANCH_PREFIX}${slug}`;
              yield* git(() => mkdir(dirname(path), { recursive: true }));
              yield* git(() =>
                addWorktree(gitCtx, {
                  disableHooks: !!review,
                  root: plan.root,
                  branch,
                  path,
                  startRef: plan.base.startRef,
                }),
              );
              workspace = { kind: "worktree", path, branch, baseRef: plan.base.baseRef };
            }

            const now = yield* nowIso;
            const url = input.issueNumber === undefined ? undefined : issueUrl(project.remote_url, input.issueNumber);
            const issue: ThreadIssue | null =
              input.issueNumber === undefined || url === undefined
                ? null
                : { number: input.issueNumber, url, title: issueTitle };
            const row: ThreadRow = {
              id: randomUUID(),
              project_id: project.id,
              title,
              slug,
              status: "idle",
              workspace: JSON.stringify(workspace),
              provider: "claude",
              model: current?.defaultModel ?? defaultModel,
              effort: current?.defaultEffort ?? null,
              permission_mode: project.permission_mode_default,
              provider_session_id: null,
              context_usage: null,
              pr: review ? JSON.stringify(review.pr) : null,
              issue: issue === null ? null : JSON.stringify(issue),
              setup: null,
              setup_output: null,
              setup_pending: null,
              created_at: now,
              updated_at: now,
              archived_at: null,
            };
            yield* commit(
              sql`
                INSERT INTO threads (id, project_id, title, slug, status, workspace, provider, model, effort,
                  permission_mode, provider_session_id, context_usage, pr, issue, created_at, updated_at, archived_at,
                  review_pr_repo, review_pr_number, review_bot_id)
                VALUES (${row.id}, ${row.project_id}, ${row.title}, ${row.slug}, ${row.status}, ${row.workspace},
                  ${row.provider}, ${row.model}, ${row.effort}, ${row.permission_mode}, ${row.provider_session_id},
                  ${row.context_usage}, ${row.pr}, ${row.issue}, ${row.created_at}, ${row.updated_at},
                  ${row.archived_at}, ${review?.repo ?? null}, ${review?.pr.number ?? null}, ${review?.botId ?? null})
              `.pipe(Effect.orDie),
              () => ({ type: "thread.created", payload: { thread: toThread(row) } }),
              row.id,
            );
            return toThread(row);
          }),
        );

        yield* projects.recordActivity(project.id, thread.createdAt).pipe(Effect.catch(() => Effect.void));
        yield* Effect.logInfo("thread.created").pipe(
          Effect.annotateLogs({ threadId: thread.id, projectId: project.id, workspace: thread.workspace.kind }),
        );

        // A late title replaces the provisional one when it arrives.
        if (titleFiber !== null && generated === null) {
          yield* Effect.forkDetach(
            Fiber.join(titleFiber).pipe(
              Effect.flatMap((late) => (late === null ? Effect.void : applyLateTitle(thread.id, provisional, late))),
            ),
          );
        }
        return thread;
      }).pipe(Effect.withSpan("ThreadService.create"));

    const get: ThreadServiceShape["get"] = (id) =>
      Effect.gen(function* () {
        const row = yield* selectThread(id);
        if (!row) return yield* Effect.fail(new NotFound());
        const messages = yield* sql<MessageRow>`
          SELECT * FROM messages WHERE thread_id = ${id} ORDER BY created_at ASC, rowid ASC
        `.pipe(Effect.orDie);
        const queue = yield* sql<QueuedMessageRow>`
          SELECT * FROM queued_messages WHERE thread_id = ${id} ORDER BY position ASC, created_at ASC, rowid ASC
        `.pipe(Effect.orDie);
        const approvals = yield* sql<ApprovalRow>`
          SELECT * FROM approvals WHERE thread_id = ${id} ORDER BY created_at ASC, rowid ASC
        `.pipe(Effect.orDie);
        return {
          thread: toThread(row),
          messages: messages.map(toMessage),
          queue: queue.map(toQueuedMessage),
          approvals: approvals.map(toApproval),
          ...(row.setup_output === null ? {} : { setupOutput: row.setup_output }),
        };
      }).pipe(Effect.withSpan("ThreadService.get"));

    const find: ThreadServiceShape["find"] = (id) =>
      Effect.gen(function* () {
        const row = yield* selectThread(id);
        if (!row) return yield* Effect.fail(new NotFound());
        return toThread(row);
      });

    const updateRuntime: ThreadServiceShape["updateRuntime"] = (id, patch) =>
      updateThread(id, (row) => {
        const status = patch.status ?? row.status;
        const session = patch.providerSessionId === undefined ? row.provider_session_id : patch.providerSessionId;
        const context = patch.contextUsage === undefined ? row.context_usage : JSON.stringify(patch.contextUsage);
        return status === row.status && session === row.provider_session_id && context === row.context_usage
          ? row
          : { ...row, status, provider_session_id: session, context_usage: context };
      }).pipe(Effect.withSpan("ThreadService.updateRuntime"));

    const updateSetup: ThreadServiceShape["updateSetup"] = (id, patch) =>
      Effect.gen(function* () {
        const row = yield* selectThread(id);
        if (!row) return yield* Effect.fail(new NotFound());
        const next: ThreadRow = {
          ...row,
          setup: patch.setup === null ? null : JSON.stringify(patch.setup),
          status: patch.status ?? row.status,
          setup_output: patch.output === undefined ? row.setup_output : patch.output,
          setup_pending:
            patch.pending === undefined
              ? row.setup_pending
              : patch.pending === null
                ? null
                : JSON.stringify(patch.pending),
          updated_at: yield* nowIso,
        };
        return yield* commit(
          sql`
            UPDATE threads SET
              setup = ${next.setup},
              status = ${next.status},
              setup_output = ${next.setup_output},
              setup_pending = ${next.setup_pending},
              updated_at = ${next.updated_at}
            WHERE id = ${id}
          `.pipe(Effect.orDie, Effect.as(next)),
          (saved) => ({ type: "thread.updated", payload: { thread: toThread(saved) } }),
          id,
        ).pipe(Effect.map(toThread));
      }).pipe(Effect.withSpan("ThreadService.updateSetup"));

    const pendingMessage: ThreadServiceShape["pendingMessage"] = (id) =>
      Effect.gen(function* () {
        const row = yield* selectThread(id);
        if (!row) return yield* Effect.fail(new NotFound());
        return row.setup_pending === null ? null : (JSON.parse(row.setup_pending) as ReadonlyArray<Part>);
      });

    const runningSetups: ThreadServiceShape["runningSetups"] = sql<ThreadRow>`
      SELECT * FROM threads WHERE json_extract(setup, '$.status') = 'running'
    `.pipe(
      Effect.orDie,
      Effect.map((rows) => rows.map(toThread)),
    );

    const rename: ThreadServiceShape["rename"] = (input) =>
      updateThread(input.id, (row) => {
        const title = input.title.replace(/\s+/g, " ").trim();
        return title === "" || title === row.title ? row : { ...row, title };
      }).pipe(Effect.withSpan("ThreadService.rename"));

    const setPermissionMode: ThreadServiceShape["setPermissionMode"] = (input) =>
      updateThread(input.id, (row) =>
        row.permission_mode === input.mode ? row : { ...row, permission_mode: input.mode },
      ).pipe(Effect.withSpan("ThreadService.setPermissionMode"));

    const setModel: ThreadServiceShape["setModel"] = (input) =>
      updateThread(input.id, (row) => {
        const effort = input.effort ?? null;
        return row.model === input.model && row.effort === effort ? row : { ...row, model: input.model, effort };
      }).pipe(Effect.withSpan("ThreadService.setModel"));

    const setPr: ThreadServiceShape["setPr"] = (input) =>
      Effect.gen(function* () {
        const row = yield* selectThread(input.id);
        if (!row) return yield* Effect.fail(new NotFound());
        const pr = input.pr === null ? null : JSON.stringify(input.pr);
        if (pr === row.pr) return toThread(row);
        const next: ThreadRow = { ...row, pr, updated_at: yield* nowIso };
        return yield* commit(
          sql`UPDATE threads SET pr = ${next.pr}, updated_at = ${next.updated_at} WHERE id = ${next.id}`.pipe(
            Effect.orDie,
            Effect.as(next),
          ),
          (saved) => ({ type: "thread.updated", payload: { thread: toThread(saved) } }),
          next.id,
        ).pipe(Effect.map(toThread));
      }).pipe(Effect.withSpan("ThreadService.setPr"));

    const markArchived: ThreadServiceShape["markArchived"] = (id, input) =>
      Effect.gen(function* () {
        const row = yield* selectThread(id);
        if (!row) return yield* Effect.fail(new NotFound());
        const now = yield* nowIso;
        const next: ThreadRow = {
          ...row,
          status: "archived",
          archived_at: row.archived_at ?? now,
          cleanup: input.keep ? "kept" : null,
          updated_at: now,
        };
        return yield* commit(
          sql`
            UPDATE threads SET status = 'archived', archived_at = ${next.archived_at}, cleanup = ${next.cleanup ?? null},
              updated_at = ${next.updated_at}
            WHERE id = ${id}
          `.pipe(Effect.orDie, Effect.as(next)),
          (saved) => [
            { type: "thread.updated", payload: { thread: toThread(saved) } },
            {
              type: "thread.archived",
              payload: { thread: toThread(saved), reason: input.reason, worktreeRemoved: input.worktreeRemoved },
            },
          ],
          id,
        ).pipe(Effect.map(toThread));
      }).pipe(Effect.withSpan("ThreadService.markArchived"));

    const markUnarchived: ThreadServiceShape["markUnarchived"] = (id) =>
      Effect.gen(function* () {
        const row = yield* selectThread(id);
        if (!row) return yield* Effect.fail(new NotFound());
        if (row.status !== "archived" && row.archived_at === null) return toThread(row);
        const next: ThreadRow = { ...row, status: "idle", archived_at: null, cleanup: null, updated_at: yield* nowIso };
        return yield* commit(
          sql`
            UPDATE threads SET status = 'idle', archived_at = NULL, cleanup = NULL, updated_at = ${next.updated_at}
            WHERE id = ${id}
          `.pipe(Effect.orDie, Effect.as(next)),
          (saved) => ({ type: "thread.updated", payload: { thread: toThread(saved) } }),
          id,
        ).pipe(Effect.map(toThread));
      }).pipe(Effect.withSpan("ThreadService.markUnarchived"));

    const setCleanup: ThreadServiceShape["setCleanup"] = (id, cleanup) =>
      Effect.gen(function* () {
        const row = yield* selectThread(id);
        if (!row) return yield* Effect.fail(new NotFound());
        if ((row.cleanup ?? null) === cleanup) return toThread(row);
        const next: ThreadRow = { ...row, cleanup, updated_at: yield* nowIso };
        return yield* commit(
          sql`UPDATE threads SET cleanup = ${cleanup}, updated_at = ${next.updated_at} WHERE id = ${id}`.pipe(
            Effect.orDie,
            Effect.as(next),
          ),
          (saved) => ({ type: "thread.updated", payload: { thread: toThread(saved) } }),
          id,
        ).pipe(Effect.map(toThread));
      });

    const cleanupOf: ThreadServiceShape["cleanupOf"] = (id) =>
      Effect.gen(function* () {
        const row = yield* selectThread(id);
        if (!row) return yield* Effect.fail(new NotFound());
        return row.cleanup ?? null;
      });

    const addSystemPart: ThreadServiceShape["addSystemPart"] = (id, part) =>
      Effect.gen(function* () {
        const row = yield* selectThread(id);
        if (!row) return yield* Effect.fail(new NotFound());
        const message: Message = {
          id: randomUUID(),
          threadId: id,
          role: "system",
          parts: [part],
          createdAt: yield* nowIso,
        };
        return yield* commit(
          sql`
            INSERT INTO messages (id, thread_id, role, parts, created_at, turn_id, usage)
            VALUES (${message.id}, ${id}, 'system', ${JSON.stringify(message.parts)}, ${message.createdAt}, NULL, NULL)
          `.pipe(Effect.orDie, Effect.as(message)),
          (saved) => ({ type: "message.added", payload: { threadId: id, message: saved } }),
          id,
        );
      }).pipe(Effect.withSpan("ThreadService.addSystemPart"));

    return ThreadService.of({
      markArchived,
      markUnarchived,
      setCleanup,
      cleanupOf,
      addSystemPart,
      list,
      create,
      get,
      find,
      updateRuntime,
      updateSetup,
      pendingMessage,
      runningSetups,
      rename,
      setPermissionMode,
      setModel,
      setPr,
    });
  });

/** `ThreadService` over the database, the event store, the projects and a `TitleGenerator`. */
export const layer = (options: ThreadServiceOptions = {}) => Layer.effect(ThreadService, make(options));
