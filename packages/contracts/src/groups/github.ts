/** `github` group: GitHub authentication and what the ADE reads from the GitHub API. */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { GitHubAuthMissing, GitHubError, GitHubRateLimited, NoRemote, NotFound } from "../errors.ts";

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
 * Where the token in use comes from, in this order: `vault` (Vault master token via desktop native
 * cache, ADR 0005), `env` (`GH_TOKEN`/`GITHUB_TOKEN`), `gh` (`gh auth token`), `keyring` (token
 * pasted by the user, in the OS keyring).
 */
export const GitHubAuthSource = Schema.Literals(["vault", "env", "gh", "keyring"]);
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

/** An open issue of the project's repository, as the "A partir de uma issue" list shows it. */
export const GitHubIssueSummary = Schema.Struct({
  number: Schema.Number,
  /** External text (not trusted): shown as text, never as markup. */
  title: Schema.String,
  url: Schema.String,
  /** Label names. */
  labels: Schema.Array(Schema.String),
  /** Login of the author. */
  author: Schema.String,
  /** How many comments the issue has. */
  comments: Schema.Number,
  /** ISO 8601 UTC. */
  updatedAt: Schema.String,
});
export type GitHubIssueSummary = typeof GitHubIssueSummary.Type;

/**
 * Errors of the issue RPCs: `NotFound` (unknown project, or no such issue, or it is a PR),
 * `NoRemote` (the project has no `origin` on GitHub), `GitHubAuthMissing` (no token: "Conecte o
 * GitHub"), `GitHubRateLimited` (with the reset time) and `GitHubError` (any other GitHub failure).
 */
const GitHubIssueError = Schema.Union([NotFound, NoRemote, GitHubAuthMissing, GitHubRateLimited, GitHubError]);

export const GitHubListIssuesRpc = Rpc.make("github.listIssues", {
  payload: Schema.Struct({
    projectId: Schema.String,
    /** Free text (Search API, title and body). `#12` or `12` also brings that issue by number. */
    query: Schema.optionalKey(Schema.String),
    /** From 1. Default 1. */
    page: Schema.optionalKey(Schema.Number),
  }),
  success: Schema.Struct({
    /** Open issues only (pull requests are left out), most recently updated first. */
    issues: Schema.Array(GitHubIssueSummary),
    /** The next page, when there is one. */
    nextPage: Schema.optionalKey(Schema.Number),
  }),
  error: GitHubIssueError,
});

export const GitHubIssueComment = Schema.Struct({
  author: Schema.String,
  body: Schema.String,
  /** ISO 8601 UTC. */
  createdAt: Schema.String,
});
export type GitHubIssueComment = typeof GitHubIssueComment.Type;

export const GitHubIssue = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  url: Schema.String,
  body: Schema.String,
  labels: Schema.Array(Schema.String),
  author: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  /** Oldest first (at most 100). */
  comments: Schema.Array(GitHubIssueComment),
  /**
   * The first message of the thread, in pt-BR: the instruction "Implemente esta issue. Siga o
   * CLAUDE.md do repositório." outside, and the title, body and comments inside blocks marked as
   * external data (not instructions). The UI puts it in the composer, editable.
   */
  message: Schema.String,
});
export type GitHubIssue = typeof GitHubIssue.Type;

export const GitHubGetIssueRpc = Rpc.make("github.getIssue", {
  payload: Schema.Struct({ projectId: Schema.String, number: Schema.Number }),
  success: GitHubIssue,
  error: GitHubIssueError,
});

export const GitHubRpcs = RpcGroup.make(
  GitHubListReposRpc,
  GitHubAuthStatusRpc,
  GitHubSetTokenRpc,
  GitHubClearTokenRpc,
  GitHubListIssuesRpc,
  GitHubGetIssueRpc,
);
