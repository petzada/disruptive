/** Framework-agnostic RPC client of the ade-server (no UI, no Solid/React). */
export {
  type AdeClient,
  AdeClientClosedError,
  type AdeClientOptions,
  type AdeEndpoint,
  type AdeEndpointSource,
  type ConnectionState,
  createAdeClient,
  endpointSocketUrl,
  localEndpoint,
  parseEndpointUrl,
} from "./AdeClient.ts";
export { type BackoffOptions, backoffDelay, DEFAULT_BACKOFF_INITIAL_MS, DEFAULT_BACKOFF_MAX_MS } from "./backoff.ts";
export { makeObservable, type Observable, type WritableObservable } from "./observable.ts";
