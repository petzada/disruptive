/**
 * Pull requests on GitHub through the REST API (the shared `GitHubClient`): find the open PR of a
 * branch, create one, or update its title and body. Only GitHub (no other forges).
 */
import { GitHubError, GitHubRateLimited } from "@disruptive/contracts";
import * as Effect from "effect/Effect";

import type { GitHubClient } from "../github/client.ts";

export interface GitHubRepoRef {
  readonly owner: string;
  readonly repo: string;
}

/** `owner/repo` of a GitHub remote URL (https or SSH), or `null` for any other host. */
export function parseGitHubRemote(url: string | null): GitHubRepoRef | null {
  if (url === null) return null;
  const match =
    /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(
      url.trim(),
    );
  return match?.[1] && match[2] ? { owner: match[1], repo: match[2] } : null;
}

export interface PullRequest {
  readonly number: number;
  readonly url: string;
  readonly state: string;
  readonly draft: boolean;
}

const toPullRequest = (body: unknown): PullRequest | null => {
  if (typeof body !== "object" || body === null) return null;
  const record = body as { number?: unknown; html_url?: unknown; state?: unknown; draft?: unknown };
  if (typeof record.number !== "number" || typeof record.html_url !== "string") return null;
  return {
    number: record.number,
    url: record.html_url,
    state: typeof record.state === "string" ? record.state : "open",
    draft: record.draft === true,
  };
};

const invalid = (status: number) => new GitHubError({ status, message: "invalid pull request in the response" });

/** The client's rate-limit error becomes the `GitHubRateLimited` card (with the reset time, if known). */
export const rateLimitedOf = (error: GitHubError): GitHubError | GitHubRateLimited => {
  if (!/rate limit exceeded/i.test(error.message)) return error;
  const resetAt = /resets at (\S+)/.exec(error.message)?.[1] ?? "";
  return new GitHubRateLimited({ resetAt });
};

const pullsPath = (ref: GitHubRepoRef) =>
  `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/pulls`;

export const makePullRequests = (client: GitHubClient) => {
  /** The open PR whose head is `branch` in the same repository, or `null`. */
  const findOpen = (token: string, ref: GitHubRepoRef, branch: string) =>
    client
      .request(token, {
        path: `${pullsPath(ref)}?state=open&per_page=1&head=${encodeURIComponent(`${ref.owner}:${branch}`)}`,
      })
      .pipe(
        Effect.flatMap(({ status, body }) => {
          if (!Array.isArray(body)) return Effect.fail(invalid(status));
          if (body.length === 0) return Effect.succeed(null);
          const pr = toPullRequest(body[0]);
          return pr === null ? Effect.fail(invalid(status)) : Effect.succeed(pr);
        }),
      );

  const create = (
    token: string,
    ref: GitHubRepoRef,
    input: {
      readonly head: string;
      readonly base: string;
      readonly title: string;
      readonly body: string;
      readonly draft: boolean;
    },
  ) =>
    client
      .request(token, {
        method: "POST",
        path: pullsPath(ref),
        body: { title: input.title, body: input.body, head: input.head, base: input.base, draft: input.draft },
      })
      .pipe(
        Effect.flatMap(({ status, body }) => {
          const pr = toPullRequest(body);
          return pr === null ? Effect.fail(invalid(status)) : Effect.succeed(pr);
        }),
      );

  const update = (
    token: string,
    ref: GitHubRepoRef,
    number: number,
    input: { readonly title?: string; readonly body?: string },
  ) =>
    client.request(token, { method: "PATCH", path: `${pullsPath(ref)}/${number}`, body: input }).pipe(
      Effect.flatMap(({ status, body }) => {
        const pr = toPullRequest(body);
        return pr === null ? Effect.fail(invalid(status)) : Effect.succeed(pr);
      }),
    );

  return { findOpen, create, update };
};
