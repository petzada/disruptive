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
import { type Fetch, GITHUB_API_URL, type GitHubClient, makeGitHubClient } from "./client.ts";

export { type Fetch, GITHUB_API_URL, nextLink } from "./client.ts";

export const DEFAULT_GITHUB_OWNERS: ReadonlyArray<string> = ["petzada", "marct-tecnologia"];

export interface GitHubReposOptions {
  readonly owners?: ReadonlyArray<string>;
  readonly apiUrl?: string;
  /** Replaces the global `fetch` (tests never reach the network). */
  readonly fetch?: Fetch;
  /** A ready client (the server shares one); otherwise built from `apiUrl` and `fetch`. */
  readonly client?: GitHubClient;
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

const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export const make = (options: GitHubReposOptions = {}) => {
  const owners = options.owners ?? DEFAULT_GITHUB_OWNERS;
  const client =
    options.client ??
    makeGitHubClient({
      apiUrl: options.apiUrl ?? GITHUB_API_URL,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
  const apiUrl = client.apiUrl;

  /** Every repo from `firstUrl`; `null` when the first page is a 404. */
  const listAll = (firstUrl: string, token: string) =>
    client.paginate(token, firstUrl).pipe(
      Effect.map((items) =>
        items === null
          ? null
          : (items as ReadonlyArray<ApiRepo>).map(
              (repo): GitHubRepo => ({
                fullName: repo.full_name,
                private: repo.private === true,
                updatedAt: repo.updated_at,
              }),
            ),
      ),
    );

  /** Login of each token seen (a pasted token may replace another while the server runs). */
  const viewerLogins = new Map<string, string>();
  const viewer = (token: string) => {
    const cached = viewerLogins.get(token);
    return cached !== undefined
      ? Effect.succeed(cached)
      : client.request(token, { path: "/user" }).pipe(
          Effect.map(({ body }) => {
            const login =
              typeof body === "object" && body !== null && "login" in body && typeof body.login === "string"
                ? body.login
                : "";
            viewerLogins.set(token, login);
            return login;
          }),
        );
  };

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
