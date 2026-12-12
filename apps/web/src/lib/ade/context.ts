/**
 * Solid binding of the ade-server client: `<AdeProvider>` and `useAde()`, with the connection state
 * and `server.info` as signals. The client itself (`@disruptive/contracts/client`) has no UI.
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

export interface Ade {
  readonly client: AdeClient;
  /** `connecting`, `open`, `reconnecting` or `closed`. */
  readonly state: Accessor<ConnectionState>;
  /** Last `server.info`, read again on every (re)connection. Undefined until the first answer. */
  readonly serverInfo: Accessor<ServerInfo | undefined>;
}

export const AdeContext = createContext<Ade>();

/** Follows `client` with signals for as long as the current owner lives. */
export function createAde(client: AdeClient): Ade {
  const [state, setState] = createSignal<ConnectionState>(client.state.get());
  const [serverInfo, setServerInfo] = createSignal<ServerInfo | undefined>(undefined);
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

  const stop = client.state.subscribe((next) => {
    setState(next);
    if (next === "open") refreshInfo();
  });
  if (client.state.get() === "open") refreshInfo();

  onCleanup(() => {
    disposed = true;
    stop();
  });
  return { client, state, serverInfo };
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
  let client: AdeClient;
  if (given === undefined) {
    const source = props.source ?? resolveAdeSource();
    if (source === undefined) {
      throw new Error("No ade-server to connect to: run inside the desktop shell or set VITE_ADE_URL.");
    }
    const created = createAdeClient({ endpoint: source.endpoint });
    const stopFollowing = followRestarts(created, source);
    onCleanup(() => {
      stopFollowing();
      void created.close();
    });
    client = created;
  } else {
    client = given;
  }
  return createComponent(AdeContext, {
    value: createAde(client),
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
