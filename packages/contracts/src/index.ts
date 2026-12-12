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
export { ADE_RPC_PATH, type AdeRpcClient, AdeRpcGroup } from "./rpc.ts";
