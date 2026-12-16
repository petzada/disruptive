/**
 * PR watch (issue 1.7.3, spec m1/07 §CI e reviews de volta ao agente; docs/contracts/ade-rpc.md §PR).
 *
 * For each thread whose PR is open (`Thread.pr.state = "open"`, on a project with a GitHub remote),
 * the watcher reads GitHub every `intervalMs` (60 s): the PR (open/closed/merged, draft, mergeable),
 * the checks of the head commit (check runs + commit statuses → pending/passing/failing) and the
 * reviews and review comments. After each read:
 * - the state is saved per thread (`pr_watch`), with the highest review/comment ids already
 *   announced, so a restart never notifies the same review twice;
 * - the thread gets the summary (`ThreadService.setPr` → `thread.updated`);
 * - a change is broadcast as `pr.updated {threadId, pr, notify?}` (ephemeral: the full state is in
 *   `pr.status`), with `notify` when the CI turned red or new reviews/comments arrived;
 * - a closed or merged PR is recorded once more and then no longer read. A merge calls the
 *   `onPrMerged` extension point (the worktree cleanup of M1-02, issue #31, plugs in there).
 *
 * Errors back off: a rate limit stops every read until it lifts (or 15 min when GitHub does not
 * say), other failures double the wait of that thread (up to 15 min). Lists use ETags.
 *
 * `pr.fixFailures` ("Corrigir") builds the message with the failed checks (end of the Actions log,
 * 200 lines) and the reviews and comments not yet sent, and puts it in the thread queue
 * (`delivery: "auto"`).
 *
 * The flow (watch → report → "Corrigir") follows T3 Code's `orchestration-v2/pullRequestWatch.ts`,
 * rewritten for this contract: no wake limits, no bot-loop heuristics, REST instead of GraphQL.
 */
import {
  type Busy,
  type GitHubAuthMissing,
  GitHubError,
  type GitHubRateLimited,
  NoRemote,
  NotFound,
  type PrNotify,
  type ProviderNotInstalled,
  type ProviderNotLoggedIn,
  type PrReview,
  type PrReviewComment,
  type PrStatus,
  type ThreadPr,
} from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { type GitHubRepoRef, parseGitHubRemote, rateLimitedOf } from "../git/pullRequests.ts";
import { type GitHubTokenSource, resolveGitHubToken } from "../github/auth.ts";
import { type GitHubClient, makeGitHubClient } from "../github/client.ts";
import { Orchestrator } from "../orchestration/Orchestrator.ts";
import { ProjectEvents } from "../project/ProjectEvents.ts";
import { ThreadService } from "../thread/ThreadService.ts";
import { buildFixMessage, redactSecrets } from "./fixMessage.ts";
import { type CheckDetail, makePrReader, type PullReading, rollUpChecks } from "./prGitHub.ts";
import { makeReview, type ReviewGit, type ReviewService } from "./review.ts";

export const DEFAULT_INTERVAL_MS = 60_000;
/** How often the loop looks for due threads. */
export const DEFAULT_TICK_MS = 10_000;
/** Longest wait between reads after errors, and the pause of a rate limit without a reset time. */
export const MAX_BACKOFF_MS = 15 * 60_000;

export interface PrWatchOptions {
  readonly reviewGit?: ReviewGit;
  /** GitHub token sources (env > gh > keyring). */
  readonly token?: GitHubTokenSource;
  /** The shared GitHub client; otherwise a new one. */
  readonly client?: GitHubClient;
  /** Between two reads of an open PR. Default 60 s. */
  readonly intervalMs?: number;
  /** Between two sweeps of the loop. Default 10 s. */
  readonly tickMs?: number;
  /** Starts the background loop with the layer. Default `true` (tests call `sweep` by hand). */
  readonly autoStart?: boolean;
  /** Clock in ms since the epoch (tests). Default `Date.now`. */
  readonly now?: () => number;
  /**
   * Extension point for a merged PR: called once, after the thread is marked `merged`. Default:
   * nothing. The worktree cleanup of M1-02 (issue #31, `onPrMerged(threadId)` of
   * `thread/lifecycle.ts`) is meant to be passed here through `AppOptions.prWatch.onPrMerged` in
   * `server.ts`. Its failures are logged and ignored.
   */
  readonly onPrMerged?: (threadId: string) => Promise<void>;
}

type ReadError = NotFound | NoRemote | GitHubAuthMissing | GitHubError | GitHubRateLimited;

export interface PrWatcherShape {
  readonly review: ReviewService;
  /** The last state; reads GitHub first when it is older than the interval (open PRs only). */
  readonly status: (threadId: string) => Effect.Effect<PrStatus, ReadError>;
  /** "Corrigir": the failures and pending reviews go to the thread queue. */
  readonly fixFailures: (
    threadId: string,
  ) => Effect.Effect<
    { readonly sent: boolean; readonly messageId?: string; readonly queued?: boolean },
    ReadError | ProviderNotInstalled | ProviderNotLoggedIn | Busy
  >;
  /** One pass over the due threads (the loop calls it every `tickMs`). Never fails. */
  readonly sweep: Effect.Effect<void>;
}

export class PrWatcher extends Context.Service<PrWatcher, PrWatcherShape>()("disruptive/ade/PrWatcher") {}

interface WatchRow {
  readonly thread_id: string;
  readonly pr_number: number;
  readonly status: string | null;
  readonly reviews: string;
  readonly comments: string;
  readonly seen_review_id: number;
  readonly seen_comment_id: number;
  readonly sent_review_id: number;
  readonly sent_comment_id: number;
  readonly next_at: string;
  readonly failures: number;
}

interface CandidateRow {
  readonly id: string;
  readonly pr: string;
  readonly remote_url: string | null;
}

interface Saved {
  readonly status: PrStatus;
  readonly reviews: ReadonlyArray<PrReview>;
  readonly comments: ReadonlyArray<PrReviewComment>;
  readonly sentReviewId: number;
  readonly sentCommentId: number;
}

const iso = (ms: number) => new Date(ms).toISOString();
const maxId = (items: ReadonlyArray<{ readonly id: number }>, floor: number) =>
  items.reduce((max, item) => Math.max(max, item.id), floor);

/** A review that asks for something: changes requested, or a comment with text. */
const asksForChanges = (review: PrReview) =>
  review.state === "changesRequested" || (review.state === "commented" && review.body.trim() !== "");

/** The latest review of each reviewer (empty "commented" containers of line comments left out). */
const latestPerReviewer = (reviews: ReadonlyArray<PrReview>) => {
  const latest = new Map<string, PrReview>();
  for (const review of reviews) {
    if (review.state === "pending") continue;
    if (review.state === "commented" && review.body.trim() === "") continue;
    latest.set(review.author, review);
  }
  return [...latest.values()].sort((a, b) => a.id - b.id);
};

const pendingOf = (
  reviews: ReadonlyArray<PrReview>,
  comments: ReadonlyArray<PrReviewComment>,
  sentReviewId: number,
  sentCommentId: number,
) => ({
  pendingReviews: reviews.filter((review) => review.id > sentReviewId && asksForChanges(review)),
  pendingComments: comments.filter((comment) => comment.id > sentCommentId),
});

/** The state without the read time, to tell whether anything changed. */
const comparable = (status: PrStatus) => JSON.stringify({ ...status, checkedAt: "" });

const publicCheck = (check: CheckDetail) => ({
  name: check.name,
  status: check.status,
  kind: check.kind,
  ...(check.url === undefined ? {} : { url: check.url }),
});

export const make = (options: PrWatchOptions = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threads = yield* ThreadService;
    const orchestrator = yield* Orchestrator;
    const events = yield* ProjectEvents;
    const client = options.client ?? makeGitHubClient();
    const reader = makePrReader(client);
    const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    const tickMs = options.tickMs ?? DEFAULT_TICK_MS;
    const now = options.now ?? Date.now;
    const token = resolveGitHubToken(options.token);
    /** Every read waits until then after a rate limit (the limit is per token, not per PR). */
    let pausedUntil = 0;
    /** Check details (job ids) of the last read, for the logs of "Corrigir". */
    const lastChecks = new Map<string, ReadonlyArray<CheckDetail>>();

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

    const selectWatch = (threadId: string) =>
      sql<WatchRow>`SELECT * FROM pr_watch WHERE thread_id = ${threadId}`.pipe(
        Effect.orDie,
        Effect.map((rows) => rows[0] ?? null),
      );

    const savedOf = (row: WatchRow | null, prNumber: number): Saved | null => {
      if (row === null || row.status === null || row.pr_number !== prNumber) return null;
      const status = JSON.parse(row.status) as PrStatus;
      return {
        status,
        reviews: JSON.parse(row.reviews) as ReadonlyArray<PrReview>,
        comments: JSON.parse(row.comments) as ReadonlyArray<PrReviewComment>,
        sentReviewId: row.sent_review_id,
        sentCommentId: row.sent_comment_id,
      };
    };

    /** The thread's PR and its GitHub repository. */
    const targetOf = (threadId: string) =>
      Effect.gen(function* () {
        const thread = yield* threads.find(threadId);
        if (thread.pr === undefined) return yield* Effect.fail(new NotFound());
        const rows = yield* sql<{ readonly remote_url: string | null }>`
          SELECT remote_url FROM projects WHERE id = ${thread.projectId}
        `.pipe(Effect.orDie);
        const ref = parseGitHubRemote(rows[0]?.remote_url ?? null);
        if (ref === null) return yield* Effect.fail(new NoRemote());
        return { pr: thread.pr, ref };
      });

    const isRateLimit = (error: GitHubError) => /rate limit exceeded/i.test(error.message);

    /** Records a failed read and when to try again. */
    const recordFailure = (threadId: string, prNumber: number, error: ReadError) =>
      Effect.gen(function* () {
        const at = now();
        const row = yield* selectWatch(threadId);
        const failures = (row?.pr_number === prNumber ? row.failures : 0) + 1;
        let nextAt = at + Math.min(intervalMs * 2 ** (failures - 1), MAX_BACKOFF_MS);
        if (error._tag === "GitHubError" && isRateLimit(error)) {
          const resetAt = Date.parse(/resets at (\S+)/.exec(error.message)?.[1] ?? "");
          pausedUntil = Number.isFinite(resetAt) && resetAt > at ? resetAt : at + MAX_BACKOFF_MS;
          nextAt = Math.max(nextAt, pausedUntil);
        }
        const message = error._tag === "GitHubError" ? `GitHubError ${error.status}: ${error.message}` : error._tag;
        if (row === null) {
          yield* sql`
            INSERT INTO pr_watch (thread_id, pr_number, next_at, failures, last_error, updated_at)
            VALUES (${threadId}, ${prNumber}, ${iso(nextAt)}, ${failures}, ${message}, ${iso(at)})
          `.pipe(Effect.orDie);
        } else {
          yield* sql`
            UPDATE pr_watch SET next_at = ${iso(nextAt)}, failures = ${failures}, last_error = ${message},
              updated_at = ${iso(at)}
            WHERE thread_id = ${threadId}
          `.pipe(Effect.orDie);
        }
        yield* Effect.logWarning("prWatch.readFailed").pipe(
          Effect.annotateLogs({ threadId, number: prNumber, error: error._tag, failures }),
        );
      });

    /** What changed since the last read that deserves a system notification. */
    const notifyOf = (
      previous: PrStatus | null,
      reading: PullReading,
      checks: PrStatus["checks"],
      seenReviewId: number,
      seenCommentId: number,
      firstRead: boolean,
    ): PrNotify | undefined => {
      const reasons: Array<"ciFailed" | "review"> = [];
      const failed = reading.checks.filter((check) => check.status === "failed").map((check) => check.name);
      if (checks === "failing") {
        const before =
          previous === null || previous.headSha !== reading.pull.headSha
            ? []
            : previous.checkList.filter((check) => check.status === "failed").map((check) => check.name);
        if (failed.some((name) => !before.includes(name))) reasons.push("ciFailed");
      }
      const reviewers = new Set<string>();
      if (!firstRead) {
        for (const review of reading.reviews) {
          if (
            review.id > seenReviewId &&
            review.state !== "pending" &&
            (review.state !== "commented" || review.body.trim() !== "")
          ) {
            reviewers.add(review.author);
          }
        }
        for (const comment of reading.comments) if (comment.id > seenCommentId) reviewers.add(comment.author);
      }
      if (reviewers.size > 0) reasons.push("review");
      if (reasons.length === 0) return undefined;
      return { reasons, failedChecks: reasons.includes("ciFailed") ? failed : [], reviewers: [...reviewers] };
    };

    const notifyMerged = (threadId: string) =>
      Effect.gen(function* () {
        const hook = options.onPrMerged;
        if (hook !== undefined) {
          yield* Effect.tryPromise(() => hook(threadId)).pipe(
            Effect.catch(() => Effect.logWarning("prWatch.onPrMergedFailed").pipe(Effect.annotateLogs({ threadId }))),
          );
        }
      });
    const review = yield* makeReview(client, options, locked, (threadId, status) =>
      Effect.gen(function* () {
        const saved = savedOf(yield* selectWatch(threadId), status.number);
        const merged = { ...status, reviews: saved?.status.reviews ?? [] };
        yield* sql`INSERT INTO pr_watch (thread_id,pr_number,status,next_at,updated_at)
        VALUES (${threadId},${status.number},${JSON.stringify(merged)},${status.checkedAt},${status.checkedAt})
        ON CONFLICT(thread_id) DO UPDATE SET pr_number=excluded.pr_number,status=excluded.status,updated_at=excluded.updated_at,failures=0,last_error=NULL`.pipe(
          Effect.orDie,
        );
        yield* events.publishEphemeral("pr.updated", { threadId, pr: merged });
        yield* notifyMerged(threadId);
      }),
    );

    /** Reads the PR now, saves it, updates the thread and broadcasts the change. */
    const poll = (threadId: string, ref: GitHubRepoRef, threadPr: ThreadPr) =>
      Effect.gen(function* () {
        const auth = yield* token;
        const reading = yield* reader.read(auth, ref, threadPr.number);
        const at = now();
        const row = yield* selectWatch(threadId);
        const sameRow = row !== null && row.pr_number === threadPr.number;
        const saved = savedOf(row, threadPr.number);
        const previous = saved?.status ?? null;
        const firstRead = !sameRow || row.status === null;
        const seenReviewId = sameRow ? row.seen_review_id : 0;
        const seenCommentId = sameRow ? row.seen_comment_id : 0;
        const sentReviewId = sameRow ? row.sent_review_id : 0;
        const sentCommentId = sameRow ? row.sent_comment_id : 0;

        const checks = rollUpChecks(reading.checks);
        const { pendingReviews, pendingComments } = pendingOf(
          reading.reviews,
          reading.comments,
          sentReviewId,
          sentCommentId,
        );
        const { pull } = reading;
        const status: PrStatus = {
          number: pull.number,
          url: pull.url,
          state: pull.state,
          draft: pull.draft,
          mergeable: pull.mergeable,
          ...(pull.mergeableState === undefined ? {} : { mergeableState: pull.mergeableState }),
          headSha: pull.headSha,
          checks,
          checkList: reading.checks.map(publicCheck),
          reviews: latestPerReviewer(reading.reviews),
          pendingComments,
          pendingReviews,
          canFix: checks === "failing" || pendingComments.length > 0 || pendingReviews.length > 0,
          checkedAt: iso(at),
          ...(pull.mergedAt === undefined ? {} : { mergedAt: pull.mergedAt }),
        };
        const notify = notifyOf(previous, reading, checks, seenReviewId, seenCommentId, firstRead);
        const nextSeenReview = maxId(reading.reviews, seenReviewId);
        const nextSeenComment = maxId(reading.comments, seenCommentId);
        const nextAt = Math.max(at + intervalMs, pausedUntil);
        const statusJson = JSON.stringify(status);
        const reviewsJson = JSON.stringify(reading.reviews);
        const commentsJson = JSON.stringify(reading.comments);
        if (row === null) {
          yield* sql`
            INSERT INTO pr_watch (thread_id, pr_number, status, reviews, comments, seen_review_id, seen_comment_id,
              sent_review_id, sent_comment_id, next_at, failures, last_error, updated_at)
            VALUES (${threadId}, ${pull.number}, ${statusJson}, ${reviewsJson}, ${commentsJson}, ${nextSeenReview},
              ${nextSeenComment}, 0, 0, ${iso(nextAt)}, 0, NULL, ${iso(at)})
          `.pipe(Effect.orDie);
        } else {
          yield* sql`
            UPDATE pr_watch SET pr_number = ${pull.number}, status = ${statusJson}, reviews = ${reviewsJson},
              comments = ${commentsJson}, seen_review_id = ${nextSeenReview}, seen_comment_id = ${nextSeenComment},
              sent_review_id = ${sentReviewId}, sent_comment_id = ${sentCommentId}, next_at = ${iso(nextAt)},
              failures = 0, last_error = NULL, updated_at = ${iso(at)}
            WHERE thread_id = ${threadId}
          `.pipe(Effect.orDie);
        }
        lastChecks.set(threadId, reading.checks);

        yield* threads
          .setPr({ id: threadId, pr: { number: pull.number, url: pull.url, state: pull.state, checks } })
          .pipe(Effect.catchTag("NotFound", () => Effect.void));

        const changed = previous === null || comparable(previous) !== comparable(status);
        if (changed || notify !== undefined) {
          yield* events.publishEphemeral("pr.updated", {
            threadId,
            pr: status,
            ...(notify === undefined ? {} : { notify }),
          });
        }
        if (pull.state === "merged" && previous?.state !== "merged") {
          yield* Effect.logInfo("prWatch.merged").pipe(Effect.annotateLogs({ threadId, number: pull.number }));
          yield* notifyMerged(threadId);
        }
        return status;
      }).pipe(Effect.withSpan("PrWatcher.poll"));

    /** `poll`, with failures recorded (backoff) and the rate limit as `GitHubRateLimited`. */
    const pollRecorded = (threadId: string, ref: GitHubRepoRef, threadPr: ThreadPr) =>
      locked(
        threadId,
        Effect.suspend(() =>
          now() < pausedUntil
            ? Effect.fail(
                new GitHubError({
                  status: 429,
                  message: `GitHub API rate limit exceeded; resets at ${iso(pausedUntil)}`,
                }),
              )
            : poll(threadId, ref, threadPr),
        ).pipe(
          Effect.tapError((error) => recordFailure(threadId, threadPr.number, error)),
          Effect.mapError((error) => (error._tag === "GitHubError" ? rateLimitedOf(error) : error)),
        ),
      );

    const status: PrWatcherShape["status"] = (threadId) =>
      Effect.gen(function* () {
        const { pr, ref } = yield* targetOf(threadId);
        const saved = savedOf(yield* selectWatch(threadId), pr.number);
        if (saved !== null) {
          const age = now() - Date.parse(saved.status.checkedAt);
          if (saved.status.state !== "open" || age < intervalMs) return saved.status;
        }
        return yield* pollRecorded(threadId, ref, pr);
      }).pipe(Effect.withSpan("PrWatcher.status"));

    const fixFailures: PrWatcherShape["fixFailures"] = (threadId) =>
      Effect.gen(function* () {
        const { pr, ref } = yield* targetOf(threadId);
        // Always fresh: the CI may have finished since the last read.
        const current = pr.state === "open" ? yield* pollRecorded(threadId, ref, pr) : yield* status(threadId);
        const row = yield* selectWatch(threadId);
        if (row === null) return { sent: false };
        const auth = yield* token;
        const details = lastChecks.get(threadId) ?? [];
        const failed = details.filter((check) => check.status === "failed");
        const failedChecks = yield* Effect.forEach(
          failed,
          (check) =>
            reader.jobLog(auth, ref, check).pipe(
              Effect.catch((error: GitHubError) =>
                Effect.logWarning("prWatch.logUnavailable").pipe(
                  Effect.annotateLogs({ threadId, check: check.name, status: error.status }),
                  Effect.as(null),
                ),
              ),
              Effect.map((log) => ({ name: check.name, ...(check.url === undefined ? {} : { url: check.url }), log })),
            ),
          { concurrency: 3 },
        );
        const text = buildFixMessage({
          prNumber: current.number,
          prUrl: current.url,
          failedChecks,
          reviews: current.pendingReviews,
          comments: current.pendingComments,
          token: auth,
        });
        if (text === null) return { sent: false };
        const result = yield* orchestrator.send({
          threadId,
          parts: [{ type: "text", text: redactSecrets(text, auth) }],
          delivery: "auto",
        });
        // What was sent is no longer pending.
        const sentReviewId = maxId(current.pendingReviews, row.sent_review_id);
        const sentCommentId = maxId(current.pendingComments, row.sent_comment_id);
        const after: PrStatus = {
          ...current,
          pendingReviews: [],
          pendingComments: [],
          canFix: current.checks === "failing",
        };
        yield* sql`
          UPDATE pr_watch SET sent_review_id = ${sentReviewId}, sent_comment_id = ${sentCommentId},
            status = ${JSON.stringify(after)}, updated_at = ${iso(now())}
          WHERE thread_id = ${threadId}
        `.pipe(Effect.orDie);
        yield* events.publishEphemeral("pr.updated", { threadId, pr: after });
        yield* Effect.logInfo("prWatch.fixSent").pipe(
          Effect.annotateLogs({ threadId, checks: failed.length, comments: current.pendingComments.length }),
        );
        return { sent: true, messageId: result.messageId, queued: result.queued };
      }).pipe(Effect.withSpan("PrWatcher.fixFailures"));

    const sweep: PrWatcherShape["sweep"] = Effect.gen(function* () {
      const at = now();
      if (at < pausedUntil) return;
      const candidates = yield* sql<
        CandidateRow & { readonly next_at: string | null; readonly pr_number: number | null }
      >`
        SELECT t.id, t.pr, p.remote_url, w.next_at, w.pr_number
        FROM threads t
        JOIN projects p ON p.id = t.project_id
        LEFT JOIN pr_watch w ON w.thread_id = t.id
        WHERE t.pr IS NOT NULL AND json_extract(t.pr, '$.state') = 'open'
      `.pipe(Effect.orDie);
      for (const candidate of candidates) {
        const ref = parseGitHubRemote(candidate.remote_url);
        if (ref === null) continue;
        const pr = JSON.parse(candidate.pr) as ThreadPr;
        const due =
          candidate.next_at === null || candidate.pr_number !== pr.number || Date.parse(candidate.next_at) <= at;
        if (!due) continue;
        yield* pollRecorded(candidate.id, ref, pr).pipe(Effect.ignore);
        if (now() < pausedUntil) return;
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("prWatch.sweepFailed").pipe(Effect.annotateLogs({ cause: redactSecrets(String(cause)) })),
      ),
      Effect.withSpan("PrWatcher.sweep"),
    );

    if (options.autoStart ?? true) {
      yield* Effect.forkScoped(Effect.forever(Effect.andThen(sweep, Effect.sleep(tickMs))));
    }

    return PrWatcher.of({ status, fixFailures, sweep, review });
  });

/** `PrWatcher` over the database, the threads, the orchestrator (queue) and the live events. */
export const layer = (options: PrWatchOptions = {}) => Layer.effect(PrWatcher, make(options));
