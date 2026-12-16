import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { checkConnection } from "./connections.ts";

const sentinel = `sentinela-${crypto.randomUUID()}`;
const bridge = { url: "http://127.0.0.1:1", token: sentinel };

test("pareamento é revalidado pela ponte, sem propagar respostas arbitrárias", async () => {
  const paths: string[] = [];
  for (const state of ["absent", "ok", "missing_scope", "invalid", "unavailable", sentinel]) {
    const result = await Effect.runPromise(
      checkConnection("pairing", {
        bridge,
        fetch: async (url) => {
          paths.push(url);
          return Response.json(state);
        },
      }),
    );
    expect(String(result)).toBe(state === sentinel ? "unavailable" : state);
  }
  expect(new Set(paths)).toEqual(new Set([`${bridge.url}/pairing-status`]));
});

test("GitHub usa Vault antes do ambiente e gh, sem seguir redirects", async () => {
  const calls: string[] = [];
  let vault = "ok";
  let status = 200;
  const env = { GH_TOKEN: sentinel };
  let cli: string | null = "cli";
  const check = () =>
    Effect.runPromise(
      checkConnection("github", {
        bridge,
        github: { env, ghToken: async () => cli },
        fetch: async (url, init) => {
          if (url === `${bridge.url}/github-status`) return Response.json(vault);
          calls.push(
            [
              init.method,
              url,
              init.redirect,
              new Headers(init.headers).get("authorization") === `Bearer ${sentinel}` ? "env" : "cli",
            ].join(" "),
          );
          return new Response(sentinel, { status, headers: { "X-OAuth-Scopes": "repo, workflow, read:org" } });
        },
      }),
    );
  expect(await check()).toBe("ok");
  vault = "missing_scope";
  expect(await check()).toBe("missing_scope");
  expect(calls).toHaveLength(0);
  vault = "absent";
  for (const [code, state] of [
    [200, "ok"],
    [401, "invalid"],
    [403, "missing_scope"],
    [503, "unavailable"],
  ] as const) {
    status = code;
    expect(await check()).toBe(state);
  }
  env.GH_TOKEN = "";
  status = 200;
  expect(await check()).toBe("ok");
  cli = null;
  expect(await check()).toBe("absent");
  expect(calls).toEqual([
    ...Array(4).fill("GET https://api.github.com/user error env"),
    "GET https://api.github.com/user error cli",
  ]);
});

test("Claude local só lê auth status, sem cache", async () => {
  const calls: string[] = [];
  for (const [body, state] of [
    [{ loggedIn: false }, "absent"],
    [{ loggedIn: true }, "ok"],
    [{ error: "invalid_token" }, "invalid"],
    [{ error: "insufficient_scope" }, "missing_scope"],
    [{}, "unavailable"],
  ] as const) {
    const result = await Effect.runPromise(
      checkConnection("claude", {
        executable: () => "claude",
        run: async (command, args) => {
          calls.push([command, ...args].join(" "));
          return { stdout: JSON.stringify({ ...body, sentinel }), code: 0 };
        },
      }),
    );
    expect(result).toBe(state);
  }
  expect(calls).toEqual(Array(5).fill("claude auth status --json"));
});
