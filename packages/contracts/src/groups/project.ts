/** `project` group: the folders the ADE works in (ADR 0003 §Projetos, spec m1/01). */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import {
  Busy,
  Cancelled,
  DestinationExists,
  GitError,
  GitHubAuthMissing,
  NetworkError,
  NotAFolder,
  NotFound,
} from "../errors.ts";

export const PermissionMode = Schema.Literals(["auto", "bypass"]);
export type PermissionMode = typeof PermissionMode.Type;

export const Project = Schema.Struct({
  id: Schema.String,
  /** Display name. Starts as the folder name; `project.update` renames it. */
  name: Schema.String,
  /** Absolute path of the folder, as the OS gave it. */
  path: Schema.String,
  /** `origin/HEAD`, else `main`, else `master` (else the checked-out branch). Absent outside git. */
  defaultBranch: Schema.optionalKey(Schema.String),
  /** URL of `origin`, without credentials. Absent without git or without that remote. */
  remoteUrl: Schema.optionalKey(Schema.String),
  pinned: Schema.Boolean,
  collapsed: Schema.Boolean,
  permissionModeDefault: PermissionMode,
  /** ISO 8601 UTC. */
  lastActivityAt: Schema.String,
  /** ISO 8601 UTC. */
  createdAt: Schema.String,
});
export type Project = typeof Project.Type;

/** A repository found by `project.detect` that is not a project yet. */
export const DetectedProject = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
  remoteUrl: Schema.optionalKey(Schema.String),
});
export type DetectedProject = typeof DetectedProject.Type;

/** Phase of a running `project.clone`. */
export const ClonePhase = Schema.Literals([
  "starting",
  "counting",
  "receiving",
  "resolving",
  "checkout",
  "done",
  "failed",
  "cancelled",
]);
export type ClonePhase = typeof ClonePhase.Type;

/** Payload of the `clone.progress` event. `percent` is the whole clone, 0 to 100. */
export const CloneProgress = Schema.Struct({
  /** The `repo` of the `project.clone` call, as it was sent (trimmed). */
  repo: Schema.String,
  percent: Schema.Number,
  phase: ClonePhase,
});
export type CloneProgress = typeof CloneProgress.Type;

export const ProjectListRpc = Rpc.make("project.list", {
  payload: Schema.Struct({}),
  success: Schema.Array(Project),
});

export const ProjectAddFolderRpc = Rpc.make("project.addFolder", {
  payload: Schema.Struct({ path: Schema.String }),
  success: Project,
  error: NotAFolder,
});

export const ProjectCloneRpc = Rpc.make("project.clone", {
  payload: Schema.Struct({
    /**
     * `owner/name` on GitHub, or a clone URL: `https://github.com/owner/name`, `git@github.com:owner/name.git`
     * (both cloned over https with the GitHub token), or any other `https://`, `ssh://`, `git@host:path`
     * or `file://` URL (cloned as is, without the token). A login inside an https URL is dropped.
     */
    repo: Schema.String,
    /** Folder the clone goes in (`<parentDir>/<name>`). Default: `project.defaults().cloneDir`. */
    parentDir: Schema.optionalKey(Schema.String),
  }),
  success: Project,
  /**
   * `GitHubAuthMissing` (GitHub without a token: "Conecte o GitHub"), `DestinationExists` (the folder is
   * there and is neither empty nor a clone), `NetworkError`, `Cancelled` (`project.cancelClone`), `Busy`
   * (the same `repo` is already being cloned), `NotAFolder` (the parent folder cannot be created) and
   * `GitError` (invalid `repo`, or git failed).
   */
  error: Schema.Union([GitHubAuthMissing, GitError, NotAFolder, DestinationExists, NetworkError, Cancelled, Busy]),
});

export const ProjectCancelCloneRpc = Rpc.make("project.cancelClone", {
  /** The same `repo` sent to `project.clone`. */
  payload: Schema.Struct({ repo: Schema.String }),
  /** `cancelled: false` when no clone of `repo` is running. */
  success: Schema.Struct({ cancelled: Schema.Boolean }),
});

/** Where the add-project dialogs start: the clone folder and the folders `project.detect` scans. */
export const ProjectDefaults = Schema.Struct({
  cloneDir: Schema.String,
  detectRoots: Schema.Array(Schema.String),
});
export type ProjectDefaults = typeof ProjectDefaults.Type;

export const ProjectDefaultsRpc = Rpc.make("project.defaults", {
  payload: Schema.Struct({}),
  success: ProjectDefaults,
});

export const ProjectDetectRpc = Rpc.make("project.detect", {
  payload: Schema.Struct({
    /** Folders to scan. Default: `project.defaults().detectRoots` (Desktop, Documents and `C:\dev`). */
    roots: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  success: Schema.Array(DetectedProject),
});

export const ProjectUpdateRpc = Rpc.make("project.update", {
  payload: Schema.Struct({
    id: Schema.String,
    pinned: Schema.optionalKey(Schema.Boolean),
    collapsed: Schema.optionalKey(Schema.Boolean),
    name: Schema.optionalKey(Schema.String),
    permissionModeDefault: Schema.optionalKey(PermissionMode),
  }),
  success: Project,
  error: NotFound,
});

export const ProjectRemoveRpc = Rpc.make("project.remove", {
  payload: Schema.Struct({ id: Schema.String }),
  success: Schema.Struct({}),
  error: NotFound,
});

export const ProjectRpcs = RpcGroup.make(
  ProjectListRpc,
  ProjectAddFolderRpc,
  ProjectCloneRpc,
  ProjectCancelCloneRpc,
  ProjectDefaultsRpc,
  ProjectDetectRpc,
  ProjectUpdateRpc,
  ProjectRemoveRpc,
);
