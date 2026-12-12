/** Connection of the UI to the local ade-server. */
export { type Ade, AdeContext, AdeProvider, type AdeProviderProps, createAde, useAde } from "./context.ts";
export {
  ADE_CONNECTION_COMMAND,
  ADE_RESTARTED_EVENT,
  type AdeConnectionInfo,
  type AdeSource,
  envSource,
  followRestarts,
  isTauri,
  resolveAdeSource,
  tauriSource,
} from "./source.ts";
