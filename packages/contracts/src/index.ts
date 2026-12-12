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
export { ApprovalDecideRpc, ApprovalRpcs } from "./groups/approval.ts";
export { AdeEvent, type AdeEventPayloads, EventsRpcs, EventsSubscribeRpc } from "./groups/events.ts";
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
export { MessageDelivery, MessageRpcs, MessageSendRpc, TurnInterruptRpc } from "./groups/message.ts";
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
export {
  ClaudeStatus,
  ProvidersRpcs,
  ProvidersStatus,
  ProvidersStatusRpc,
  ToolStatus,
} from "./groups/providers.ts";
export {
  QueueEditRpc,
  QueueListRpc,
  QueuePauseReason,
  QueuePauseRpc,
  QueueRemoveRpc,
  QueueReorderRpc,
  QueueResumeRpc,
  QueueRpcs,
  QueueSendNowRpc,
  QueueState,
} from "./groups/queue.ts";
export { ServerInfo, ServerInfoRpc, ServerRpcs } from "./groups/server.ts";
export {
  Terminal,
  TerminalCloseRpc,
  TerminalCreateRpc,
  TerminalEvent,
  TerminalExitedEvent,
  TerminalListRpc,
  TerminalOutputEvent,
  TerminalResizeRpc,
  TerminalRpcs,
  TerminalSubscribeRpc,
  TerminalWriteRpc,
} from "./groups/terminal.ts";
export {
  Approval,
  ApprovalPart,
  ApprovalQuestion,
  ContextUsage,
  ErrorPart,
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
  TurnErrorKind,
  TurnUsage,
  WorktreeWorkspace,
} from "./groups/thread.ts";
export { ADE_RPC_PATH, type AdeRpcClient, AdeRpcGroup } from "./rpc.ts";
