/**
 * One open thread in Solid: a store loaded with `thread.get` and kept current by `events.subscribe`
 * (its own subscription, filtered to this thread), plus the actions of the timeline and the minimal
 * composer: send, stop, try again.
 *
 * Reconnection: the subscription loads `thread.get` again on every connection
 * (`resyncOnReconnect`), so deltas lost while offline come back with the snapshot. Deltas that
 * arrived while the snapshot was loading are dropped (they may already be in it); the final
 * `message.partUpdated` of each part brings the whole text anyway.
 */
import type { Part } from "@disruptive/contracts";
import type { AdeClient } from "@disruptive/contracts/client";
import { type Accessor, createSignal, createStore, onCleanup, type Store } from "solid-js";

import { followEvents } from "../ade/events.ts";
import { type Failure, failureOf } from "../projects/store.ts";
import {
  applySnapshot,
  applyThreadEvent,
  emptyThreadState,
  lastUserMessage,
  resendableParts,
  type ThreadState,
} from "./state.ts";

type RpcClient = Pick<AdeClient, "run" | "client" | "state">;

export interface ThreadController {
  readonly state: Store<ThreadState>;
  /** Last action that failed (send, stop...), until dismissed or another action succeeds. */
  readonly failure: Accessor<Failure | undefined>;
  readonly dismissFailure: () => void;
  /** Loads `thread.get` again ("Tentar de novo" of "Não consegui carregar esta conversa"). */
  readonly reload: () => Promise<void>;
  /** Sends a message (`delivery: "auto"`: it queues while a turn runs). Resolves true when accepted. */
  readonly send: (parts: ReadonlyArray<Part>) => Promise<boolean>;
  /** Stops the running turn (`turn.interrupt`). */
  readonly interrupt: () => Promise<void>;
  /** Sends the last message of the user again (error card). */
  readonly retry: () => Promise<boolean>;
}

const isNotFound = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { _tag?: unknown })._tag === "NotFound";

/**
 * Creates the controller of `threadId`. Without a client (web dev without `VITE_ADE_URL`) it stays
 * in `error`. Call inside an owner: the subscription stops on cleanup.
 */
export function createThreadController(client: RpcClient | undefined, threadId: string): ThreadController {
  const [state, setState] = createStore<ThreadState>(emptyThreadState(threadId));
  const [failure, setFailure] = createSignal<Failure | undefined>(undefined);

  const load = async (): Promise<void> => {
    if (client === undefined) {
      setState((draft) => {
        draft.status = "error";
      });
      return;
    }
    try {
      const detail = await client.run((rpc) => rpc["thread.get"]({ id: threadId }));
      setState((draft) => applySnapshot(draft, detail));
    } catch (error) {
      setState((draft) => {
        // A thread already on screen stays; only the first load shows the error.
        if (draft.status !== "ready") draft.status = isNotFound(error) ? "notFound" : "error";
      });
      if (!isNotFound(error)) throw error;
    }
  };

  if (client !== undefined) {
    const follower = followEvents(client, {
      resyncOnReconnect: true,
      resync: load,
      onEvent: (event, delivery) => {
        if (delivery.held && event.type === "message.delta") return;
        setState((draft) => {
          applyThreadEvent(draft, event);
        });
      },
    });
    onCleanup(() => follower.stop());
  } else {
    void load();
  }

  const call = async <A>(run: (client: RpcClient) => Promise<A>): Promise<A | undefined> => {
    if (client === undefined) {
      setFailure({ key: "errors.unknown", vars: {} });
      return undefined;
    }
    try {
      const value = await run(client);
      setFailure(undefined);
      return value;
    } catch (error) {
      setFailure(failureOf(error));
      return undefined;
    }
  };

  const send = async (parts: ReadonlyArray<Part>): Promise<boolean> => {
    const result = await call((rpc) =>
      rpc.run((api) => api["message.send"]({ threadId, parts: [...parts], delivery: "auto" })),
    );
    return result !== undefined;
  };

  return {
    state,
    failure,
    dismissFailure: () => setFailure(undefined),
    reload: async () => {
      setState((draft) => {
        if (draft.status !== "ready") draft.status = "loading";
      });
      try {
        await load();
      } catch {
        // `load` already left the state in `error`.
      }
    },
    send,
    interrupt: async () => {
      await call((rpc) => rpc.run((api) => api["turn.interrupt"]({ threadId })));
    },
    retry: async () => {
      const last = lastUserMessage(state);
      if (last === undefined) return false;
      return send(resendableParts(last));
    },
  };
}
