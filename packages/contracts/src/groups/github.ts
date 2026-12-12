/** `github` group: GitHub authentication and what the ADE reads from the GitHub API. */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { GitHubAuthMissing, GitHubError } from "../errors.ts";

export const GitHubRepo = Schema.Struct({
  /** `owner/name`. */
  fullName: Schema.String,
  private: Schema.Boolean,
  /** ISO 8601 UTC. */
  updatedAt: Schema.String,
});
export type GitHubRepo = typeof GitHubRepo.Type;

export const GitHubListReposRpc = Rpc.make("github.listRepos", {
  payload: Schema.Struct({
    /** User or organization. Without it, the default owners (`petzada` and `marct-tecnologia`). */
    owner: Schema.optionalKey(Schema.String),
  }),
  /** Most recently updated first. */
  success: Schema.Array(GitHubRepo),
  error: Schema.Union([GitHubAuthMissing, GitHubError]),
});

/**
 * Where the token in use comes from, in this order: `env` (`GH_TOKEN`/`GITHUB_TOKEN`), `gh`
 * (`gh auth token`), `keyring` (token pasted by the user, in the OS keyring).
 */
export const GitHubAuthSource = Schema.Literals(["env", "gh", "keyring"]);
export type GitHubAuthSource = typeof GitHubAuthSource.Type;

export const GitHubAuthStatus = Schema.Struct({
  /** `null`: no source has a token (show "Conecte o GitHub"). */
  source: Schema.NullOr(GitHubAuthSource),
  /** GitHub login of the token. Absent when there is no token or GitHub refused it (401). */
  login: Schema.optionalKey(Schema.String),
  /** OAuth scopes (`X-OAuth-Scopes`). Absent for fine-grained tokens, which do not list them. */
  scopes: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type GitHubAuthStatus = typeof GitHubAuthStatus.Type;

export const GitHubAuthStatusRpc = Rpc.make("github.authStatus", {
  payload: Schema.Struct({}),
  success: GitHubAuthStatus,
  /** Network failure or GitHub error other than 401 while checking the token. */
  error: GitHubError,
});

export const GitHubSetTokenRpc = Rpc.make("github.setToken", {
  /** The pasted token. Checked with `GET /user` before it is saved; never logged nor echoed back. */
  payload: Schema.Struct({ token: Schema.String }),
  success: Schema.Struct({ login: Schema.String }),
  /** 401: GitHub refused the token (nothing saved). 0: network or keyring failure. */
  error: GitHubError,
});

export const GitHubClearTokenRpc = Rpc.make("github.clearToken", {
  payload: Schema.Struct({}),
  /** `removed: false` when there was no token in the keyring. */
  success: Schema.Struct({ removed: Schema.Boolean }),
  error: GitHubError,
});

export const GitHubRpcs = RpcGroup.make(
  GitHubListReposRpc,
  GitHubAuthStatusRpc,
  GitHubSetTokenRpc,
  GitHubClearTokenRpc,
);
