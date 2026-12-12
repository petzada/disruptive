/**
 * `git.*` RPCs (spec m1/07 §Commit, push e PR; docs/contracts/ade-rpc.md §Git): the state of a
 * thread's worktree and "Enviar alterações".
 *
 * `git.shipIt`, in order (events `git.progress` along the way):
 * 1. checks that there is something to send, an `origin` on GitHub and a GitHub token, before any
 *    side effect (so "Conecte o GitHub" or "sem remoto" never leaves half a ship behind);
 * 2. `git add -A` and commit, with the message the user confirmed (or a generated one);
 * 3. `git push -u origin dsr/<slug>`, the token only in the environment of that process;
 * 4. creates the PR to the project's default branch (or updates the open one of the branch);
 * 5. records the PR in the thread (`thread.updated`).
 *
 * `git.prepareShip` suggests the texts without side effects (the diff comes from a temporary index).
 * Generation failures never block: plain texts take their place (`generated: false`).
 */
import {
  GitError,
  type GitHubAuthMissing,
  GitHubError,
  type GitHubRateLimited,
  type GitShipPreview,
  type GitShipResult,
  type GitShipStep,
  type GitStatus,
  HookFailed,
  MergeConflict,
  NoChanges,
  NoRemote,
  type NotFound,
  PushNonFastForward,
  PushRejected,
  type Thread,
  type ThreadPr,
  type WorktreeWorkspace,
} from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { type GitHubTokenSource, resolveGitHubToken } from "../github/auth.ts";
import { type GitHubClient, makeGitHubClient } from "../github/client.ts";
import { ProjectEvents } from "../project/ProjectEvents.ts";
import {
  fallbackCommitMessage,
  fallbackPullRequest,
  formatCommitMessage,
  type ShipIssue,
  ShipTextGenerator,
  withClosesIssue,
} from "../textGeneration/ShipTextGenerator.ts";
import { ThreadService } from "../thread/ThreadService.ts";
import { type GitHubRepoRef, makePullRequests, parseGitHubRemote, rateLimitedOf } from "./pullRequests.ts";
import type { Env } from "./runGit.ts";
import {
  commit,
  commitLog,
  commitsSince,
  headSha,
  mergeBase,
  originUrl,
  push,
  readStatus,
  refExists,
  type ShipGitContext,
  snapshotChanges,
  stageAll,
} from "./shipGit.ts";

export const DEFAULT_GENERATION_TIMEOUT_MS = 60_000;

export interface GitServiceOptions {
  /** Environment of the git processes. Default `process.env`. */
  readonly env?: Env;
  readonly gitTimeoutMs?: number;
  /** Limit of `git commit` (hooks) and `git push`. Default 120 s. */
  readonly longTimeoutMs?: number;
  /** GitHub token sources (env > gh > keyring). */
  readonly token?: GitHubTokenSource;
  /** The shared GitHub client; otherwise a new one. */
  readonly client?: GitHubClient;
  /** How long a generated text may take before the plain one is used. Default 60 s. */
  readonly generationTimeoutMs?: number;
}

type ShipGitFailure = GitError | HookFailed | PushNonFastForward | PushRejected;
type GitHubFailure = GitHubAuthMissing | GitHubError | GitHubRateLimited;

export interface ShipItInput {
  readonly threadId: string;
  readonly commitMessage?: string;
  readonly prTitle?: string;
  readonly prBody?: string;
  readonly draft?: boolean;
}

export interface GitServiceShape {
  readonly status: (threadId: string) => Effect.Effect<GitStatus, NotFound | GitError>;
  readonly prepareShip: (
    threadId: string,
  ) => Effect.Effect<GitShipPreview, NotFound | GitError | NoChanges | MergeConflict>;
  readonly commit: (input: {
    readonly threadId: string;
    readonly message?: string;
  }) => Effect.Effect<{ sha: string; message: string }, NotFound | GitError | NoChanges | HookFailed | MergeConflict>;
  readonly push: (
    threadId: string,
  ) => Effect.Effect<void, NotFound | GitError | NoRemote | PushNonFastForward | PushRejected | HookFailed>;
  readonly createPr: (input: {
    readonly threadId: string;
    readonly title?: string;
    readonly body?: string;
    readonly draft?: boolean;
  }) => Effect.Effect<
    { number: number; url: string; created: boolean },
    NotFound | GitError | NoRemote | GitHubFailure
  >;
  readonly shipIt: (
    input: ShipItInput,
  ) => Effect.Effect<GitShipResult, NotFound | NoChanges | NoRemote | MergeConflict | ShipGitFailure | GitHubFailure>;
}

export class GitService extends Context.Service<GitService, GitServiceShape>()("disruptive/ade/GitService") {}

const SHIP_ERRORS = [GitError, HookFailed, PushNonFastForward, PushRejected] as const;

/** A git step as an Effect: the typed failures stay typed, anything else is a `GitError`. */
const gitStep = <A>(run: () => Promise<A>): Effect.Effect<A, ShipGitFailure> =>
  Effect.tryPromise({
    try: run,
    catch: (cause): ShipGitFailure => {
      for (const type of SHIP_ERRORS) if (cause instanceof type) return cause;
      return new GitError({ stderr: cause instanceof Error ? cause.message : String(cause) });
    },
  });

/** A step that can only fail with `GitError` (status, diff, log). */
const gitRead = <A>(run: () => Promise<A>): Effect.Effect<A, GitError> =>
  gitStep(run).pipe(
    Effect.mapError((error) => (error._tag === "GitError" ? error : new GitError({ stderr: error.message }))),
  );

const firstLineOf = (message: string) => message.split(/\r?\n/, 1)[0]?.trim() ?? "";

export const make = (options: GitServiceOptions = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threads = yield* ThreadService;
    const events = yield* ProjectEvents;
    const texts = yield* ShipTextGenerator;

    const ctx: ShipGitContext = {
      env: options.env ?? process.env,
      ...(options.gitTimeoutMs === undefined ? {} : { timeoutMs: options.gitTimeoutMs }),
      ...(options.longTimeoutMs === undefined ? {} : { longTimeoutMs: options.longTimeoutMs }),
    };
    const pulls = makePullRequests(options.client ?? makeGitHubClient());
    const generationTimeoutMs = options.generationTimeoutMs ?? DEFAULT_GENERATION_TIMEOUT_MS;

    /** One write operation (commit, push, PR) per thread at a time; a second click waits. */
    const locks = new Map<string, Semaphore.Semaphore>();
    const locked = <A, E, R>(threadId: string, effect: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        let lock = locks.get(threadId);
        if (lock === undefined) {
          lock = Semaphore.makeUnsafe(1);
          locks.set(threadId, lock);
        }
        return lock.withPermits(1)(effect);
      });

    const progress = (threadId: string, step: GitShipStep) =>
      events.publishEphemeral("git.progress", { threadId, step });

    const threadOf = (threadId: string) => threads.get(threadId).pipe(Effect.map((detail) => detail.thread));

    const worktreeOf = (thread: Thread): Effect.Effect<WorktreeWorkspace, GitError> =>
      thread.workspace.kind === "worktree"
        ? Effect.succeed(thread.workspace)
        : Effect.fail(new GitError({ stderr: "this thread works in the project folder, not in a worktree" }));

    /** Branch the PR goes to: the project's default branch, else the branch the thread started from. */
    const baseBranchOf = (thread: Thread, workspace: WorktreeWorkspace) =>
      sql<{ readonly default_branch: string | null }>`
        SELECT default_branch FROM projects WHERE id = ${thread.projectId}
      `.pipe(
        Effect.orDie,
        Effect.map((rows) => rows[0]?.default_branch ?? workspace.baseRef.replace(/^origin\//, "")),
      );

    /** Ref the branch is measured against: `origin/<base>` when fetched, else the recorded base. */
    const compareRefOf = (cwd: string, baseBranch: string, workspace: WorktreeWorkspace) =>
      gitRead(async () => {
        if (await refExists(ctx, cwd, `refs/remotes/origin/${baseBranch}`)) return `origin/${baseBranch}`;
        return workspace.baseRef;
      });

    const issueOf = (thread: Thread): ShipIssue | undefined =>
      thread.issue === undefined ? undefined : { number: thread.issue.number, title: thread.issue.title };

    /** The generated value, or the fallback after a failure or `generationTimeoutMs`. Never fails. */
    const generateOr = <A>(generate: Effect.Effect<A, unknown>, fallback: () => A, what: string) =>
      generate.pipe(
        Effect.timeoutOption(generationTimeoutMs),
        Effect.map((value) =>
          Option.match(value, {
            onNone: () => ({ value: fallback(), generated: false }),
            onSome: (generated) => ({ value: generated, generated: true }),
          }),
        ),
        Effect.catch(() =>
          Effect.logWarning("git.text.failed").pipe(
            Effect.annotateLogs({ what }),
            Effect.as({ value: fallback(), generated: false }),
          ),
        ),
      );

    const generateCommitMessage = (
      cwd: string,
      branch: string,
      files: ReadonlyArray<string>,
      issue: ShipIssue | undefined,
    ) =>
      Effect.gen(function* () {
        const [snapshot] = yield* gitRead(() => snapshotChanges(ctx, cwd, ["HEAD"]));
        const result = yield* generateOr(
          texts.commitMessage({
            branch,
            stat: snapshot?.stat ?? "",
            patch: snapshot?.patch ?? "",
            ...(issue === undefined ? {} : { issue }),
          }),
          () => fallbackCommitMessage(files),
          "commit",
        );
        return { message: formatCommitMessage(result.value), generated: result.generated };
      });

    const generatePullRequest = (input: {
      readonly cwd: string;
      readonly branch: string;
      readonly baseBranch: string;
      readonly compareRef: string;
      readonly pendingCommit?: string;
      readonly issue: ShipIssue | undefined;
    }) =>
      Effect.gen(function* () {
        const base = yield* gitRead(() => mergeBase(ctx, input.cwd, input.compareRef));
        const [snapshot] = yield* gitRead(() => snapshotChanges(ctx, input.cwd, [base]));
        const log = yield* gitRead(() => commitLog(ctx, input.cwd, base));
        const commits = input.pendingCommit === undefined ? log : [input.pendingCommit, ...log];
        const result = yield* generateOr(
          texts.pullRequest({
            baseBranch: input.baseBranch,
            headBranch: input.branch,
            commits: commits.join("\n\n"),
            stat: snapshot?.stat ?? "",
            patch: snapshot?.patch ?? "",
            ...(input.issue === undefined ? {} : { issue: input.issue }),
          }),
          () => fallbackPullRequest(commits.map(firstLineOf), input.issue),
          "pull-request",
        );
        return {
          title: firstLineOf(result.value.title) || fallbackPullRequest(commits.map(firstLineOf), input.issue).title,
          body: withClosesIssue(result.value.body.trim(), input.issue?.number),
          generated: result.generated,
        };
      });

    const conflictsOf = (files: GitStatus["files"]) => files.filter((file) => file.status === "conflicted");

    // ---- git.status ----

    const status: GitServiceShape["status"] = (threadId) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(threadId);
        const cwd = thread.workspace.path;
        const parsed = yield* gitRead(() => readStatus(ctx, cwd));
        const hasRemote = (yield* gitRead(() => originUrl(ctx, cwd))) !== null;
        let ahead = parsed.ahead;
        if (parsed.upstream === null && thread.workspace.kind === "worktree") {
          const base = thread.workspace.baseRef;
          ahead = yield* gitRead(() => commitsSince(ctx, cwd, base));
        }
        return {
          branch: parsed.branch,
          ahead,
          behind: parsed.upstream === null ? 0 : parsed.behind,
          dirty: parsed.files.length > 0,
          files: parsed.files,
          hasUpstream: parsed.upstream !== null,
          hasRemote,
          ...(thread.pr === undefined ? {} : { pr: thread.pr }),
        } satisfies GitStatus;
      }).pipe(Effect.withSpan("GitService.status"));

    // ---- git.prepareShip ----

    const prepareShip: GitServiceShape["prepareShip"] = (threadId) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(threadId);
        const workspace = yield* worktreeOf(thread);
        const cwd = workspace.path;
        const parsed = yield* gitRead(() => readStatus(ctx, cwd));
        const conflicts = conflictsOf(parsed.files);
        if (conflicts.length > 0) return yield* Effect.fail(new MergeConflict({ files: conflicts.map((f) => f.path) }));
        const baseBranch = yield* baseBranchOf(thread, workspace);
        const compareRef = yield* compareRefOf(cwd, baseBranch, workspace);
        const hasChanges = parsed.files.length > 0;
        const commits = yield* gitRead(() => commitsSince(ctx, cwd, compareRef));
        if (!hasChanges && commits === 0) return yield* Effect.fail(new NoChanges());
        const issue = issueOf(thread);

        const commitText = hasChanges
          ? yield* generateCommitMessage(
              cwd,
              parsed.branch,
              parsed.files.map((file) => file.path),
              issue,
            )
          : null;
        const pr = yield* generatePullRequest({
          cwd,
          branch: parsed.branch,
          baseBranch,
          compareRef,
          ...(commitText === null ? {} : { pendingCommit: commitText.message }),
          issue,
        });
        return {
          branch: parsed.branch,
          baseBranch,
          hasChanges,
          ...(commitText === null ? {} : { commitMessage: commitText.message }),
          prTitle: pr.title,
          prBody: pr.body,
          ...(thread.pr === undefined || thread.pr.state !== "open" ? {} : { pr: thread.pr }),
          generated: (commitText?.generated ?? true) && pr.generated,
        } satisfies GitShipPreview;
      }).pipe(Effect.withSpan("GitService.prepareShip"));

    // ---- steps ----

    /** Stages everything and commits. `null` when there was nothing to commit. */
    const commitStep = (thread: Thread, workspace: WorktreeWorkspace, message: string | undefined) =>
      Effect.gen(function* () {
        const cwd = workspace.path;
        const parsed = yield* gitRead(() => readStatus(ctx, cwd));
        const conflicts = conflictsOf(parsed.files);
        if (conflicts.length > 0) return yield* Effect.fail(new MergeConflict({ files: conflicts.map((f) => f.path) }));
        if (parsed.files.length === 0) return null;
        yield* progress(thread.id, "staging");
        const text =
          message?.trim() ||
          (yield* generateCommitMessage(
            cwd,
            parsed.branch,
            parsed.files.map((file) => file.path),
            issueOf(thread),
          )).message;
        yield* gitStep(() => stageAll(ctx, cwd));
        yield* progress(thread.id, "committing");
        const sha = yield* gitStep(() => commit(ctx, cwd, text));
        yield* Effect.logInfo("git.committed").pipe(Effect.annotateLogs({ threadId: thread.id }));
        return { sha, message: text };
      });

    /** `origin` must exist and be on GitHub (PRs are GitHub only). */
    const githubRepoOf = (cwd: string): Effect.Effect<GitHubRepoRef, GitError | NoRemote | GitHubError> =>
      Effect.gen(function* () {
        const url = yield* gitRead(() => originUrl(ctx, cwd));
        if (url === null) return yield* Effect.fail(new NoRemote());
        const ref = parseGitHubRemote(url);
        if (ref === null) {
          return yield* Effect.fail(new GitHubError({ status: 0, message: "origin is not a GitHub repository" }));
        }
        return ref;
      });

    const token = resolveGitHubToken(options.token);

    /** The token when there is one; a push to a remote that needs none (SSH) still works without it. */
    const optionalToken = token.pipe(
      Effect.map((value): string | null => value),
      Effect.catch(() => Effect.succeed(null)),
    );

    const pushStep = (thread: Thread, workspace: WorktreeWorkspace, auth: string | null) =>
      Effect.gen(function* () {
        yield* progress(thread.id, "pushing");
        yield* gitStep(() => push(ctx, workspace.path, workspace.branch, auth));
        yield* Effect.logInfo("git.pushed").pipe(Effect.annotateLogs({ threadId: thread.id }));
      });

    const prStep = (input: {
      readonly thread: Thread;
      readonly workspace: WorktreeWorkspace;
      readonly ref: GitHubRepoRef;
      readonly token: string;
      readonly title?: string;
      readonly body?: string;
      readonly draft?: boolean;
    }) =>
      Effect.gen(function* () {
        const { thread, workspace, ref } = input;
        yield* progress(thread.id, "pullRequest");
        const existing = yield* pulls.findOpen(input.token, ref, workspace.branch);
        const title = input.title?.trim();
        const body = input.body;
        let pr: { number: number; url: string; state: string };
        let created: boolean;
        if (existing !== null) {
          // Updates only what the user sent; without texts, the open PR stays as it is.
          const change = {
            ...(title ? { title } : {}),
            ...(body === undefined ? {} : { body }),
          };
          pr =
            Object.keys(change).length === 0
              ? existing
              : yield* pulls.update(input.token, ref, existing.number, change);
          created = false;
        } else {
          const baseBranch = yield* baseBranchOf(thread, workspace);
          let finalTitle = title;
          let finalBody = body;
          if (!finalTitle || finalBody === undefined) {
            const compareRef = yield* compareRefOf(workspace.path, baseBranch, workspace);
            const generated = yield* generatePullRequest({
              cwd: workspace.path,
              branch: workspace.branch,
              baseBranch,
              compareRef,
              issue: issueOf(thread),
            });
            finalTitle ||= generated.title;
            finalBody ??= generated.body;
          }
          pr = yield* pulls.create(input.token, ref, {
            head: workspace.branch,
            base: baseBranch,
            title: finalTitle,
            body: finalBody,
            draft: input.draft === true,
          });
          created = true;
        }
        const recorded: ThreadPr = {
          number: pr.number,
          url: pr.url,
          state: pr.state,
          checks: thread.pr?.number === pr.number ? thread.pr.checks : "none",
        };
        yield* threads.setPr({ id: thread.id, pr: recorded });
        yield* Effect.logInfo(created ? "git.pr.created" : "git.pr.updated").pipe(
          Effect.annotateLogs({ threadId: thread.id, number: pr.number }),
        );
        return { number: pr.number, url: pr.url, created };
      }).pipe(Effect.mapError((error) => (error._tag === "GitHubError" ? rateLimitedOf(error) : error)));

    // ---- git.commit / git.push / git.createPr ----

    const commitRpc: GitServiceShape["commit"] = (input) =>
      locked(
        input.threadId,
        Effect.gen(function* () {
          const thread = yield* threadOf(input.threadId);
          const workspace = yield* worktreeOf(thread);
          const done = yield* commitStep(thread, workspace, input.message);
          if (done === null) return yield* Effect.fail(new NoChanges());
          return done;
        }),
      ).pipe(
        Effect.mapError((error) =>
          error._tag === "PushNonFastForward" || error._tag === "PushRejected"
            ? new GitError({ stderr: error.stderr })
            : error,
        ),
        Effect.withSpan("GitService.commit"),
      );

    const pushRpc: GitServiceShape["push"] = (threadId) =>
      locked(
        threadId,
        Effect.gen(function* () {
          const thread = yield* threadOf(threadId);
          const workspace = yield* worktreeOf(thread);
          if ((yield* gitRead(() => originUrl(ctx, workspace.path))) === null)
            return yield* Effect.fail(new NoRemote());
          yield* pushStep(thread, workspace, yield* optionalToken);
        }),
      ).pipe(Effect.withSpan("GitService.push"));

    const createPr: GitServiceShape["createPr"] = (input) =>
      locked(
        input.threadId,
        Effect.gen(function* () {
          const thread = yield* threadOf(input.threadId);
          const workspace = yield* worktreeOf(thread);
          const ref = yield* githubRepoOf(workspace.path);
          const auth = yield* token;
          return yield* prStep({
            thread,
            workspace,
            ref,
            token: auth,
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.body === undefined ? {} : { body: input.body }),
            ...(input.draft === undefined ? {} : { draft: input.draft }),
          });
        }),
      ).pipe(Effect.withSpan("GitService.createPr"));

    // ---- git.shipIt ----

    const shipIt: GitServiceShape["shipIt"] = (input) =>
      locked(
        input.threadId,
        Effect.gen(function* () {
          const thread = yield* threadOf(input.threadId);
          const workspace = yield* worktreeOf(thread);
          const cwd = workspace.path;

          // 1. Before any side effect: something to send, a GitHub origin and a token.
          const parsed = yield* gitRead(() => readStatus(ctx, cwd));
          const conflicts = conflictsOf(parsed.files);
          if (conflicts.length > 0) {
            return yield* Effect.fail(new MergeConflict({ files: conflicts.map((f) => f.path) }));
          }
          const ref = yield* githubRepoOf(cwd);
          const baseBranch = yield* baseBranchOf(thread, workspace);
          const compareRef = yield* compareRefOf(cwd, baseBranch, workspace);
          const pending = yield* gitRead(() => commitsSince(ctx, cwd, compareRef));
          if (parsed.files.length === 0 && pending === 0) return yield* Effect.fail(new NoChanges());
          const auth = yield* token;

          // 2. Commit.
          const committed = yield* commitStep(thread, workspace, input.commitMessage);
          // 3. Push.
          yield* pushStep(thread, workspace, auth);
          // 4–5. PR, recorded in the thread.
          const pr = yield* prStep({
            thread,
            workspace,
            ref,
            token: auth,
            ...(input.prTitle === undefined ? {} : { title: input.prTitle }),
            ...(input.prBody === undefined ? {} : { body: input.prBody }),
            ...(input.draft === undefined ? {} : { draft: input.draft }),
          });
          yield* progress(thread.id, "done");
          return {
            sha: committed?.sha ?? (yield* gitRead(() => headSha(ctx, cwd))),
            committed: committed !== null,
            prNumber: pr.number,
            prUrl: pr.url,
            prCreated: pr.created,
          } satisfies GitShipResult;
        }).pipe(
          Effect.tapError((error) =>
            progress(input.threadId, "failed").pipe(
              Effect.andThen(Effect.logWarning("git.ship.failed").pipe(Effect.annotateLogs({ tag: error._tag }))),
            ),
          ),
        ),
      ).pipe(Effect.withSpan("GitService.shipIt"));

    return GitService.of({ status, prepareShip, commit: commitRpc, push: pushRpc, createPr, shipIt });
  });

/** `GitService` over the threads, the live events, the text generator and the database. */
export const layer = (options: GitServiceOptions = {}) => Layer.effect(GitService, make(options));
