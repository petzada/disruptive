/**
 * `github.listRepos`: repositories of a user or organization, through the GitHub REST API, with
 * pagination (`Link: rel="next"`). Without an owner, the default owners are listed together.
 *
 * For an organization: `GET /orgs/{owner}/repos?type=all` (includes private repos the token sees).
 * For the logged-in user: `GET /user/repos?affiliation=owner` (includes their private repos).
 * For anyone else: `GET /users/{owner}/repos` (public only).
 */
import { type GitHubAuthMissing, GitHubError, type GitHubRepo } from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { type GitHubTokenSource, resolveGitHubToken } from "./auth.ts";

export const DEFAULT_GITHUB_OWNERS: ReadonlyArray<string> = ["petzada", "marct-tecnologia"];
export const GITHUB_API_URL = "https://api.github.com";

/** Safety net against a `Link` loop: 50 pages of 100 repos. */
const MAX_PAGES = 50;

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface GitHubReposOptions {
  readonly owners?: ReadonlyArray<string>;
  readonly apiUrl?: string;
  /** Replaces the global `fetch` (tests never reach the network). */
  readonly fetch?: Fetch;
  readonly token?: GitHubTokenSource;
}

export interface GitHubReposShape {
  readonly listRepos: (owner?: string) => Effect.Effect<ReadonlyArray<GitHubRepo>, GitHubAuthMissing | GitHubError>;
}

export class GitHubRepos extends Context.Service<GitHubRepos, GitHubReposShape>()("disruptive/ade/GitHubRepos") {}

interface ApiRepo {
  readonly full_name: string;
  readonly private: boolean;
  readonly updated_at: string;
}

/** URL of `rel="next"` in a `Link` header. */
export function nextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part);
    if (match?.[1]) return match[1];
  }
  return null;
}

const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export const make = (options: GitHubReposOptions = {}) => {
  const owners = options.owners ?? DEFAULT_GITHUB_OWNERS;
  const apiUrl = (options.apiUrl ?? GITHUB_API_URL).replace(/\/+$/, "");
  const doFetch: Fetch = options.fetch ?? ((input, init) => fetch(input, init));

  const request = (url: string, token: string) =>
    Effect.tryPromise({
      try: () =>
        doFetch(url, {
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${token}`,
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "disruptive-ade",
          },
        }),
      catch: (cause) =>
        new GitHubError({ status: 0, message: cause instanceof Error ? cause.message : "network error" }),
    });

  const failure = (response: Response) =>
    Effect.promise(() => response.json().catch(() => null)).pipe(
      Effect.flatMap((body: unknown) => {
        const message =
          typeof body === "object" && body !== null && "message" in body && typeof body.message === "string"
            ? body.message
            : response.statusText;
        return Effect.fail(new GitHubError({ status: response.status, message }));
      }),
    );

  const getJson = (url: string, token: string) =>
    Effect.gen(function* () {
      const response = yield* request(url, token);
      if (!response.ok) return yield* failure(response);
      const body: unknown = yield* Effect.tryPromise({
        try: () => response.json(),
        catch: () => new GitHubError({ status: response.status, message: "invalid JSON" }),
      });
      return { body, response };
    });

  /** Every page from `firstUrl`; `null` when the first page is a 404. */
  const listAll = (firstUrl: string, token: string) =>
    Effect.gen(function* () {
      const repos: Array<GitHubRepo> = [];
      let url: string | null = firstUrl;
      for (let page = 0; url !== null && page < MAX_PAGES; page++) {
        const response: Response = yield* request(url, token);
        if (response.status === 404 && page === 0) return null;
        if (!response.ok) return yield* failure(response);
        const body: unknown = yield* Effect.tryPromise({
          try: () => response.json(),
          catch: () => new GitHubError({ status: response.status, message: "invalid JSON" }),
        });
        if (!Array.isArray(body)) return yield* Effect.fail(new GitHubError({ status: 200, message: "invalid JSON" }));
        for (const repo of body as ReadonlyArray<ApiRepo>) {
          repos.push({ fullName: repo.full_name, private: repo.private === true, updatedAt: repo.updated_at });
        }
        url = nextLink(response.headers.get("link"));
      }
      return repos;
    });

  let viewerLogin: string | null = null;
  const viewer = (token: string) =>
    viewerLogin !== null
      ? Effect.succeed(viewerLogin)
      : getJson(`${apiUrl}/user`, token).pipe(
          Effect.map(({ body }) => {
            const login =
              typeof body === "object" && body !== null && "login" in body && typeof body.login === "string"
                ? body.login
                : "";
            viewerLogin = login;
            return login;
          }),
        );

  const reposOf = (owner: string, token: string) =>
    Effect.gen(function* () {
      if (!OWNER_PATTERN.test(owner)) return yield* Effect.fail(new GitHubError({ status: 404, message: "Not Found" }));
      const owned = encodeURIComponent(owner);
      const asOrg = yield* listAll(`${apiUrl}/orgs/${owned}/repos?type=all&per_page=100`, token);
      if (asOrg !== null) return asOrg;
      const login = yield* viewer(token);
      const url =
        login.toLowerCase() === owner.toLowerCase()
          ? `${apiUrl}/user/repos?affiliation=owner&per_page=100`
          : `${apiUrl}/users/${owned}/repos?type=owner&per_page=100`;
      const repos = yield* listAll(url, token);
      if (repos === null) return yield* Effect.fail(new GitHubError({ status: 404, message: "Not Found" }));
      return repos;
    });

  const listRepos: GitHubReposShape["listRepos"] = (owner) =>
    Effect.gen(function* () {
      const token = yield* resolveGitHubToken(options.token);
      const targets = owner?.trim() ? [owner.trim()] : owners;
      const lists = yield* Effect.forEach(targets, (target) => reposOf(target, token), { concurrency: 4 });
      const byName = new Map<string, GitHubRepo>();
      for (const repo of lists.flat()) byName.set(repo.fullName.toLowerCase(), repo);
      return [...byName.values()].sort(
        (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.fullName.localeCompare(b.fullName),
      );
    }).pipe(Effect.withSpan("GitHubRepos.listRepos"));

  return GitHubRepos.of({ listRepos });
};

export const layer = (options: GitHubReposOptions = {}): Layer.Layer<GitHubRepos> =>
  Layer.succeed(GitHubRepos, make(options));
