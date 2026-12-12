/** Schemas and RPC shared by the UI and the servers. The framework-agnostic client is in `./client`. */
export const packageName = "@disruptive/contracts";

export {
  AdeError,
  type AdeErrorTag,
  adeErrorTags,
  Busy,
  errorMessageKey,
  GitError,
  GitHubAuthMissing,
  GitHubError,
  NotAFolder,
  NotFound,
  ProviderNotInstalled,
  ProviderNotLoggedIn,
  WorktreeDirty,
} from "./errors.ts";
export {
  GitHubAuthSource,
  GitHubAuthStatus,
  GitHubAuthStatusRpc,
  GitHubClearTokenRpc,
  GitHubListReposRpc,
  GitHubRepo,
  GitHubRpcs,
  GitHubSetTokenRpc,
} from "./groups/github.ts";
export {
  ClonePhase,
  CloneProgress,
  DetectedProject,
  PermissionMode,
  Project,
  ProjectAddFolderRpc,
  ProjectCloneRpc,
  ProjectDetectRpc,
  ProjectListRpc,
  ProjectRemoveRpc,
  ProjectRpcs,
  ProjectUpdateRpc,
} from "./groups/project.ts";
export { ServerInfo, ServerInfoRpc, ServerRpcs } from "./groups/server.ts";
export { ADE_RPC_PATH, type AdeRpcClient, AdeRpcGroup } from "./rpc.ts";
