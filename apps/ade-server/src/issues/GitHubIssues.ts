/**
 * `github.listIssues` and `github.getIssue` (spec m1/07 §Issue vira thread, issue 1.7.4): the open
 * issues of a project's repository (`owner/repo` from its `origin`), and one issue with its comments
 * and the first message of the thread already assembled.
 *
 * - Without a query: `GET /repos/{o}/{r}/issues?state=open&sort=updated` (pull requests, which this
 *   endpoint also returns, are left out), one page at a time.
 * - With a query: the Search API (`is:issue is:open repo:{o}/{r}`), one page at a time. `#12` or `12`
 *   also brings issue 12 itself, when it is open.
 * - The rate limit becomes `GitHubRateLimited` (with the reset time); no token is `GitHubAuthMissing`;
 *   a project without a GitHub `origin` is `NoRemote`.
 *
 * Issue content is external and not trusted: it is never logged, and the message puts it inside
 * blocks marked as data (`issueMessage.ts`).
 */
import {
  type GitHubAuthMissing,
  GitHubError,
  type GitHubIssue,
  type GitHubIssueComment,
  type GitHubIssueSummary,
  type GitHubRateLimited,
  NoRemote,
  NotFound,
} from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { type GitHubRepoRef, parseGitHubRemote, rateLimitedOf } from "../git/pullRequests.ts";
import { type GitHubTokenSource, resolveGitHubToken } from "../github/auth.ts";
import { type GitHubClient, makeGitHubClient, nextLink } from "../github/client.ts";
import { buildIssueMessage } from "./issueMessage.ts";

/** Issues per page of the list. */
export const ISSUES_PER_PAGE = 30;
/** Pages of comments read for one issue (100 each). */
const MAX_COMMENT_PAGES = 1;

export type IssueError = NotFound | NoRemote | GitHubAuthMissing | GitHubRateLimited | GitHubError;

export interface ListIssuesInput {
  readonly projectId: string;
  readonly query?: string;
  readonly page?: number;
}

export interface ListIssuesResult {
  readonly issues: ReadonlyArray<GitHubIssueSummary>;
  readonly nextPage?: number;
}

export interface GitHubIssuesShape {
  readonly listIssues: (input: ListIssuesInput) => Effect.Effect<ListIssuesResult, IssueError>;
  readonly getIssue: (input: {
    readonly projectId: string;
    readonly number: number;
  }) => Effect.Effect<GitHubIssue, IssueError>;
}

export class GitHubIssues extends Context.Service<GitHubIssues, GitHubIssuesShape>()("disruptive/ade/GitHubIssues") {}

export interface GitHubIssuesOptions {
  readonly client?: GitHubClient;
  readonly token?: GitHubTokenSource;
}

export interface GitHubIssuesDeps extends GitHubIssuesOptions {
  /** The `origin` URL of a project (`null`: no remote); `NotFound` for an unknown project. */
  readonly remoteOf: (projectId: string) => Effect.Effect<string | null, NotFound>;
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const loginOf = (value: unknown): string => str(record(value)?.login) ?? "desconhecido";

const labelsOf = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value)
    ? value.flatMap((label) => {
        const name = typeof label === "string" ? label : str(record(label)?.name);
        return name === undefined ? [] : [name];
      })
    : [];

/** An issue of the REST/Search API, or `null` for a pull request or anything malformed. */
export function toIssueSummary(raw: unknown): GitHubIssueSummary | null {
  const issue = record(raw);
  if (issue === null || issue.pull_request !== undefined) return null;
  const number = num(issue.number);
  const title = str(issue.title);
  const url = str(issue.html_url);
  if (number === undefined || title === undefined || url === undefined) return null;
  return {
    number,
    title,
    url,
    labels: labelsOf(issue.labels),
    author: loginOf(issue.user),
    comments: num(issue.comments) ?? 0,
    updatedAt: str(issue.updated_at) ?? "",
  };
}

/** The text of a search, without qualifiers that would leave the repository or the open issues. */
export function searchText(query: string): string {
  return query
    .replace(/\b(?:repo|org|user|is|state|type|in):\S*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** `#12` or `12` → 12. */
export function issueNumberOf(query: string): number | undefined {
  const match = /^#?(\d{1,9})$/.exec(query.trim());
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

const repoPath = (ref: GitHubRepoRef) => `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`;

const mapRateLimit = <A, E>(effect: Effect.Effect<A, E | GitHubError>) =>
  effect.pipe(
    Effect.catchIf(
      (error): error is GitHubError => error instanceof GitHubError,
      (error) => Effect.fail(rateLimitedOf(error)),
    ),
  );

export const make = (deps: GitHubIssuesDeps): GitHubIssuesShape => {
  const client = deps.client ?? makeGitHubClient();

  const repoOf = (projectId: string) =>
    deps.remoteOf(projectId).pipe(
      Effect.flatMap((remote) => {
        const ref = parseGitHubRemote(remote);
        return ref === null ? Effect.fail(new NoRemote()) : Effect.succeed(ref);
      }),
    );

  const summaries = (items: unknown): Array<GitHubIssueSummary> =>
    Array.isArray(items) ? items.flatMap((item) => toIssueSummary(item) ?? []) : [];

  /** One issue by number (`null`: none, or a PR). */
  const fetchIssue = (token: string, ref: GitHubRepoRef, number: number) =>
    client.request(token, { path: `${repoPath(ref)}/issues/${number}` }).pipe(
      Effect.catchIf(
        (error) => error.status === 404 || error.status === 410,
        () => Effect.succeed(null),
      ),
    );

  const listIssues: GitHubIssuesShape["listIssues"] = (input) =>
    mapRateLimit(
      Effect.gen(function* () {
        const ref = yield* repoOf(input.projectId);
        const token = yield* resolveGitHubToken(deps.token);
        const page = Math.max(1, Math.floor(input.page ?? 1));
        const query = (input.query ?? "").trim();
        if (query === "") {
          const response = yield* client.request(token, {
            path: `${repoPath(ref)}/issues?state=open&sort=updated&direction=desc&per_page=${ISSUES_PER_PAGE}&page=${page}`,
          });
          const next = nextLink(response.headers.get("link"));
          return { issues: summaries(response.body), ...(next === null ? {} : { nextPage: page + 1 }) };
        }

        const issues: Array<GitHubIssueSummary> = [];
        const byNumber = issueNumberOf(query);
        if (byNumber !== undefined && page === 1) {
          const found = yield* fetchIssue(token, ref, byNumber);
          const summary = found === null ? null : toIssueSummary(found.body);
          if (summary !== null && record(found?.body)?.state === "open") issues.push(summary);
        }
        const text = searchText(query.replace(/^#(\d+)$/, "$1"));
        const q = `${text === "" ? "" : `${text} `}repo:${ref.owner}/${ref.repo} is:issue is:open`;
        const response = yield* client.request(token, {
          path: `/search/issues?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${ISSUES_PER_PAGE}&page=${page}`,
        });
        for (const issue of summaries(record(response.body)?.items)) {
          if (!issues.some((known) => known.number === issue.number)) issues.push(issue);
        }
        const next = nextLink(response.headers.get("link"));
        return { issues, ...(next === null ? {} : { nextPage: page + 1 }) };
      }),
    ).pipe(Effect.withSpan("GitHubIssues.listIssues"));

  const getIssue: GitHubIssuesShape["getIssue"] = (input) =>
    mapRateLimit(
      Effect.gen(function* () {
        const ref = yield* repoOf(input.projectId);
        const token = yield* resolveGitHubToken(deps.token);
        const found = yield* fetchIssue(token, ref, input.number);
        const raw = record(found?.body);
        const summary = toIssueSummary(raw);
        if (raw === null || summary === null) return yield* Effect.fail(new NotFound());
        const rawComments =
          summary.comments === 0
            ? []
            : ((yield* client.paginate(token, `${repoPath(ref)}/issues/${input.number}/comments?per_page=100`, {
                maxPages: MAX_COMMENT_PAGES,
              })) ?? []);
        const comments: Array<GitHubIssueComment> = rawComments.flatMap((item) => {
          const comment = record(item);
          if (comment === null) return [];
          return [
            {
              author: loginOf(comment.user),
              body: str(comment.body) ?? "",
              createdAt: str(comment.created_at) ?? "",
            },
          ];
        });
        const body = str(raw.body) ?? "";
        const state = raw.state === "closed" ? "closed" : "open";
        const message = buildIssueMessage({
          repo: `${ref.owner}/${ref.repo}`,
          number: summary.number,
          url: summary.url,
          title: summary.title,
          body,
          labels: summary.labels,
          author: summary.author,
          comments,
          token,
        });
        return {
          number: summary.number,
          title: summary.title,
          url: summary.url,
          body,
          labels: summary.labels,
          author: summary.author,
          state,
          comments,
          message,
        } satisfies GitHubIssue;
      }),
    ).pipe(Effect.withSpan("GitHubIssues.getIssue"));

  return GitHubIssues.of({ listIssues, getIssue });
};

/** The `origin` of a project comes from the `projects` table. */
export const layer = (options: GitHubIssuesOptions = {}): Layer.Layer<GitHubIssues, never, SqlClient.SqlClient> =>
  Layer.effect(
    GitHubIssues,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const remoteOf = (projectId: string) =>
        sql<{ readonly remote_url: string | null }>`SELECT remote_url FROM projects WHERE id = ${projectId}`.pipe(
          Effect.orDie,
          Effect.flatMap((rows) => {
            const row = rows[0];
            return row === undefined ? Effect.fail(new NotFound()) : Effect.succeed(row.remote_url);
          }),
        );
      return make({ ...options, remoteOf });
    }),
  );
