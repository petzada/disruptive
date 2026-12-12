/**
 * Reading a pull request from the GitHub REST API for the PR watch: the PR, the checks of its head
 * commit (check runs and commit statuses), its reviews and review comments, and the logs of failed
 * GitHub Actions jobs. Only GitHub.
 *
 * Every list read sends the ETag of the previous answer (`If-None-Match`): a `304` reuses the cached
 * value and does not count against the rate limit. The cache lives in memory (after a restart the
 * first read is a full one).
 */
import {
  GitHubError,
  type PrCheck,
  type PrChecksState,
  type PrReview,
  type PrReviewComment,
  type PrState,
} from "@disruptive/contracts";
import * as Effect from "effect/Effect";
import type { GitHubRepoRef } from "../git/pullRequests.ts";
import { type GitHubClient, nextLink } from "../github/client.ts";

export interface PullSnapshot {
  readonly number: number;
  readonly url: string;
  readonly state: PrState;
  readonly draft: boolean;
  readonly mergeable: boolean | null;
  readonly mergeableState?: string;
  readonly headSha: string;
  readonly mergedAt?: string;
}

/** A check with what is needed to find its logs (only for check runs). */
export interface CheckDetail extends PrCheck {
  readonly checkRunId?: number;
  readonly checkSuiteId?: number;
  /** The check run comes from GitHub Actions (it has job logs). */
  readonly actions?: boolean;
  /** The Actions job id, when the details URL names it. */
  readonly jobId?: number;
}

/** A review with GitHub's raw state, kept for the notification and the "Corrigir" message. */
export type ReviewDetail = PrReview;

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const login = (value: unknown): string => str(record(value)?.login) ?? "desconhecido";

export const repoPath = (ref: GitHubRepoRef) =>
  `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`;

export function toPullSnapshot(body: unknown): PullSnapshot | null {
  const pr = record(body);
  if (pr === null) return null;
  const number = num(pr.number);
  const url = str(pr.html_url);
  const headSha = str(record(pr.head)?.sha);
  if (number === undefined || url === undefined || headSha === undefined) return null;
  const mergedAt = str(pr.merged_at);
  const state: PrState =
    pr.merged === true || mergedAt !== undefined ? "merged" : pr.state === "closed" ? "closed" : "open";
  const mergeableState = str(pr.mergeable_state);
  return {
    number,
    url,
    state,
    draft: pr.draft === true,
    mergeable: typeof pr.mergeable === "boolean" ? pr.mergeable : null,
    ...(mergeableState === undefined ? {} : { mergeableState }),
    headSha,
    ...(mergedAt === undefined ? {} : { mergedAt }),
  };
}

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled", "startup_failure"]);
const PASSED_CONCLUSIONS = new Set(["success", "neutral", "skipped", "stale"]);

/** `pending` while it runs or waits (also `action_required`), `failed`/`passed` once it finishes. */
export function checkRunStatus(status: unknown, conclusion: unknown): PrCheck["status"] {
  if (status !== "completed") return "pending";
  if (typeof conclusion === "string" && FAILED_CONCLUSIONS.has(conclusion)) return "failed";
  if (typeof conclusion === "string" && PASSED_CONCLUSIONS.has(conclusion)) return "passed";
  return "pending";
}

const jobIdOf = (url: string | undefined): number | undefined => {
  const match = url === undefined ? null : /\/actions\/runs\/\d+\/job(?:s)?\/(\d+)/.exec(url);
  return match?.[1] ? Number(match[1]) : undefined;
};

/** Check runs of the head commit; reruns share a name, so only the latest (highest id) of each counts. */
export function toCheckRuns(body: unknown): ReadonlyArray<CheckDetail> {
  const runs = record(body)?.check_runs;
  if (!Array.isArray(runs)) return [];
  const latest = new Map<string, { id: number; check: CheckDetail }>();
  for (const raw of runs) {
    const run = record(raw);
    const name = str(run?.name);
    const id = num(run?.id);
    if (run === null || name === undefined || id === undefined) continue;
    const url = str(run.html_url) ?? str(run.details_url);
    const detailsUrl = str(run.details_url);
    const actions = str(record(run.app)?.slug) === "github-actions";
    const suite = num(record(run.check_suite)?.id);
    const jobId = jobIdOf(detailsUrl) ?? jobIdOf(url) ?? (actions ? id : undefined);
    const check: CheckDetail = {
      name,
      status: checkRunStatus(run.status, run.conclusion),
      kind: "checkRun",
      ...(url === undefined ? {} : { url }),
      checkRunId: id,
      ...(suite === undefined ? {} : { checkSuiteId: suite }),
      actions,
      ...(jobId === undefined ? {} : { jobId }),
    };
    const previous = latest.get(name);
    if (previous === undefined || previous.id < id) latest.set(name, { id, check });
  }
  return [...latest.values()].map((entry) => entry.check);
}

/** Commit statuses (the combined status already keeps the latest of each context). */
export function toStatusChecks(body: unknown): ReadonlyArray<CheckDetail> {
  const statuses = record(body)?.statuses;
  if (!Array.isArray(statuses)) return [];
  const checks: Array<CheckDetail> = [];
  for (const raw of statuses) {
    const status = record(raw);
    const name = str(status?.context);
    if (status === null || name === undefined) continue;
    const state = status.state;
    const url = str(status.target_url);
    checks.push({
      name,
      status: state === "success" ? "passed" : state === "failure" || state === "error" ? "failed" : "pending",
      kind: "status",
      ...(url === undefined ? {} : { url }),
    });
  }
  return checks;
}

/** Any failed → `failing`; else any pending → `pending`; else `passing`; no check → `none`. */
export function rollUpChecks(checks: ReadonlyArray<PrCheck>): PrChecksState {
  if (checks.length === 0) return "none";
  if (checks.some((check) => check.status === "failed")) return "failing";
  if (checks.some((check) => check.status === "pending")) return "pending";
  return "passing";
}

const REVIEW_STATES: Record<string, PrReview["state"]> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changesRequested",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
  PENDING: "pending",
};

/** Longest review or comment text kept (the rest is cut). */
export const MAX_BODY_CHARS = 4000;
const clip = (text: string) => (text.length > MAX_BODY_CHARS ? `${text.slice(0, MAX_BODY_CHARS)}…` : text);

export function toReviews(body: unknown): ReadonlyArray<ReviewDetail> {
  if (!Array.isArray(body)) return [];
  const reviews: Array<ReviewDetail> = [];
  for (const raw of body) {
    const review = record(raw);
    const id = num(review?.id);
    const state = REVIEW_STATES[str(review?.state) ?? ""];
    if (review === null || id === undefined || state === undefined) continue;
    const url = str(review.html_url);
    const submittedAt = str(review.submitted_at);
    reviews.push({
      id,
      author: login(review.user),
      state,
      body: clip(str(review.body) ?? ""),
      ...(url === undefined ? {} : { url }),
      ...(submittedAt === undefined ? {} : { submittedAt }),
    });
  }
  return reviews.sort((a, b) => a.id - b.id);
}

export function toReviewComments(body: unknown): ReadonlyArray<PrReviewComment> {
  if (!Array.isArray(body)) return [];
  const comments: Array<PrReviewComment> = [];
  for (const raw of body) {
    const comment = record(raw);
    const id = num(comment?.id);
    const path = str(comment?.path);
    if (comment === null || id === undefined || path === undefined) continue;
    const line = num(comment.line) ?? num(comment.original_line);
    const url = str(comment.html_url);
    comments.push({
      id,
      author: login(comment.user),
      path,
      ...(line === undefined ? {} : { line }),
      body: clip(str(comment.body) ?? ""),
      ...(url === undefined ? {} : { url }),
      createdAt: str(comment.created_at) ?? "",
    });
  }
  return comments.sort((a, b) => a.id - b.id);
}

export interface PullReading {
  readonly pull: PullSnapshot;
  readonly checks: ReadonlyArray<CheckDetail>;
  readonly reviews: ReadonlyArray<ReviewDetail>;
  readonly comments: ReadonlyArray<PrReviewComment>;
}

/** Pages followed after the first one of a list (reviews and comments of a very long PR). */
const MAX_EXTRA_PAGES = 9;

/** Reads of the PR watch, with an ETag cache shared by every thread. */
export const makePrReader = (client: GitHubClient) => {
  const cache = new Map<string, { readonly etag: string; readonly value: unknown }>();

  /**
   * A `GET` with `If-None-Match`. For a list, the pages after the first are followed too, and the
   * whole list is what the cache keeps (a `304` on the first page reuses it).
   */
  const cachedGet = (token: string, path: string, list: boolean) =>
    Effect.gen(function* () {
      const cached = cache.get(path);
      const response = yield* client.request(token, {
        path,
        ...(cached === undefined ? {} : { ifNoneMatch: cached.etag }),
      });
      if (response.status === 304 && cached !== undefined) return cached.value;
      let value: unknown = response.body;
      if (list && Array.isArray(value)) {
        const items: Array<unknown> = [...value];
        let next = nextLink(response.headers.get("link"));
        for (let page = 0; next !== null && page < MAX_EXTRA_PAGES; page++) {
          const more = yield* client.request(token, { path: next });
          if (Array.isArray(more.body)) items.push(...more.body);
          next = nextLink(more.headers.get("link"));
        }
        value = items;
      }
      const etag = response.headers.get("etag");
      if (etag !== null) cache.set(path, { etag, value });
      return value;
    });

  const read = (token: string, ref: GitHubRepoRef, number: number): Effect.Effect<PullReading, GitHubError> =>
    Effect.gen(function* () {
      const base = repoPath(ref);
      const pullBody = yield* cachedGet(token, `${base}/pulls/${number}`, false);
      const pull = toPullSnapshot(pullBody);
      if (pull === null) {
        return yield* Effect.fail(new GitHubError({ status: 0, message: "invalid pull request in the response" }));
      }
      const sha = encodeURIComponent(pull.headSha);
      const [runs, statuses, reviews, comments] = yield* Effect.all(
        [
          cachedGet(token, `${base}/commits/${sha}/check-runs?per_page=100`, false),
          cachedGet(token, `${base}/commits/${sha}/status?per_page=100`, false),
          cachedGet(token, `${base}/pulls/${number}/reviews?per_page=100`, true),
          cachedGet(token, `${base}/pulls/${number}/comments?per_page=100`, true),
        ],
        { concurrency: 4 },
      );
      return {
        pull,
        checks: [...toCheckRuns(runs), ...toStatusChecks(statuses)],
        reviews: toReviews(reviews),
        comments: toReviewComments(comments),
      };
    });

  /** Largest log downloaded per job (its end is what matters). */
  const LOG_MAX_CHARS = 512 * 1024;

  /**
   * Text log of the Actions job of a failed check run, or `null` when it is not available (not an
   * Actions check, logs expired or not found). The job comes from the details URL, or from the jobs
   * of the workflow run of the check suite (matched by name).
   */
  const jobLog = (token: string, ref: GitHubRepoRef, check: CheckDetail): Effect.Effect<string | null, GitHubError> =>
    Effect.gen(function* () {
      if (check.kind !== "checkRun" || check.actions !== true) return null;
      const base = repoPath(ref);
      let jobId = check.jobId;
      if (jobId === undefined && check.checkSuiteId !== undefined) {
        const runs = yield* client.request(token, {
          path: `${base}/actions/runs?check_suite_id=${check.checkSuiteId}&per_page=1`,
        });
        const workflowRuns = record(runs.body)?.workflow_runs;
        const runId = Array.isArray(workflowRuns) ? num(record(workflowRuns[0])?.id) : undefined;
        if (runId !== undefined) {
          const jobs = yield* client.request(token, {
            path: `${base}/actions/runs/${runId}/jobs?filter=latest&per_page=100`,
          });
          const list = record(jobs.body)?.jobs;
          if (Array.isArray(list)) {
            const job = list.map(record).find((candidate) => str(candidate?.name) === check.name);
            jobId = num(job?.id);
          }
        }
      }
      if (jobId === undefined) return null;
      return yield* client.download(token, `${base}/actions/jobs/${jobId}/logs`, { maxBytes: LOG_MAX_CHARS });
    });

  return { read, jobLog };
};

export type PrReader = ReturnType<typeof makePrReader>;
