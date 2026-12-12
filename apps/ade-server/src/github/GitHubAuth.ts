/**
 * `github.authStatus`, `github.setToken` and `github.clearToken` (issue 1.7.1).
 *
 * - `authStatus`: which source has a token (env > gh > keyring) and, via `GET /user`, its login and
 *   OAuth scopes. A token GitHub refuses (401) shows its source without a login.
 * - `setToken`: checks the pasted token with `GET /user` and only then saves it in the keyring.
 *   A refused token is never saved. Answers only the login.
 * - `clearToken`: deletes the token from the keyring (env and gh are not ours to clear).
 *
 * The token never goes into logs, errors, events or RPC answers.
 */
import { type GitHubAuthStatus, GitHubError } from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { findGitHubCredential, type GitHubTokenSource } from "./auth.ts";
import { type GitHubClient, makeGitHubClient, redactToken } from "./client.ts";
import { MAX_VALUE_UTF16 } from "./credentialManager.ts";
import { defaultTokenStore, type TokenStore } from "./keyring.ts";

export interface GitHubAuthOptions {
  readonly client?: GitHubClient;
  /** Env and gh sources; the keyring is `keyring` below. */
  readonly token?: Omit<GitHubTokenSource, "keyring">;
  /** Default: the Credential Manager on Windows, unavailable elsewhere. */
  readonly keyring?: TokenStore;
}

export interface GitHubAuthShape {
  readonly status: Effect.Effect<GitHubAuthStatus, GitHubError>;
  readonly setToken: (token: string) => Effect.Effect<{ readonly login: string }, GitHubError>;
  readonly clearToken: Effect.Effect<{ readonly removed: boolean }, GitHubError>;
}

export class GitHubAuth extends Context.Service<GitHubAuth, GitHubAuthShape>()("disruptive/ade/GitHubAuth") {}

/** A token is one line of visible ASCII; GitHub tokens are 40 to ~255 characters. */
const TOKEN_PATTERN = /^[\x21-\x7e]+$/;

/** Splits `X-OAuth-Scopes` (`"repo, read:org"`); `undefined` when absent (fine-grained tokens). */
export function scopesOf(headers: Pick<Headers, "get">): ReadonlyArray<string> | undefined {
  const header = headers.get("x-oauth-scopes");
  if (header === null) return undefined;
  return header
    .split(",")
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);
}

const loginOf = (body: unknown): string | undefined =>
  typeof body === "object" && body !== null && "login" in body && typeof body.login === "string"
    ? body.login
    : undefined;

export const make = (options: GitHubAuthOptions = {}): GitHubAuthShape => {
  const client = options.client ?? makeGitHubClient();
  const keyring = options.keyring ?? defaultTokenStore();
  const sources: GitHubTokenSource = { ...(options.token ?? {}), keyring };

  /** `GET /user` with `token`: the login and scopes. */
  const whoAmI = (token: string) =>
    client.request(token, { path: "/user" }).pipe(
      Effect.flatMap((response) => {
        const login = loginOf(response.body);
        if (login === undefined) {
          return Effect.fail(new GitHubError({ status: response.status, message: "invalid JSON" }));
        }
        const scopes = scopesOf(response.headers);
        return Effect.succeed({ login, ...(scopes === undefined ? {} : { scopes }) });
      }),
    );

  const status: GitHubAuthShape["status"] = Effect.gen(function* () {
    const credential = yield* findGitHubCredential(sources);
    if (credential === null) return { source: null };
    return yield* whoAmI(credential.token).pipe(
      Effect.map((user): GitHubAuthStatus => ({ source: credential.source, ...user })),
      Effect.catchIf(
        (error) => error.status === 401,
        () => Effect.succeed<GitHubAuthStatus>({ source: credential.source }),
      ),
    );
  }).pipe(Effect.withSpan("GitHubAuth.status"));

  const setToken: GitHubAuthShape["setToken"] = (input) =>
    Effect.gen(function* () {
      const token = input.trim();
      if (token.length === 0 || token.length > MAX_VALUE_UTF16 || !TOKEN_PATTERN.test(token)) {
        return yield* Effect.fail(new GitHubError({ status: 400, message: "invalid token format" }));
      }
      if (!keyring.available) {
        return yield* Effect.fail(new GitHubError({ status: 0, message: "the OS keyring is not available" }));
      }
      const { login } = yield* whoAmI(token);
      yield* Effect.tryPromise({
        try: () => keyring.set(token),
        catch: (cause) =>
          new GitHubError({
            status: 0,
            message: redactToken(
              `could not save the token in the OS keyring${cause instanceof Error ? `: ${cause.message}` : ""}`,
              token,
            ),
          }),
      });
      yield* Effect.logInfo("github.token.saved").pipe(Effect.annotateLogs({ login }));
      return { login };
    }).pipe(Effect.withSpan("GitHubAuth.setToken"));

  const clearToken: GitHubAuthShape["clearToken"] = Effect.tryPromise({
    try: () => keyring.delete(),
    catch: (cause) =>
      new GitHubError({
        status: 0,
        message: `could not delete the token from the OS keyring${cause instanceof Error ? `: ${cause.message}` : ""}`,
      }),
  }).pipe(
    Effect.tap((removed) => Effect.logInfo("github.token.cleared").pipe(Effect.annotateLogs({ removed }))),
    Effect.map((removed) => ({ removed })),
    Effect.withSpan("GitHubAuth.clearToken"),
  );

  return GitHubAuth.of({ status, setToken, clearToken });
};

export const layer = (options: GitHubAuthOptions = {}): Layer.Layer<GitHubAuth> =>
  Layer.succeed(GitHubAuth, make(options));
