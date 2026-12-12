/**
 * Typed RPC errors (docs/contracts/ade-rpc.md, §Erros). Each one travels with its `_tag` and has an
 * i18n key `errors.<tag>`; the fields are the interpolation variables of that message.
 */
import * as Schema from "effect/Schema";

export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {}) {}

export class NotAFolder extends Schema.TaggedError<NotAFolder>()("NotAFolder", {}) {}

export class GitError extends Schema.TaggedError<GitError>()("GitError", {
  stderr: Schema.String,
}) {}

export class GitHubAuthMissing extends Schema.TaggedError<GitHubAuthMissing>()("GitHubAuthMissing", {}) {}

export class GitHubError extends Schema.TaggedError<GitHubError>()("GitHubError", {
  status: Schema.Number,
  message: Schema.String,
}) {}

export class ProviderNotInstalled extends Schema.TaggedError<ProviderNotInstalled>()("ProviderNotInstalled", {}) {}

export class ProviderNotLoggedIn extends Schema.TaggedError<ProviderNotLoggedIn>()("ProviderNotLoggedIn", {}) {}

export class WorktreeDirty extends Schema.TaggedError<WorktreeDirty>()("WorktreeDirty", {}) {}

export class Busy extends Schema.TaggedError<Busy>()("Busy", {}) {}

/** Every typed error of the contract. RPCs declare the subset they can fail with. */
export const AdeError = Schema.Union([
  NotFound,
  NotAFolder,
  GitError,
  GitHubAuthMissing,
  GitHubError,
  ProviderNotInstalled,
  ProviderNotLoggedIn,
  WorktreeDirty,
  Busy,
]);
export type AdeError = typeof AdeError.Type;
export type AdeErrorTag = AdeError["_tag"];

export const adeErrorTags: ReadonlyArray<AdeErrorTag> = [
  "NotFound",
  "NotAFolder",
  "GitError",
  "GitHubAuthMissing",
  "GitHubError",
  "ProviderNotInstalled",
  "ProviderNotLoggedIn",
  "WorktreeDirty",
  "Busy",
];

/** i18n key and variables for an error: `t(key, vars)`. */
export function errorMessageKey(error: AdeError): {
  readonly key: `errors.${AdeErrorTag}`;
  readonly vars: Readonly<Record<string, string | number>>;
} {
  switch (error._tag) {
    case "GitError":
      return { key: "errors.GitError", vars: { stderr: error.stderr } };
    case "GitHubError":
      return { key: "errors.GitHubError", vars: { status: error.status, message: error.message } };
    default:
      return { key: `errors.${error._tag}`, vars: {} };
  }
}
