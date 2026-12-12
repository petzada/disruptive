import { describe, expect, test } from "bun:test";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { findGitHubCredential, resolveGitHubCredential } from "./auth.ts";
import { makeGitHubClient } from "./client.ts";
import { type GitHubAuthOptions, make, scopesOf } from "./GitHubAuth.ts";
import { cachedTokenStore, memoryTokenStore, type TokenStore, unavailableTokenStore } from "./keyring.ts";
import { fakeFetch, runCapturingLogs } from "./testing.ts";

const API = "https://api.test";
/** Obviously fake tokens. */
const ENV_TOKEN = "ghp_FAKE_ENV_TOKEN_000000000000000000000";
const GH_TOKEN = "gho_FAKE_GH_CLI_TOKEN_0000000000000000000";
const PASTED = "github_pat_FAKE_PASTED_TOKEN_000000000000000";

const never = async () => null;

describe("token sources: env > gh > keyring", () => {
  const find = (source: Parameters<typeof findGitHubCredential>[0]) => Effect.runPromise(findGitHubCredential(source));

  test("GH_TOKEN, then GITHUB_TOKEN, win over gh and the keyring", async () => {
    const keyring = memoryTokenStore(PASTED);
    expect(
      await find({ env: { GH_TOKEN: ENV_TOKEN, GITHUB_TOKEN: "b" }, ghToken: async () => GH_TOKEN, keyring }),
    ).toEqual({ token: ENV_TOKEN, source: "env" });
    expect(await find({ env: { GITHUB_TOKEN: ` ${ENV_TOKEN} ` }, ghToken: async () => GH_TOKEN, keyring })).toEqual({
      token: ENV_TOKEN,
      source: "env",
    });
  });

  test("gh wins over the keyring", async () => {
    expect(await find({ env: {}, ghToken: async () => GH_TOKEN, keyring: memoryTokenStore(PASTED) })).toEqual({
      token: GH_TOKEN,
      source: "gh",
    });
  });

  test("the keyring is last; blank values are skipped", async () => {
    expect(
      await find({ env: { GH_TOKEN: "  " }, ghToken: async () => "  ", keyring: memoryTokenStore(PASTED) }),
    ).toEqual({ token: PASTED, source: "keyring" });
  });

  test("no source: null, and GitHubAuthMissing from resolve", async () => {
    expect(await find({ env: {}, ghToken: never, keyring: memoryTokenStore() })).toBeNull();
    expect(await find({ env: {}, ghToken: never })).toBeNull();
    const exit = await Effect.runPromiseExit(resolveGitHubCredential({ env: {}, ghToken: never }));
    expect(Exit.isFailure(exit) && JSON.stringify(exit).includes("GitHubAuthMissing")).toBe(true);
  });

  test("a failing gh or keyring counts as no token", async () => {
    const broken: TokenStore = {
      available: true,
      get: async () => {
        throw new Error(`keyring exploded ${PASTED}`);
      },
      set: async () => {},
      delete: async () => false,
    };
    expect(
      await find({
        env: {},
        ghToken: async () => {
          throw new Error("gh crashed");
        },
        keyring: broken,
      }),
    ).toBeNull();
  });
});

describe("keyring cache", () => {
  test("reads the backend once, and set/delete keep the cache in step", async () => {
    let reads = 0;
    let stored: string | null = PASTED;
    const store = cachedTokenStore({
      read: () => {
        reads++;
        return stored;
      },
      write: (value) => {
        stored = value;
      },
      remove: () => {
        const had = stored !== null;
        stored = null;
        return had;
      },
    });
    expect(await store.get()).toBe(PASTED);
    expect(await store.get()).toBe(PASTED);
    expect(reads).toBe(1);
    await store.set("ghp_FAKE_OTHER");
    expect(await store.get()).toBe("ghp_FAKE_OTHER");
    expect(await store.delete()).toBe(true);
    expect(await store.get()).toBeNull();
    expect(await store.delete()).toBe(false);
    expect(reads).toBe(1);
  });
});

/** A fake GitHub where each token has a login (or is refused with 401). */
const github = (users: Record<string, { login: string; scopes?: string }>) => {
  const { fetch, calls } = fakeFetch({});
  const userFetch: typeof fetch = async (input, init) => {
    if (input !== `${API}/user`) return fetch(input, init);
    calls.push({ url: input, method: "GET", headers: new Headers(init?.headers), body: null });
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const user = users[auth.replace(/^Bearer /, "")];
    if (!user) return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
    return new Response(JSON.stringify({ login: user.login, id: 1 }), {
      status: 200,
      headers: user.scopes === undefined ? {} : { "x-oauth-scopes": user.scopes },
    });
  };
  return { client: makeGitHubClient({ apiUrl: API, fetch: userFetch, sleep: async () => {} }), calls };
};

const noEnv = { env: {}, ghToken: never };

describe("github.authStatus", () => {
  test("no token anywhere: source null", async () => {
    const { client, calls } = github({});
    const auth = make({ client, token: noEnv, keyring: memoryTokenStore() });
    expect(await Effect.runPromise(auth.status)).toEqual({ source: null });
    expect(calls).toHaveLength(0);
  });

  test("reports the source, login and scopes of the token in use", async () => {
    const { client } = github({
      [ENV_TOKEN]: { login: "env-user", scopes: "repo, read:org" },
      [GH_TOKEN]: { login: "gh-user", scopes: "" },
      [PASTED]: { login: "pasted-user" },
    });
    const keyring = memoryTokenStore(PASTED);
    const status = (token: NonNullable<GitHubAuthOptions["token"]>) =>
      Effect.runPromise(make({ client, token, keyring }).status);
    expect(await status({ env: { GH_TOKEN: ENV_TOKEN }, ghToken: never })).toEqual({
      source: "env",
      login: "env-user",
      scopes: ["repo", "read:org"],
    });
    expect(await status({ env: {}, ghToken: async () => GH_TOKEN })).toEqual({
      source: "gh",
      login: "gh-user",
      scopes: [],
    });
    // Fine-grained tokens do not list scopes.
    expect(await status(noEnv)).toEqual({ source: "keyring", login: "pasted-user" });
  });

  test("a token GitHub refuses shows its source without a login", async () => {
    const { client } = github({});
    const auth = make({ client, token: noEnv, keyring: memoryTokenStore(PASTED) });
    expect(await Effect.runPromise(auth.status)).toEqual({ source: "keyring" });
  });

  test("network failure is a GitHubError", async () => {
    const down = makeGitHubClient({
      apiUrl: API,
      fetch: async () => {
        throw new TypeError("offline");
      },
      sleep: async () => {},
    });
    const auth = make({ client: down, token: noEnv, keyring: memoryTokenStore(PASTED) });
    expect(await Effect.runPromise(Effect.flip(auth.status))).toMatchObject({ status: 0, message: "offline" });
  });
});

describe("github.setToken", () => {
  test("validates with GET /user, saves in the keyring and answers only the login", async () => {
    const { client, calls } = github({ [PASTED]: { login: "octo" } });
    const keyring = memoryTokenStore();
    const auth = make({ client, token: noEnv, keyring });
    const result = await Effect.runPromise(auth.setToken(`  ${PASTED}\n`));
    expect(result).toEqual({ login: "octo" });
    expect(Object.keys(result)).toEqual(["login"]);
    expect(await keyring.get()).toBe(PASTED);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.get("authorization")).toBe(`Bearer ${PASTED}`);
    // Now the keyring is a source.
    expect(await Effect.runPromise(auth.status)).toEqual({ source: "keyring", login: "octo" });
  });

  test("an invalid token is not saved (and the old one stays)", async () => {
    const { client } = github({});
    const keyring = memoryTokenStore("ghp_FAKE_PREVIOUS");
    const auth = make({ client, token: noEnv, keyring });
    const error = await Effect.runPromise(Effect.flip(auth.setToken(PASTED)));
    expect(error).toMatchObject({ _tag: "GitHubError", status: 401, message: "Bad credentials" });
    expect(await keyring.get()).toBe("ghp_FAKE_PREVIOUS");
  });

  test("a malformed token is refused before any request", async () => {
    const { client, calls } = github({});
    const keyring = memoryTokenStore();
    const auth = make({ client, token: noEnv, keyring });
    for (const bad of ["", "   ", "ghp_with space", "ghp_ção", "x".repeat(1281)]) {
      expect((await Effect.runPromise(Effect.flip(auth.setToken(bad)))).status).toBe(400);
    }
    expect(calls).toHaveLength(0);
    expect(await keyring.get()).toBeNull();
  });

  test("without a keyring on this platform it fails and sends nothing", async () => {
    const { client, calls } = github({ [PASTED]: { login: "octo" } });
    const auth = make({ client, token: noEnv, keyring: unavailableTokenStore });
    expect(await Effect.runPromise(Effect.flip(auth.setToken(PASTED)))).toMatchObject({ status: 0 });
    expect(calls).toHaveLength(0);
  });

  test("a keyring write error never carries the token", async () => {
    const { client } = github({ [PASTED]: { login: "octo" } });
    const keyring: TokenStore = {
      available: true,
      get: async () => null,
      set: async (token) => {
        throw new Error(`CredWriteW failed for ${token}`);
      },
      delete: async () => false,
    };
    const error = await Effect.runPromise(Effect.flip(make({ client, token: noEnv, keyring }).setToken(PASTED)));
    expect(error.status).toBe(0);
    expect(error.message.includes(PASTED)).toBe(false);
  });
});

describe("github.clearToken", () => {
  test("deletes the keyring token; false when there was none", async () => {
    const { client } = github({});
    const keyring = memoryTokenStore(PASTED);
    const auth = make({ client, token: noEnv, keyring });
    expect(await Effect.runPromise(auth.clearToken)).toEqual({ removed: true });
    expect(await keyring.get()).toBeNull();
    expect(await Effect.runPromise(auth.clearToken)).toEqual({ removed: false });
    expect(await Effect.runPromise(auth.status)).toEqual({ source: null });
  });
});

test("no operation logs or returns the token", async () => {
  const { client } = github({ [PASTED]: { login: "octo", scopes: "repo" } });
  const keyring = memoryTokenStore();
  const auth = make({ client, token: noEnv, keyring });
  const { exit, lines } = await runCapturingLogs(
    Effect.gen(function* () {
      const results: Array<unknown> = [];
      results.push(yield* auth.setToken(PASTED));
      results.push(yield* auth.status);
      results.push(yield* Effect.flip(auth.setToken("ghp_FAKE_REFUSED_TOKEN")));
      results.push(yield* auth.clearToken);
      return results;
    }),
  );
  expect(Exit.isSuccess(exit)).toBe(true);
  const everything = JSON.stringify(exit) + lines.join("\n");
  expect(everything.includes(PASTED)).toBe(false);
  expect(everything.includes("ghp_FAKE_REFUSED_TOKEN")).toBe(false);
  expect(lines.some((line) => line.includes("github.token.saved"))).toBe(true);
});

test("scopesOf", () => {
  expect(scopesOf(new Headers({ "x-oauth-scopes": "repo, workflow ,read:org" }))).toEqual([
    "repo",
    "workflow",
    "read:org",
  ]);
  expect(scopesOf(new Headers())).toBeUndefined();
});
