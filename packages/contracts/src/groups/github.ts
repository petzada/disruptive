/** `github` group: what the ADE reads from the GitHub API. */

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

export const GitHubRpcs = RpcGroup.make(GitHubListReposRpc);
