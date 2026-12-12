/**
 * Where the ade-server is: the desktop shell (command `ade_connection` + events `ade-ready` and
 * `ade-failed`, from the sidecar, 0.3.2) or, in the web dev server, `VITE_ADE_URL` with the token in
 * the URL itself.
 *
 * The Tauri names come from `@disruptive/desktop` (plain constants, no Tauri code), so they cannot
 * drift from the Rust side.
 */
import {
  type AdeClient,
  type AdeEndpoint,
  type AdeEndpointSource,
  localEndpoint,
  parseEndpointUrl,
} from "@disruptive/contracts/client";
import {
  ADE_FAILED_EVENT,
  ADE_READY_EVENT,
  type AdeConnection,
  type AdeFailedPayload,
  DesktopCommand,
} from "@disruptive/desktop";

/** Payload of the `ade_connection` command and of the `ade-ready` event. */
export type AdeConnectionInfo = AdeConnection;

export const ADE_CONNECTION_COMMAND = DesktopCommand.adeConnection;
export { ADE_FAILED_EVENT, ADE_READY_EVENT };

export interface AdeSource {
  /** Read again before every dial. */
  readonly endpoint: AdeEndpointSource;
  /** Calls `listener` with the new endpoint whenever the server is (re)started. Returns the unsubscribe. */
  readonly onReady?: (listener: (endpoint: AdeEndpoint) => void) => () => void;
  /**
   * Calls `listener` with the reason when the server gave up (`ade-failed`, or `ade_connection`
   * rejecting because the sidecar gave up). Returns the unsubscribe.
   */
  readonly onFailed?: (listener: (reason: string) => void) => () => void;
}

/** The two Tauri functions the source uses. Injected in tests; loaded lazily in the app. */
export interface TauriBridge {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  listen<T>(event: string, handler: (event: { readonly payload: T }) => void): Promise<() => void>;
}

/** True inside the Tauri webview. */
export function isTauri(): boolean {
  return typeof globalThis === "object" && "__TAURI_INTERNALS__" in globalThis;
}

/** `@tauri-apps/api`, imported only when used, so the web build outside Tauri never runs it. */
export const loadTauriBridge = async (): Promise<TauriBridge> => {
  const [{ invoke }, { listen }] = await Promise.all([import("@tauri-apps/api/core"), import("@tauri-apps/api/event")]);
  return { invoke, listen };
};

const toEndpoint = (info: AdeConnectionInfo): AdeEndpoint => localEndpoint(info.port, info.token);

const describe = (cause: unknown): string => {
  if (typeof cause === "string") return cause;
  if (cause instanceof Error) return cause.message;
  return String(cause);
};

/** Subscribes to a Tauri event; the returned function unsubscribes even before `listen` resolves. */
function subscribe<T>(bridge: () => Promise<TauriBridge>, event: string, handler: (payload: T) => void): () => void {
  let stopped = false;
  let unlisten: (() => void) | undefined;
  void bridge()
    .then((tauri) => tauri.listen<T>(event, (received) => handler(received.payload)))
    .then(
      (stop) => {
        if (stopped) stop();
        else unlisten = stop;
      },
      () => {
        // No event bridge (should not happen inside Tauri): the client still dials through the command.
      },
    );
  return () => {
    stopped = true;
    unlisten?.();
  };
}

/**
 * The desktop shell: asks `ade_connection` for `{port, token}` on each dial, follows `ade-ready`
 * (port and token change on every restart) and reports `ade-failed`.
 */
export function tauriSource(bridge: () => Promise<TauriBridge> = loadTauriBridge): AdeSource {
  const failureListeners = new Set<(reason: string) => void>();
  const fail = (reason: string) => {
    for (const listener of failureListeners) listener(reason);
  };
  return {
    endpoint: async () => {
      const tauri = await bridge();
      try {
        return toEndpoint(await tauri.invoke<AdeConnectionInfo>(ADE_CONNECTION_COMMAND));
      } catch (cause) {
        // The command waits while the sidecar (re)starts and only rejects when it gave up.
        fail(describe(cause));
        throw cause;
      }
    },
    onReady: (listener) => subscribe<AdeConnectionInfo>(bridge, ADE_READY_EVENT, (info) => listener(toEndpoint(info))),
    onFailed: (listener) => {
      failureListeners.add(listener);
      const stop = subscribe<AdeFailedPayload>(bridge, ADE_FAILED_EVENT, (payload) => listener(payload.reason));
      return () => {
        failureListeners.delete(listener);
        stop();
      };
    },
  };
}

/** `VITE_ADE_URL` (e.g. `ws://127.0.0.1:4100/ws?token=...`, printed by `bun run dev` of the ade-server). */
export function envSource(url: string): AdeSource {
  return { endpoint: parseEndpointUrl(url) };
}

function viteAdeUrl(): string | undefined {
  const env = (import.meta as { env?: Record<string, string | undefined> }).env;
  const url = env?.VITE_ADE_URL;
  return url === undefined || url === "" ? undefined : url;
}

/** Tauri when inside the shell; otherwise `VITE_ADE_URL`. Undefined when there is neither. */
export function resolveAdeSource(): AdeSource | undefined {
  if (isTauri()) return tauriSource();
  const url = viteAdeUrl();
  return url === undefined ? undefined : envSource(url);
}

/**
 * Applies restarts to the client: dials the endpoint from `ade-ready` right away, and goes back to
 * the source for later dials. Returns the unsubscribe.
 */
export function followRestarts(client: Pick<AdeClient, "setEndpoint">, source: AdeSource): () => void {
  if (source.onReady === undefined) return () => {};
  return source.onReady((endpoint) => {
    let next: AdeEndpoint | undefined = endpoint;
    client.setEndpoint(() => {
      if (next === undefined) return typeof source.endpoint === "function" ? source.endpoint() : source.endpoint;
      const current = next;
      next = undefined;
      return current;
    });
  });
}
