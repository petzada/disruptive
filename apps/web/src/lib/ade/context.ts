/**
 * Solid binding of the ade-server client: `<AdeProvider>` and `useAde()`, with the connection state,
 * the last failure and `server.info` as signals. The client itself (`@disruptive/contracts/client`)
 * has no UI.
 */
import type { ServerInfo } from "@disruptive/contracts";
import { type AdeClient, type ConnectionState, createAdeClient } from "@disruptive/contracts/client";
import {
  type Accessor,
  createComponent,
  createContext,
  createSignal,
  onCleanup,
  type Element as SolidElement,
  useContext,
} from "solid-js";

import { type AdeSource, followRestarts, resolveAdeSource } from "./source.ts";

/** The client's states, plus `unavailable`: there is no server to connect to (web dev without `VITE_ADE_URL`). */
export type AdeStatus = ConnectionState | "unavailable";

export interface Ade {
  /** Undefined when there is no server to connect to. */
  readonly client: AdeClient | undefined;
  /** `connecting`, `open`, `reconnecting`, `closed` or `unavailable`. */
  readonly state: Accessor<AdeStatus>;
  /** Last `server.info`, read again on every (re)connection. Undefined until the first answer. */
  readonly serverInfo: Accessor<ServerInfo | undefined>;
  /** Why the server gave up (sidecar `ade-failed`). Cleared when it is ready again or on `retry()`. */
  readonly failure: Accessor<string | undefined>;
  /** Clears the failure and dials again right away, with the backoff reset. */
  readonly retry: () => void;
}

export const AdeContext = createContext<Ade>();

/** Follows `client` (and, when given, the failures of `source`) with signals for as long as the current owner lives. */
export function createAde(client: AdeClient, source?: AdeSource): Ade {
  const [state, setState] = createSignal<AdeStatus>(client.state.get());
  const [serverInfo, setServerInfo] = createSignal<ServerInfo | undefined>(undefined);
  const [failure, setFailure] = createSignal<string | undefined>(undefined);
  let disposed = false;

  const refreshInfo = () => {
    client.serverInfo().then(
      (info) => {
        if (!disposed) setServerInfo(info);
      },
      () => {
        // The socket dropped mid-call: the next "open" asks again.
      },
    );
  };

  const stopState = client.state.subscribe((next) => {
    setState(next);
    if (next === "open") {
      setFailure(undefined);
      refreshInfo();
    }
  });
  if (client.state.get() === "open") refreshInfo();

  const stopReady = source?.onReady?.(() => setFailure(undefined));
  const stopFailed = source?.onFailed?.((reason) => {
    if (!disposed) setFailure(reason);
  });

  onCleanup(() => {
    disposed = true;
    stopState();
    stopReady?.();
    stopFailed?.();
  });
  return {
    client,
    state,
    serverInfo,
    failure,
    retry: () => {
      setFailure(undefined);
      client.reconnect();
    },
  };
}

/** No server to talk to: the shell still renders, with the connection shown as unavailable. */
function unavailableAde(): Ade {
  return {
    client: undefined,
    state: () => "unavailable",
    serverInfo: () => undefined,
    failure: () => undefined,
    retry: () => {},
  };
}

export interface AdeProviderProps {
  /** A client to share. When absent, the provider creates one from `source` (or from the environment) and closes it on cleanup. */
  readonly client?: AdeClient;
  /** Where the server is. Defaults to `resolveAdeSource()` (Tauri or `VITE_ADE_URL`). */
  readonly source?: AdeSource;
  readonly children?: SolidElement;
}

/** Makes the ade-server connection available to `useAde()` in the subtree. */
export function AdeProvider(props: AdeProviderProps): SolidElement {
  const given = props.client;
  const source = props.source ?? (given === undefined ? resolveAdeSource() : undefined);
  let ade: Ade;
  if (given !== undefined) {
    ade = createAde(given, source);
  } else if (source === undefined) {
    ade = unavailableAde();
  } else {
    const created = createAdeClient({ endpoint: source.endpoint });
    const stopFollowing = followRestarts(created, source);
    onCleanup(() => {
      stopFollowing();
      void created.close();
    });
    ade = createAde(created, source);
  }
  return createComponent(AdeContext, {
    value: ade,
    get children() {
      return props.children;
    },
  });
}

/** Reads the nearest `AdeProvider`. Throws when there is none. */
export function useAde(): Ade {
  try {
    return useContext(AdeContext);
  } catch (cause) {
    throw new Error("useAde() must be called inside an <AdeProvider>.", { cause });
  }
}
