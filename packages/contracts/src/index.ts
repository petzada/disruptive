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
export { AdeEvent, type AdeEventPayloads, EventsRpcs, EventsSubscribeRpc } from "./groups/events.ts";
export { GitHubListReposRpc, GitHubRepo, GitHubRpcs } from "./groups/github.ts";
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
export {
  Approval,
  ApprovalPart,
  ContextUsage,
  FileRefPart,
  FolderWorkspace,
  ImagePart,
  MarkerPart,
  Message,
  Part,
  QueuedMessage,
  TextPart,
  ThinkingPart,
  Thread,
  ThreadCreateRpc,
  ThreadDetail,
  ThreadGetRpc,
  ThreadIssue,
  ThreadListRpc,
  ThreadPr,
  ThreadRenameRpc,
  ThreadRpcs,
  ThreadSetModelRpc,
  ThreadSetPermissionModeRpc,
  ThreadStatus,
  ThreadWorkspace,
  ToolCallPart,
  WorktreeWorkspace,
} from "./groups/thread.ts";
export { ADE_RPC_PATH, type AdeRpcClient, AdeRpcGroup } from "./rpc.ts";
