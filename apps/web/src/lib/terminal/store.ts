/**
 * Terminal tabs in Solid: a store fed by `terminal.list` and `terminal.subscribe` (through
 * `followTerminals`), plus the actions of the panel. Output never enters the store: it goes from
 * the stream to the mounted surface through the output router. Shared with `<TerminalsProvider>` /
 * `useTerminals()`; the tabs are global, so the provider sits in the shell, above the routes.
 */
import type { Terminal } from "@disruptive/contracts";
import type { AdeClient } from "@disruptive/contracts/client";
import {
  type Accessor,
  createComponent,
  createContext,
  createSignal,
  createStore,
  onCleanup,
  type Element as SolidElement,
  type Store,
  useContext,
} from "solid-js";

import { useAde } from "../ade/context.ts";
import { browserStore, type KeyValueStore } from "../prefs/storage.ts";
import { type Failure, failureOf } from "../projects/store.ts";
import { createOutputRouter, followTerminals, type OutputSink } from "./session.ts";
import {
  addTerminal,
  applyTerminalList,
  emptyTerminalsState,
  loadCustomTitles,
  markExited,
  removeTerminal,
  renameTerminal,
  replaceTerminal,
  saveCustomTitles,
  selectTerminal,
  type TerminalsState,
  type TerminalTarget,
  terminalCreatePayload,
} from "./state.ts";

export interface Terminals {
  readonly state: Store<TerminalsState>;
  /** False without a server (web dev without `VITE_ADE_URL`): the panel says so instead of a "+". */
  readonly available: boolean;
  /** A creation is on its way (the "+" waits). */
  readonly creating: Accessor<boolean>;
  /** Last action that failed, until dismissed or another action succeeds. */
  readonly failure: Accessor<Failure | undefined>;
  readonly dismissFailure: () => void;
  /**
   * New terminal at `target`: a thread (its worktree, resolved by the server), a folder, or the
   * server's default (the user folder) when absent. Resolves to its id.
   */
  readonly create: (target?: TerminalTarget) => Promise<string | undefined>;
  /** Kills the terminal (and its process tree) and removes the tab. */
  readonly close: (id: string) => Promise<void>;
  /** A new terminal in the same folder takes the place of an exited one. */
  readonly reopen: (id: string) => Promise<void>;
  readonly select: (id: string) => void;
  readonly rename: (id: string, title: string) => void;
  readonly write: (id: string, data: string) => void;
  readonly resize: (id: string, cols: number, rows: number) => void;
  /** Connects a mounted surface to the output of `id`. Returns the detach. */
  readonly attach: (id: string, sink: OutputSink) => () => void;
}

type RpcClient = Pick<AdeClient, "run" | "client" | "state">;

/** Size used for a new terminal before its surface measured itself (the contract's default). */
const DEFAULT_SIZE = { cols: 120, rows: 30 };

/** Creates the store. Call inside an owner: the stream subscription stops on cleanup. */
export function createTerminals(
  client: RpcClient | undefined,
  prefs: KeyValueStore | undefined = browserStore(),
): Terminals {
  const [state, setState] = createStore<TerminalsState>({
    ...emptyTerminalsState(),
    status: client === undefined ? "ready" : "idle",
  });
  const [creating, setCreating] = createSignal(false);
  const [failure, setFailure] = createSignal<Failure | undefined>(undefined);
  const router = createOutputRouter();
  // Last size a surface reported: a new terminal starts with it, so the first prompt fits.
  let lastSize = DEFAULT_SIZE;

  const persistTitles = (draft: TerminalsState) => saveCustomTitles(prefs, draft.tabs);

  if (client !== undefined) {
    const follower = followTerminals(client, {
      onEvent: (event) => {
        if (event.type === "terminal.output") router.deliver(event.id, event.data);
        else if (event.type === "terminal.snapshot") router.snapshot(event.id, event.data);
        else setState((draft) => markExited(draft, event.id, event.exitCode));
      },
      onList: (terminals) =>
        setState((draft) => {
          const live = new Set(terminals.map((terminal) => terminal.id));
          for (const tab of draft.tabs) if (!live.has(tab.id)) router.forget(tab.id);
          applyTerminalList(draft, terminals, loadCustomTitles(prefs));
          persistTitles(draft);
        }),
    });
    onCleanup(() => follower.stop());
  }

  const createTerminal = async (target: TerminalTarget): Promise<Terminal | undefined> => {
    if (client === undefined) return undefined;
    setCreating(true);
    try {
      const terminal = await client.run((rpc) => rpc["terminal.create"](terminalCreatePayload(target, lastSize)));
      setFailure(undefined);
      return terminal;
    } catch (error) {
      setFailure(failureOf(error));
      return undefined;
    } finally {
      setCreating(false);
    }
  };

  const closeOnServer = async (id: string): Promise<boolean> => {
    if (client === undefined) return true;
    try {
      await client.run((rpc) => rpc["terminal.close"]({ id }));
      return true;
    } catch (error) {
      const failed = failureOf(error);
      // Already gone on the server (closed elsewhere, server restarted): the tab goes too.
      if (failed.key === "errors.NotFound") return true;
      setFailure(failed);
      return false;
    }
  };

  return {
    state,
    available: client !== undefined,
    creating,
    failure,
    dismissFailure: () => setFailure(undefined),
    create: async (target) => {
      const terminal = await createTerminal(target ?? {});
      if (terminal === undefined) return undefined;
      setState((draft) => addTerminal(draft, terminal));
      return terminal.id;
    },
    close: async (id) => {
      if (!(await closeOnServer(id))) return;
      router.forget(id);
      setState((draft) => {
        removeTerminal(draft, id);
        persistTitles(draft);
      });
    },
    reopen: async (id) => {
      const tab = state.tabs.find((candidate) => candidate.id === id);
      if (tab === undefined) return;
      // Same folder as the exited one (its thread may be gone by now).
      const terminal = await createTerminal({ cwd: tab.cwd });
      if (terminal === undefined) return;
      void closeOnServer(id);
      router.forget(id);
      setState((draft) => {
        replaceTerminal(draft, id, terminal);
        persistTitles(draft);
      });
    },
    select: (id) => setState((draft) => selectTerminal(draft, id)),
    rename: (id, title) =>
      setState((draft) => {
        renameTerminal(draft, id, title);
        persistTitles(draft);
      }),
    write: (id, data) => {
      if (client === undefined || data.length === 0) return;
      // A write to a terminal that just ended is harmless to drop.
      client.run((rpc) => rpc["terminal.write"]({ id, data })).catch(() => {});
    },
    resize: (id, cols, rows) => {
      lastSize = { cols, rows };
      if (client === undefined) return;
      client.run((rpc) => rpc["terminal.resize"]({ id, cols, rows })).catch(() => {});
    },
    attach: (id, sink) => router.attach(id, sink),
  };
}

export const TerminalsContext = createContext<Terminals>();

export interface TerminalsProviderProps {
  /** A store to share (tests). By default one is created over `useAde().client`. */
  readonly terminals?: Terminals;
  readonly children?: SolidElement;
}

export function TerminalsProvider(props: TerminalsProviderProps): SolidElement {
  const terminals = props.terminals ?? createTerminals(useAde().client);
  return createComponent(TerminalsContext, {
    value: terminals,
    get children() {
      return props.children;
    },
  });
}

export function useTerminals(): Terminals {
  try {
    return useContext(TerminalsContext);
  } catch (cause) {
    throw new Error("useTerminals() must be called inside a <TerminalsProvider>.", { cause });
  }
}
