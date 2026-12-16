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

/** `git.shipIt`/`git.commit`: no change to commit and no commit to push. */
export class NoChanges extends Schema.TaggedError<NoChanges>()("NoChanges", {}) {}

/** The repository has no `origin` remote (nothing to push to, no PR possible). */
export class NoRemote extends Schema.TaggedError<NoRemote>()("NoRemote", {}) {}

export class RepoNotCloned extends Schema.TaggedError<RepoNotCloned>()("RepoNotCloned", { repo: Schema.String }) {}

/** The remote has commits the branch lacks (non-fast-forward): pull or rebase, then push again. */
export class PushNonFastForward extends Schema.TaggedError<PushNonFastForward>()("PushNonFastForward", {
  stderr: Schema.String,
}) {}

/** The remote refused the push for another reason (protected branch, permissions, server hook). */
export class PushRejected extends Schema.TaggedError<PushRejected>()("PushRejected", {
  stderr: Schema.String,
}) {}

/** A git hook (`pre-commit`, `commit-msg`, `pre-push`) failed; `output` is what it printed (the end). */
export class HookFailed extends Schema.TaggedError<HookFailed>()("HookFailed", {
  hook: Schema.String,
  output: Schema.String,
}) {}

/** The worktree has unmerged files (a merge or rebase in the middle): resolve them first. */
export class MergeConflict extends Schema.TaggedError<MergeConflict>()("MergeConflict", {
  files: Schema.Array(Schema.String),
}) {}

/** The GitHub API rate limit is exhausted. `resetAt`: ISO 8601 when it lifts, or `""` if unknown. */
export class GitHubRateLimited extends Schema.TaggedError<GitHubRateLimited>()("GitHubRateLimited", {
  resetAt: Schema.String,
}) {}

/** `settings.update`: `key` has a value out of range; nothing was saved. */
export class InvalidSetting extends Schema.TaggedError<InvalidSetting>()("InvalidSetting", {
  key: Schema.String,
}) {}

/**
 * `attachment.upload`: the bytes are not an accepted image (`type`: png, jpg, gif, webp, checked by
 * their content) or go over the limit (`size`: 10 MB).
 */
export class AttachmentRejected extends Schema.TaggedError<AttachmentRejected>()("AttachmentRejected", {
  reason: Schema.Literals(["type", "size"]),
}) {}

/** `files.*`: the path is absolute, has `..`, points into `.git/`, or a link takes it out of the worktree. */
export class InvalidPath extends Schema.TaggedError<InvalidPath>()("InvalidPath", {
  path: Schema.String,
}) {}

/**
 * `files.write` with `expectedMtime`: the file changed on disk (or was deleted) since it was read.
 * `mtime`: the one on disk now (`0` when the file is gone).
 */
export class FileConflict extends Schema.TaggedError<FileConflict>()("FileConflict", {
  mtime: Schema.Number,
}) {}

/** `project.clone`: the destination folder already exists and is not an empty folder nor a clone. */
export class DestinationExists extends Schema.TaggedError<DestinationExists>()("DestinationExists", {
  path: Schema.String,
}) {}

/** The remote could not be reached (no network, DNS, proxy or the host is down). */
export class NetworkError extends Schema.TaggedError<NetworkError>()("NetworkError", {}) {}

/** The operation was cancelled by the user (`project.cancelClone`). */
export class Cancelled extends Schema.TaggedError<Cancelled>()("Cancelled", {}) {}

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
  NoChanges,
  NoRemote,
  PushNonFastForward,
  PushRejected,
  HookFailed,
  MergeConflict,
  GitHubRateLimited,
  InvalidSetting,
  AttachmentRejected,
  InvalidPath,
  FileConflict,
  DestinationExists,
  NetworkError,
  Cancelled,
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
  "NoChanges",
  "NoRemote",
  "PushNonFastForward",
  "PushRejected",
  "HookFailed",
  "MergeConflict",
  "GitHubRateLimited",
  "InvalidSetting",
  "AttachmentRejected",
  "InvalidPath",
  "FileConflict",
  "DestinationExists",
  "NetworkError",
  "Cancelled",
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
    case "PushNonFastForward":
      return { key: "errors.PushNonFastForward", vars: { stderr: error.stderr } };
    case "PushRejected":
      return { key: "errors.PushRejected", vars: { stderr: error.stderr } };
    case "HookFailed":
      return { key: "errors.HookFailed", vars: { hook: error.hook, output: error.output } };
    case "MergeConflict":
      return { key: "errors.MergeConflict", vars: { files: error.files.join(", "), count: error.files.length } };
    case "GitHubRateLimited":
      return { key: "errors.GitHubRateLimited", vars: { resetAt: error.resetAt } };
    case "InvalidSetting":
      return { key: "errors.InvalidSetting", vars: { key: error.key } };
    case "InvalidPath":
      return { key: "errors.InvalidPath", vars: { path: error.path } };
    case "DestinationExists":
      return { key: "errors.DestinationExists", vars: { path: error.path } };
    default:
      return { key: `errors.${error._tag}`, vars: {} };
  }
}
