import { describe, expect, test } from "bun:test";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { resolveGitHubToken, vaultBridgeToken } from "./auth.ts";
import { type Fetch, make, nextLink } from "./GitHubRepos.ts";

const API = "https://api.test";
const TOKEN = "ghp_mock_token";

interface Call {
  readonly url: string;
  readonly auth: string | null;
}

const repo = (fullName: string, updatedAt: string, isPrivate = false) => ({
  full_name: fullName,
  private: isPrivate,
  updated_at: updatedAt,
  extra: "ignored",
});

/** A fake API: `routes` maps a URL to `[status, body, nextUrl?]`. Anything else is a 404. */
const fakeFetch = (routes: Record<string, readonly [number, unknown, string?]>) => {
  const calls: Array<Call> = [];
  const fetch: Fetch = async (input, init) => {
    calls.push({ url: input, auth: new Headers(init?.headers).get("authorization") });
    const route = routes[input];
    if (!route) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    const [status, body, next] = route;
    const headers = next ? { link: `<${next}>; rel="next", <${API}/last>; rel="last"` } : undefined;
    return new Response(JSON.stringify(body), { status, ...(headers ? { headers } : {}) });
  };
  return { fetch, calls };
};

const tokenSource = { env: { GH_TOKEN: TOKEN }, ghToken: async () => null };

test("nextLink reads rel=next", () => {
  expect(nextLink(`<${API}/a?page=2>; rel="next", <${API}/a?page=5>; rel="last"`)).toBe(`${API}/a?page=2`);
  expect(nextLink(`<${API}/a?page=1>; rel="prev"`)).toBeNull();
  expect(nextLink(null)).toBeNull();
});

describe("github.listRepos", () => {
  test("without an owner, lists the default owners with pagination, newest first", async () => {
    const page2 = `${API}/orgs/petzada/repos?page=2`;
    const { fetch, calls } = fakeFetch({
      [`${API}/orgs/petzada/repos?type=all&per_page=100`]: [200, [repo("petzada/a", "2026-01-01T00:00:00Z")], page2],
      [page2]: [200, [repo("petzada/b", "2026-03-01T00:00:00Z", true)]],
      [`${API}/orgs/marct-tecnologia/repos?type=all&per_page=100`]: [
        200,
        [repo("marct-tecnologia/c", "2026-02-01T00:00:00Z")],
      ],
    });
    const github = make({ apiUrl: API, fetch, token: tokenSource });
    const repos = await Effect.runPromise(github.listRepos());
    expect(repos).toEqual([
      { fullName: "petzada/b", private: true, updatedAt: "2026-03-01T00:00:00Z" },
      { fullName: "marct-tecnologia/c", private: false, updatedAt: "2026-02-01T00:00:00Z" },
      { fullName: "petzada/a", private: false, updatedAt: "2026-01-01T00:00:00Z" },
    ]);
    expect(calls).toHaveLength(3);
    expect(calls.every((call) => call.auth === `Bearer ${TOKEN}`)).toBe(true);
  });

  test("a user that is not an org: the logged-in user sees private repos, others the public ones", async () => {
    const { fetch } = fakeFetch({
      [`${API}/user`]: [200, { login: "Marcio" }],
      [`${API}/user/repos?affiliation=owner&per_page=100`]: [
        200,
        [repo("marcio/private", "2026-01-02T00:00:00Z", true)],
      ],
      [`${API}/users/someone/repos?type=owner&per_page=100`]: [200, [repo("someone/pub", "2026-01-01T00:00:00Z")]],
    });
    const github = make({ apiUrl: API, fetch, token: tokenSource });
    expect(await Effect.runPromise(github.listRepos("marcio"))).toEqual([
      { fullName: "marcio/private", private: true, updatedAt: "2026-01-02T00:00:00Z" },
    ]);
    expect(await Effect.runPromise(github.listRepos("someone"))).toEqual([
      { fullName: "someone/pub", private: false, updatedAt: "2026-01-01T00:00:00Z" },
    ]);
  });

  test("API errors become GitHubError with the status; no token is GitHubAuthMissing", async () => {
    const { fetch } = fakeFetch({
      [`${API}/orgs/petzada/repos?type=all&per_page=100`]: [401, { message: "Bad credentials" }],
    });
    const failed = await Effect.runPromise(
      Effect.flip(make({ apiUrl: API, fetch, token: tokenSource }).listRepos("petzada")),
    );
    expect(failed).toMatchObject({ _tag: "GitHubError", status: 401, message: "Bad credentials" });

    const noAuth = await Effect.runPromise(
      Effect.flip(make({ apiUrl: API, fetch, token: { env: {}, ghToken: async () => null } }).listRepos()),
    );
    expect(noAuth._tag).toBe("GitHubAuthMissing");
  });
});

describe("resolveGitHubToken", () => {
  const resolve = (source: Parameters<typeof resolveGitHubToken>[0]) =>
    Effect.runPromiseExit(resolveGitHubToken(source));

  test("the native bridge authenticates on loopback and refuses redirects", async () => {
    const token = crypto.randomUUID();
    let redirect = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (
          request.method !== "POST" ||
          new URL(request.url).pathname !== "/github-token" ||
          request.headers.get("authorization") !== `Bearer ${token}` ||
          request.headers.has("origin")
        )
          return new Response(null, { status: 403 });
        if (redirect) return Response.redirect(request.url, 307);
        return Response.json({ token: TOKEN });
      },
    });
    try {
      const read = vaultBridgeToken({ url: server.url.origin, token });
      expect(await read()).toBe(TOKEN);
      redirect = true;
      expect(await read()).toBeNull();
    } finally {
      server.stop(true);
    }
  });

  test("Vault precedes GH_TOKEN and gh, with fallback when unavailable", async () => {
    const ghToken = async () => "cli";
    const env = { GH_TOKEN: "environment" };
    const resolve = (vaultToken: () => Promise<string | null>, environment = env) =>
      Effect.runPromise(resolveGitHubToken({ vaultToken, env: environment, ghToken }));
    expect(await resolve(async () => TOKEN)).toBe(TOKEN);
    expect(await resolve(async () => null)).toBe("environment");
    expect(await resolve(async () => Promise.reject(new Error("offline")), { GH_TOKEN: "" })).toBe("cli");
  });

  test("GH_TOKEN, then GITHUB_TOKEN, then gh auth token", async () => {
    expect(await resolve({ env: { GH_TOKEN: "a", GITHUB_TOKEN: "b" }, ghToken: async () => "c" })).toEqual(
      Exit.succeed("a"),
    );
    expect(await resolve({ env: { GITHUB_TOKEN: " b " }, ghToken: async () => "c" })).toEqual(Exit.succeed("b"));
    expect(await resolve({ env: {}, ghToken: async () => "c" })).toEqual(Exit.succeed("c"));
  });

  test("no source: GitHubAuthMissing", async () => {
    const error = await Effect.runPromise(
      Effect.flip(resolveGitHubToken({ env: { GH_TOKEN: "  " }, ghToken: async () => null })),
    );
    expect(error._tag).toBe("GitHubAuthMissing");
  });
});
