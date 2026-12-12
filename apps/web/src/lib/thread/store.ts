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
import type { Approval, Part, PermissionMode } from "@disruptive/contracts";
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
  /**
   * Answers an approval (`approval.decide`). Resolves `undefined` when the server took it, or the
   * failure to show inside the card (the card waits again). `NotFound`: the request is no longer
   * pending (answered elsewhere, or its turn ended); the thread is reloaded to show how it ended.
   */
  readonly decide: (approvalId: string, decision: Decision) => Promise<Failure | undefined>;
  /** Changes the permission mode of the thread (`thread.setPermissionMode`). Resolves true when it changed. */
  readonly setPermissionMode: (mode: PermissionMode) => Promise<boolean>;
}

export interface Decision {
  readonly decision: "approve" | "deny";
  /** "Sempre permitir isto neste projeto". */
  readonly remember?: boolean | undefined;
  /** Answers of a question: question text → answer. */
  readonly answers?: Readonly<Record<string, string>> | undefined;
}

/** The answer the card shows right away (the server confirms with `approval.resolved`). */
function decided(approval: Approval, decision: Decision, at: string): void {
  const draft = approval as { -readonly [K in keyof Approval]: Approval[K] };
  draft.status = decision.decision === "approve" ? "approved" : "denied";
  draft.decidedAt = at;
  if (decision.answers !== undefined) draft.answers = { ...decision.answers };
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

  const decide = async (approvalId: string, decision: Decision): Promise<Failure | undefined> => {
    if (client === undefined) return { key: "errors.unknown", vars: {} };
    try {
      await client.run((api) =>
        api["approval.decide"]({
          approvalId,
          decision: decision.decision,
          ...(decision.remember === true ? { remember: true } : {}),
          ...(decision.answers !== undefined ? { answers: { ...decision.answers } } : {}),
        }),
      );
      const at = new Date().toISOString();
      setState((draft) => {
        const approval = draft.approvals[approvalId];
        if (approval !== undefined && approval.status === "pending") decided(approval, decision, at);
      });
      return undefined;
    } catch (error) {
      if (isNotFound(error)) {
        void load().catch(() => {});
        return { key: "thread.approval.gone", vars: {} };
      }
      return failureOf(error);
    }
  };

  const setPermissionMode = async (mode: PermissionMode): Promise<boolean> => {
    const thread = await call((rpc) => rpc.run((api) => api["thread.setPermissionMode"]({ id: threadId, mode })));
    if (thread === undefined) return false;
    setState((draft) => {
      draft.thread = thread;
    });
    return true;
  };

  return {
    state,
    failure,
    decide,
    setPermissionMode,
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
