/** `project` group: the folders the ADE works in (ADR 0003 §Projetos, spec m1/01). */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { GitError, GitHubAuthMissing, NotAFolder, NotFound } from "../errors.ts";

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
]);
export type ClonePhase = typeof ClonePhase.Type;

/** Payload of the `clone.progress` event. `percent` is the whole clone, 0 to 100. */
export const CloneProgress = Schema.Struct({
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
    /** `owner/name` on GitHub. */
    repo: Schema.String,
    /** Folder the clone goes in (`<parentDir>/<name>`). Default: `C:\dev`. */
    parentDir: Schema.optionalKey(Schema.String),
  }),
  success: Project,
  error: Schema.Union([GitHubAuthMissing, GitError, NotAFolder]),
});

export const ProjectDetectRpc = Rpc.make("project.detect", {
  payload: Schema.Struct({
    /** Folders to scan. Default: Desktop, Documents and `C:\dev`. */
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
  ProjectDetectRpc,
  ProjectUpdateRpc,
  ProjectRemoveRpc,
);
