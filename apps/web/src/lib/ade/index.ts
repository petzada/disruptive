/** Connection of the UI to the local ade-server. */
export {
  type Ade,
  AdeContext,
  AdeProvider,
  type AdeProviderProps,
  type AdeStatus,
  createAde,
  useAde,
} from "./context.ts";
export {
  ADE_CONNECTION_COMMAND,
  ADE_FAILED_EVENT,
  ADE_READY_EVENT,
  type AdeConnectionInfo,
  type AdeSource,
  envSource,
  followRestarts,
  isTauri,
  loadTauriBridge,
  resolveAdeSource,
  type TauriBridge,
  tauriSource,
} from "./source.ts";
