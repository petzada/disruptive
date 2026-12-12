/**
 * Where the ade-server is: the desktop shell (Tauri command `ade_connection` + event `ade-restarted`)
 * or, in the web dev server, `VITE_ADE_URL` with the token in the URL itself.
 *
 * The Tauri names are isolated here so they are easy to adjust to the shell (0.3.2).
 */
import {
  type AdeClient,
  type AdeEndpoint,
  type AdeEndpointSource,
  localEndpoint,
  parseEndpointUrl,
} from "@disruptive/contracts/client";

/** Payload of the `ade_connection` command and of the `ade-restarted` event. */
export interface AdeConnectionInfo {
  readonly port: number;
  readonly token: string;
}

export const ADE_CONNECTION_COMMAND = "ade_connection";
export const ADE_RESTARTED_EVENT = "ade-restarted";

export interface AdeSource {
  /** Read again before every dial. */
  readonly endpoint: AdeEndpointSource;
  /** Calls `listener` with the new endpoint when the server is restarted. Returns the unsubscribe. */
  readonly onRestart?: (listener: (endpoint: AdeEndpoint) => void) => () => void;
}

/** True inside the Tauri webview. */
export function isTauri(): boolean {
  return typeof globalThis === "object" && "__TAURI_INTERNALS__" in globalThis;
}

const toEndpoint = (info: AdeConnectionInfo): AdeEndpoint => localEndpoint(info.port, info.token);

/** The desktop shell: asks for `{port, token}` on each dial and follows `ade-restarted`. */
export function tauriSource(): AdeSource {
  return {
    endpoint: async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      return toEndpoint(await invoke<AdeConnectionInfo>(ADE_CONNECTION_COMMAND));
    },
    onRestart: (listener) => {
      let stopped = false;
      let unlisten: (() => void) | undefined;
      void import("@tauri-apps/api/event")
        .then(({ listen }) =>
          listen<AdeConnectionInfo>(ADE_RESTARTED_EVENT, (event) => listener(toEndpoint(event.payload))),
        )
        .then((stop) => {
          if (stopped) stop();
          else unlisten = stop;
        });
      return () => {
        stopped = true;
        unlisten?.();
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
 * Applies restarts to the client: dials the endpoint from the event right away, and goes back to
 * the source for later dials. Returns the unsubscribe.
 */
export function followRestarts(client: AdeClient, source: AdeSource): () => void {
  if (source.onRestart === undefined) return () => {};
  return source.onRestart((endpoint) => {
    let next: AdeEndpoint | undefined = endpoint;
    client.setEndpoint(() => {
      if (next === undefined) return typeof source.endpoint === "function" ? source.endpoint() : source.endpoint;
      const current = next;
      next = undefined;
      return current;
    });
  });
}
