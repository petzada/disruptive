import { describe, expect, test } from "bun:test";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  errorMessageOf,
  GITHUB_API_VERSION,
  GITHUB_USER_AGENT,
  isRateLimited,
  makeGitHubClient,
  nextLink,
  rateLimitResetAt,
  redactToken,
} from "./client.ts";
import { fakeFetch, runCapturingLogs } from "./testing.ts";

const API = "https://api.test";
/** Obviously fake. */
const TOKEN = "ghp_FAKE_TOKEN_FOR_TESTS_0000000000000000";

const noSleep = { sleep: async () => {} };
const fail = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect));

describe("helpers", () => {
  test("nextLink reads rel=next", () => {
    expect(nextLink(`<${API}/a?page=2>; rel="next", <${API}/a?page=5>; rel="last"`)).toBe(`${API}/a?page=2`);
    expect(nextLink(`<${API}/a?page=1>; rel="prev"`)).toBeNull();
    expect(nextLink(null)).toBeNull();
  });

  test("redactToken replaces every occurrence", () => {
    expect(redactToken(`a ${TOKEN} b ${TOKEN}`, TOKEN)).toBe("a *** b ***");
    expect(redactToken("abc", "")).toBe("abc");
  });

  test("rate limit: 429, or 403 with no quota or naming the limit", () => {
    const headers = (h: Record<string, string>) => new Headers(h);
    expect(isRateLimited(429, headers({}), undefined)).toBe(true);
    expect(isRateLimited(403, headers({ "x-ratelimit-remaining": "0" }), undefined)).toBe(true);
    expect(isRateLimited(403, headers({}), "You have exceeded a secondary rate limit")).toBe(true);
    expect(isRateLimited(403, headers({}), "Resource not accessible by integration")).toBe(false);
    expect(isRateLimited(404, headers({ "x-ratelimit-remaining": "0" }), undefined)).toBe(false);
  });

  test("reset time: Retry-After first, then x-ratelimit-reset", () => {
    const now = Date.UTC(2026, 11, 12, 10, 0, 0);
    expect(rateLimitResetAt(new Headers({ "retry-after": "60" }), now)).toBe(now + 60_000);
    expect(rateLimitResetAt(new Headers({ "x-ratelimit-reset": "1797069600" }), now)).toBe(1797069600_000);
    expect(rateLimitResetAt(new Headers({}), now)).toBeUndefined();
  });

  test("error messages join message and errors[]", () => {
    expect(errorMessageOf({ message: "Validation Failed", errors: [{ field: "head", code: "invalid" }, "x"] })).toBe(
      "Validation Failed; head invalid; x",
    );
    expect(errorMessageOf("nope")).toBeUndefined();
  });
});

describe("request", () => {
  test("sends auth by header, generic User-Agent and the API version; never the token in the URL", async () => {
    const { fetch, calls } = fakeFetch({ [`${API}/user`]: { status: 200, body: { login: "octo" } } });
    const client = makeGitHubClient({ apiUrl: API, fetch });
    const response = await Effect.runPromise(client.request(TOKEN, { path: "/user" }));
    expect(response.body).toEqual({ login: "octo" });
    const [call] = calls;
    expect(call?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(call?.headers.get("user-agent")).toBe(GITHUB_USER_AGENT);
    expect(call?.headers.get("x-github-api-version")).toBe(GITHUB_API_VERSION);
    expect(call?.headers.get("accept")).toBe("application/vnd.github+json");
    expect(call?.url.includes(TOKEN)).toBe(false);
  });

  test("refuses to send the token outside the API origin", async () => {
    const { fetch, calls } = fakeFetch({});
    const client = makeGitHubClient({ apiUrl: API, fetch });
    const error = await fail(client.request(TOKEN, { path: "https://evil.test/steal" }));
    expect(error.status).toBe(0);
    expect(calls).toHaveLength(0);
  });

  test("4xx is not retried and carries GitHub's message", async () => {
    const { fetch, calls } = fakeFetch({ [`${API}/user`]: { status: 401, body: { message: "Bad credentials" } } });
    const client = makeGitHubClient({ apiUrl: API, fetch, ...noSleep });
    expect(await fail(client.request(TOKEN, { path: "/user" }))).toMatchObject({
      _tag: "GitHubError",
      status: 401,
      message: "Bad credentials",
    });
    expect(calls).toHaveLength(1);
  });

  test("5xx is retried with exponential backoff, then succeeds", async () => {
    const waits: Array<number> = [];
    const { fetch, calls } = fakeFetch({
      [`${API}/user`]: [{ status: 502 }, { status: 503 }, { status: 200, body: { login: "octo" } }],
    });
    const client = makeGitHubClient({
      apiUrl: API,
      fetch,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    const response = await Effect.runPromise(client.request(TOKEN, { path: "/user" }));
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(3);
    expect(waits).toEqual([500, 1000]);
  });

  test("5xx after the last retry is a GitHubError with the status", async () => {
    const { fetch, calls } = fakeFetch({ [`${API}/user`]: { status: 500, body: { message: "boom" } } });
    const client = makeGitHubClient({ apiUrl: API, fetch, retries: 1, ...noSleep });
    expect(await fail(client.request(TOKEN, { path: "/user" }))).toMatchObject({ status: 500, message: "boom" });
    expect(calls).toHaveLength(2);
  });

  test("network failures are retried; the final error is status 0", async () => {
    const { fetch, calls } = fakeFetch({
      [`${API}/user`]: [{ throws: new TypeError("socket hang up") }, { status: 200, body: { login: "octo" } }],
    });
    const client = makeGitHubClient({ apiUrl: API, fetch, ...noSleep });
    expect((await Effect.runPromise(client.request(TOKEN, { path: "/user" }))).status).toBe(200);
    expect(calls).toHaveLength(2);

    const down = fakeFetch({ [`${API}/user`]: { throws: new TypeError("ECONNREFUSED") } });
    const client2 = makeGitHubClient({ apiUrl: API, fetch: down.fetch, ...noSleep });
    expect(await fail(client2.request(TOKEN, { path: "/user" }))).toMatchObject({ status: 0, message: "ECONNREFUSED" });
    expect(down.calls).toHaveLength(3);
  });

  test("timeout aborts the attempt and is retried like a network failure", async () => {
    const { fetch, calls } = fakeFetch({ [`${API}/user`]: { hang: true } });
    const client = makeGitHubClient({ apiUrl: API, fetch, timeoutMs: 20, retries: 1, ...noSleep });
    const error = await fail(client.request(TOKEN, { path: "/user" }));
    expect(error.status).toBe(0);
    expect(error.message).toContain("timed out");
    expect(calls).toHaveLength(2);
  });

  test("rate limit: GitHubError with the reset time, not retried", async () => {
    const reset = 1797069600; // 2026-12-12T10:00:00Z
    const { fetch, calls } = fakeFetch({
      [`${API}/user`]: {
        status: 403,
        body: { message: "API rate limit exceeded for user ID 1." },
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
      },
      [`${API}/search`]: { status: 429, body: { message: "slow down" }, headers: { "retry-after": "30" } },
    });
    const now = Date.UTC(2026, 11, 12, 9, 0, 0);
    const client = makeGitHubClient({ apiUrl: API, fetch, now: () => now, ...noSleep });
    const error = await fail(client.request(TOKEN, { path: "/user" }));
    expect(error.status).toBe(403);
    expect(error.message).toBe("GitHub API rate limit exceeded; resets at 2026-12-12T10:00:00.000Z");
    const secondary = await fail(client.request(TOKEN, { path: "/search" }));
    expect(secondary.status).toBe(429);
    expect(secondary.message).toContain(new Date(now + 30_000).toISOString());
    expect(calls).toHaveLength(2);
  });

  test("POST sends a JSON body", async () => {
    const { fetch, calls } = fakeFetch({ [`${API}/repos/o/r/issues`]: { status: 201, body: { number: 1 } } });
    const client = makeGitHubClient({ apiUrl: API, fetch });
    await Effect.runPromise(client.request(TOKEN, { method: "POST", path: "repos/o/r/issues", body: { title: "t" } }));
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(calls[0]?.body ?? "")).toEqual({ title: "t" });
  });
});

describe("paginate", () => {
  test("follows Link rel=next and joins the pages", async () => {
    const { fetch, calls } = fakeFetch({
      [`${API}/items?per_page=2`]: {
        status: 200,
        body: [1, 2],
        headers: { link: `<${API}/items?page=2>; rel="next"` },
      },
      [`${API}/items?page=2`]: { status: 200, body: [3], headers: { link: `<${API}/items?page=1>; rel="prev"` } },
    });
    const client = makeGitHubClient({ apiUrl: API, fetch });
    expect(await Effect.runPromise(client.paginate(TOKEN, "/items?per_page=2"))).toEqual([1, 2, 3]);
    expect(calls).toHaveLength(2);
  });

  test("a 404 on the first page is null; a 404 later is an error", async () => {
    const { fetch } = fakeFetch({
      [`${API}/a`]: { status: 200, body: [1], headers: { link: `<${API}/gone>; rel="next"` } },
    });
    const client = makeGitHubClient({ apiUrl: API, fetch });
    expect(await Effect.runPromise(client.paginate(TOKEN, "/missing"))).toBeNull();
    expect(await fail(client.paginate(TOKEN, "/a"))).toMatchObject({ status: 404 });
  });

  test("stops at maxPages (Link loop)", async () => {
    const { fetch, calls } = fakeFetch({
      [`${API}/loop`]: { status: 200, body: [0], headers: { link: `<${API}/loop>; rel="next"` } },
    });
    const client = makeGitHubClient({ apiUrl: API, fetch });
    expect(await Effect.runPromise(client.paginate(TOKEN, "/loop", { maxPages: 3 }))).toEqual([0, 0, 0]);
    expect(calls).toHaveLength(3);
  });

  test("a next page on another origin is refused (the token stays home)", async () => {
    const { fetch, calls } = fakeFetch({
      [`${API}/a`]: { status: 200, body: [1], headers: { link: `<https://evil.test/a?page=2>; rel="next"` } },
    });
    const client = makeGitHubClient({ apiUrl: API, fetch });
    expect((await fail(client.paginate(TOKEN, "/a"))).status).toBe(0);
    expect(calls.map((call) => call.url)).toEqual([`${API}/a`]);
  });
});

describe("graphql", () => {
  test("POSTs to /graphql and returns data", async () => {
    const { fetch, calls } = fakeFetch({
      [`${API}/graphql`]: { status: 200, body: { data: { viewer: { login: "o" } } } },
    });
    const client = makeGitHubClient({ apiUrl: API, fetch });
    const data = await Effect.runPromise(client.graphql(TOKEN, "query { viewer { login } }", { a: 1 }));
    expect(data).toEqual({ viewer: { login: "o" } });
    expect(calls[0]?.method).toBe("POST");
    expect(JSON.parse(calls[0]?.body ?? "")).toEqual({ query: "query { viewer { login } }", variables: { a: 1 } });
  });

  test("GraphQL errors and RATE_LIMITED", async () => {
    const { fetch } = fakeFetch({
      [`${API}/graphql`]: [
        { status: 200, body: { errors: [{ type: "NOT_FOUND", message: "Could not resolve" }] } },
        {
          status: 200,
          body: { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] },
          headers: { "x-ratelimit-reset": "1797069600" },
        },
      ],
    });
    const client = makeGitHubClient({ apiUrl: API, fetch });
    expect(await fail(client.graphql(TOKEN, "q"))).toMatchObject({ status: 200, message: "Could not resolve" });
    expect((await fail(client.graphql(TOKEN, "q"))).message).toContain("resets at 2026-12-12T10:00:00.000Z");
  });
});

describe("redaction", () => {
  test("a network error that echoes the token never reaches the error or the logs", async () => {
    const { fetch } = fakeFetch({
      [`${API}/user?token=x`]: {
        throws: new TypeError(
          `connect failed for https://x-access-token:${TOKEN}@api.test/user (Authorization: Bearer ${TOKEN})`,
        ),
      },
    });
    const client = makeGitHubClient({ apiUrl: API, fetch, ...noSleep });
    const { exit, lines } = await runCapturingLogs(client.request(TOKEN, { path: "/user?token=x" }));
    expect(Exit.isFailure(exit)).toBe(true);
    const text = JSON.stringify(exit);
    expect(text.includes(TOKEN)).toBe(false);
    expect(text).toContain("***");
    expect(lines.length).toBeGreaterThan(0); // the retries were logged...
    for (const line of lines) {
      expect(line.includes(TOKEN)).toBe(false); // ...without the token
      expect(line.includes("token=x")).toBe(false); // ...and without the query
    }
  });

  test("an error body that echoes the token is scrubbed", async () => {
    const { fetch } = fakeFetch({ [`${API}/user`]: { status: 422, body: { message: `bad value ${TOKEN}` } } });
    const client = makeGitHubClient({ apiUrl: API, fetch });
    const error = await fail(client.request(TOKEN, { path: "/user" }));
    expect(error.message).toBe("bad value ***");
  });
});
