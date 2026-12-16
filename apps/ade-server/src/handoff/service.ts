/**
 * `handoff.*` RPCs (spec m3/02 §[3.2.1], ADR 0002/0003/0004, docs/contracts/ade-rpc.md §Adições do M3):
 *
 * - `handoff.prepare`: reads the thread, checks git status (branch, unpushed commits, dirty state,
 *   GitHub `owner/name`), collects safe relative file suggestions and generates an editable summary
 *   `{ objective, done, remaining }` reusing M1's `CompactionSummarizer` (with safe fallback). No side effects.
 * - `handoff.pushBranch`: pushes the worktree branch. On a dirty worktree, refuses with `WorktreeDirty`
 *   unless the owner explicitly provides `commitMessage` (stage + commit + push) or `allowDirty: true`
 *   (push existing commits only, never silent commit).
 * - `handoff.readExcerpts`: reads up to 10 UTF-8 text files (<= 32 KB each, <= 128 KB total) strictly
 *   inside the worktree, refusing `.env*`, private keys, symlinks and traversal (`InvalidPath`).
 * - `handoff.recordSent`: idempotently appends the `handed-off` marker to the local thread timeline.
 */
import {
  GitError,
  type HandoffExcerpt,
  type HandoffGeneratedBy,
  type HandoffPrepared,
  type HandoffPushBranchResult,
  type HandoffSummary,
  HookFailed,
  InvalidPath,
  MergeConflict,
  type Message,
  NoRemote,
  NotFound,
  PushNonFastForward,
  PushRejected,
  type Thread,
  WorktreeDirty,
  type WorktreeWorkspace,
} from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { parseGitHubRemote } from "../git/pullRequests.ts";
import type { Env } from "../git/runGit.ts";
import {
  commit,
  commitsSince,
  headSha,
  originUrl,
  push,
  readStatus,
  type ShipGitContext,
  stageAll,
} from "../git/shipGit.ts";
import { type GitHubTokenSource, resolveGitHubToken } from "../github/auth.ts";
import { buildTranscript, CompactionSummarizer, lastSummary } from "../orchestration/compaction.ts";
import { ThreadService } from "../thread/ThreadService.ts";
import { inspectSuggestedFiles, readSafeExcerpts } from "./excerpts.ts";

export const DEFAULT_SUMMARY_TIMEOUT_MS = 60_000;

export interface HandoffServiceOptions {
  /** Environment of the git processes. Default `process.env`. */
  readonly env?: Env;
  readonly gitTimeoutMs?: number;
  readonly longTimeoutMs?: number;
  /** GitHub token sources (env > gh > keyring > vault). */
  readonly token?: GitHubTokenSource;
  /** How long the summary generator may take before falling back. Default 60 s. */
  readonly summaryTimeoutMs?: number;
}

export interface HandoffPushBranchInput {
  readonly threadId: string;
  readonly commitMessage?: string;
  readonly allowDirty?: boolean;
}

export interface HandoffReadExcerptsInput {
  readonly threadId: string;
  readonly paths: ReadonlyArray<string>;
}

export interface HandoffRecordSentInput {
  readonly threadId: string;
  readonly handoffId: string;
  readonly botName: string;
  readonly projectName: string;
}

type PushGitFailure =
  | GitError
  | NoRemote
  | WorktreeDirty
  | HookFailed
  | MergeConflict
  | PushNonFastForward
  | PushRejected;

export interface HandoffServiceShape {
  readonly prepare: (threadId: string) => Effect.Effect<HandoffPrepared, NotFound | GitError>;
  readonly pushBranch: (
    input: HandoffPushBranchInput,
  ) => Effect.Effect<HandoffPushBranchResult, NotFound | PushGitFailure>;
  readonly readExcerpts: (
    input: HandoffReadExcerptsInput,
  ) => Effect.Effect<{ readonly files: ReadonlyArray<HandoffExcerpt> }, NotFound | InvalidPath>;
  readonly recordSent: (input: HandoffRecordSentInput) => Effect.Effect<{ readonly messageId: string }, NotFound>;
}

export class HandoffService extends Context.Service<HandoffService, HandoffServiceShape>()(
  "disruptive/ade/HandoffService",
) {}

const GIT_STEP_ERRORS = [GitError, HookFailed, PushNonFastForward, PushRejected] as const;

const gitStep = <A>(
  run: () => Promise<A>,
): Effect.Effect<A, GitError | HookFailed | PushNonFastForward | PushRejected> =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => {
      for (const type of GIT_STEP_ERRORS) if (cause instanceof type) return cause;
      return new GitError({ stderr: cause instanceof Error ? cause.message : String(cause) });
    },
  });

const gitRead = <A>(run: () => Promise<A>): Effect.Effect<A, GitError> =>
  gitStep(run).pipe(
    Effect.mapError((error) => (error._tag === "GitError" ? error : new GitError({ stderr: error.message }))),
  );

/** Normalizes a Markdown heading label to match English and Portuguese sections. */
function normalizeHeading(heading: string): string {
  return heading
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim();
}

/**
 * Parses the Markdown summary produced by `CompactionSummarizer` (`## Objective`, `## Decisions`,
 * `## Files touched`, `## Current state`, `## Next steps`, or pt-BR equivalents) into the structured
 * `{ objective, done, remaining }` fields expected by the handoff dialog.
 */
export function parseStructuredSummary(markdown: string, fallbackObjective: string): HandoffSummary {
  const trimmed = markdown.trim();
  if (trimmed === "") {
    return { objective: fallbackObjective, done: "", remaining: "" };
  }

  const sections = new Map<string, string>();
  const headingPattern = /^#{1,3}\s+(.+)$/gm;
  const matches = [...trimmed.matchAll(headingPattern)];

  if (matches.length === 0) {
    return {
      objective: fallbackObjective,
      done: trimmed,
      remaining: "",
    };
  }

  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i];
    if (match === undefined) continue;
    const key = normalizeHeading(match[1] ?? "");
    const start = (match.index ?? 0) + match[0].length;
    const end = i + 1 < matches.length ? (matches[i + 1]?.index ?? trimmed.length) : trimmed.length;
    const body = trimmed.slice(start, end).trim();
    if (body !== "") {
      const existing = sections.get(key);
      sections.set(key, existing ? `${existing}\n\n${body}` : body);
    }
  }

  const pick = (...keys: ReadonlyArray<string>): string => {
    const parts: Array<string> = [];
    for (const key of keys) {
      const value = sections.get(key);
      if (value !== undefined && value !== "") parts.push(value);
    }
    return parts.join("\n\n").trim();
  };

  const objective = pick("objective", "objetivo") || fallbackObjective;
  const done = pick("done", "feito", "current state", "estado atual", "decisions", "decisoes");
  const remaining = pick("remaining", "falta", "next steps", "proximos passos");

  return { objective, done, remaining };
}

/** Extracts file paths referenced by `fileRef` parts and file-oriented `toolCall` inputs. */
export function extractReferencedPaths(messages: ReadonlyArray<Message>): ReadonlyArray<string> {
  const paths: Array<string> = [];
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === "fileRef") {
        paths.push(part.path);
        continue;
      }
      if (part.type === "toolCall" && typeof part.input === "object" && part.input !== null) {
        const input = part.input as Record<string, unknown>;
        if (typeof input.file_path === "string") paths.push(input.file_path);
        if (typeof input.path === "string") paths.push(input.path);
      }
    }
  }
  return paths;
}

const worktreeOf = (thread: Thread): Effect.Effect<WorktreeWorkspace, GitError> =>
  thread.workspace.kind === "worktree"
    ? Effect.succeed(thread.workspace)
    : Effect.fail(new GitError({ stderr: "this thread works in the project folder, not in a worktree" }));

export const make = (options: HandoffServiceOptions = {}) =>
  Effect.gen(function* () {
    const threads = yield* ThreadService;
    const summarizer = yield* CompactionSummarizer;

    const ctx: ShipGitContext = {
      env: options.env ?? process.env,
      ...(options.gitTimeoutMs === undefined ? {} : { timeoutMs: options.gitTimeoutMs }),
      ...(options.longTimeoutMs === undefined ? {} : { longTimeoutMs: options.longTimeoutMs }),
    };
    const summaryTimeoutMs = options.summaryTimeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS;

    const optionalToken = resolveGitHubToken(options.token).pipe(
      Effect.map((value): string | null => value),
      Effect.catch(() => Effect.succeed(null)),
    );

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

    // ---- handoff.prepare ----

    const prepare: HandoffServiceShape["prepare"] = (threadId) =>
      Effect.gen(function* () {
        const detail = yield* threads.get(threadId);
        const { thread, messages } = detail;
        const cwd = thread.workspace.path;

        // Git inspection: non-git folders still allow preparing a handoff (without repo/branch).
        let repo: string | undefined;
        let branch: string | undefined;
        let dirty = false;
        let unpushedCommits = 0;
        let gitFilePaths: ReadonlyArray<string> = [];

        const statusAttempt = yield* gitRead(async () => {
          const parsed = await readStatus(ctx, cwd);
          const remote = await originUrl(ctx, cwd);
          const githubRef = parseGitHubRemote(remote);
          let ahead = parsed.ahead;
          if (parsed.upstream === null && thread.workspace.kind === "worktree") {
            ahead = await commitsSince(ctx, cwd, thread.workspace.baseRef);
          }
          return {
            parsed,
            repo: githubRef === null ? undefined : `${githubRef.owner}/${githubRef.repo}`,
            ahead,
          };
        }).pipe(
          Effect.map((value) => Option.some(value)),
          Effect.catch(() => Effect.succeed(Option.none())),
        );

        if (Option.isSome(statusAttempt)) {
          const gitInfo = statusAttempt.value;
          repo = gitInfo.repo;
          if (gitInfo.parsed.branch !== "" && gitInfo.parsed.branch !== "HEAD") {
            branch = gitInfo.parsed.branch;
          }
          dirty = gitInfo.parsed.files.length > 0;
          unpushedCommits = gitInfo.ahead;
          gitFilePaths = gitInfo.parsed.files.filter((file) => file.status !== "deleted").map((file) => file.path);
        }

        const candidatePaths = [...gitFilePaths, ...extractReferencedPaths(messages)];
        const suggestedFiles = yield* Effect.promise(() => inspectSuggestedFiles(cwd, candidatePaths));

        // Structured summary via M1's CompactionSummarizer (Haiku 5.5 API or provider hidden turn),
        // with a clean deterministic fallback that never dumps the raw transcript.
        const fallbackObjective = thread.issue?.title.trim() || thread.title.trim() || "Continuar caso da thread";
        const previous = lastSummary(messages);
        const transcript = buildTranscript(messages);
        const fallbackSummary: HandoffSummary =
          previous !== undefined
            ? parseStructuredSummary(previous, fallbackObjective)
            : { objective: fallbackObjective, done: "", remaining: "" };

        let summary: HandoffSummary = fallbackSummary;
        let generatedBy: HandoffGeneratedBy = "fallback";

        const hasMaterial =
          transcript.trim() !== "" || previous !== undefined || thread.providerSessionId !== undefined;

        if (hasMaterial) {
          const generated = yield* Effect.tryPromise({
            try: () =>
              summarizer.summarize({
                threadId: thread.id,
                cwd,
                model: thread.model,
                ...(thread.providerSessionId === undefined ? {} : { sessionId: thread.providerSessionId }),
                ...(previous === undefined ? {} : { previousSummary: previous }),
                transcript,
              }),
            catch: (cause) => cause,
          }).pipe(
            Effect.timeoutOption(summaryTimeoutMs),
            Effect.catch(() =>
              Effect.logWarning("handoff.summary.failed").pipe(
                Effect.annotateLogs({ threadId: thread.id }),
                Effect.as(Option.none()),
              ),
            ),
          );

          if (Option.isSome(generated)) {
            summary = parseStructuredSummary(generated.value.summary, fallbackObjective);
            generatedBy = generated.value.via;
          }
        }

        return {
          threadId: thread.id,
          ...(repo === undefined ? {} : { repo }),
          ...(branch === undefined ? {} : { branch }),
          dirty,
          unpushedCommits,
          summary,
          suggestedFiles,
          generatedBy,
        } satisfies HandoffPrepared;
      }).pipe(Effect.withSpan("HandoffService.prepare"));

    // ---- handoff.pushBranch ----

    const pushBranch: HandoffServiceShape["pushBranch"] = (input) =>
      locked(
        input.threadId,
        Effect.gen(function* () {
          const thread = yield* threads.find(input.threadId);
          const workspace = yield* worktreeOf(thread);
          const cwd = workspace.path;

          const remote = yield* gitRead(() => originUrl(ctx, cwd));
          if (remote === null) return yield* Effect.fail(new NoRemote());

          const parsed = yield* gitRead(() => readStatus(ctx, cwd));
          const conflicts = parsed.files.filter((file) => file.status === "conflicted");
          if (conflicts.length > 0) {
            return yield* Effect.fail(new MergeConflict({ files: conflicts.map((file) => file.path) }));
          }

          const dirty = parsed.files.length > 0;
          const commitMessage = input.commitMessage?.trim() ?? "";

          if (dirty) {
            if (commitMessage !== "") {
              yield* gitStep(() => stageAll(ctx, cwd));
              yield* gitStep(() => commit(ctx, cwd, commitMessage));
            } else if (input.allowDirty !== true) {
              // Never commit silently on a dirty worktree: require explicit owner choice.
              return yield* Effect.fail(new WorktreeDirty());
            }
          }

          const auth = yield* optionalToken;
          yield* gitStep(() => push(ctx, cwd, workspace.branch, auth));
          const sha = yield* gitRead(() => headSha(ctx, cwd));

          return {
            branch: workspace.branch,
            commitSha: sha,
            pushed: true as const,
          } satisfies HandoffPushBranchResult;
        }),
      ).pipe(Effect.withSpan("HandoffService.pushBranch"));

    // ---- handoff.readExcerpts ----

    const readExcerpts: HandoffServiceShape["readExcerpts"] = (input) =>
      Effect.gen(function* () {
        const thread = yield* threads.find(input.threadId);
        const files = yield* Effect.tryPromise({
          try: () => readSafeExcerpts(thread.workspace.path, input.paths),
          catch: (cause) => cause,
        }).pipe(
          Effect.catch((cause) => {
            if (cause instanceof InvalidPath || cause instanceof NotFound) {
              return Effect.fail(cause);
            }
            return Effect.die(cause);
          }),
        );
        return { files };
      }).pipe(Effect.withSpan("HandoffService.readExcerpts"));

    // ---- handoff.recordSent ----

    const recordSent: HandoffServiceShape["recordSent"] = (input) =>
      locked(
        input.threadId,
        Effect.gen(function* () {
          const detail = yield* threads.get(input.threadId);
          for (const message of detail.messages) {
            if (message.role !== "system") continue;
            const match = message.parts.some(
              (part) => part.type === "marker" && part.kind === "handed-off" && part.handoffId === input.handoffId,
            );
            if (match) {
              return { messageId: message.id };
            }
          }
          const saved = yield* threads.addSystemPart(input.threadId, {
            type: "marker",
            kind: "handed-off",
            botName: input.botName,
            projectName: input.projectName,
            handoffId: input.handoffId,
          });
          return { messageId: saved.id };
        }),
      ).pipe(Effect.withSpan("HandoffService.recordSent"));

    return HandoffService.of({ prepare, pushBranch, readExcerpts, recordSent });
  });

export const layer = (options: HandoffServiceOptions = {}) => Layer.effect(HandoffService, make(options));
