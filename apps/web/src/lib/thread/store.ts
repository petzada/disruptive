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
import type { Approval, MessageDelivery, Part, PermissionMode, WorkspaceEntry } from "@disruptive/contracts";
import type { AdeClient } from "@disruptive/contracts/client";
import { type Accessor, createSignal, createStore, onCleanup, type Store } from "solid-js";

import { followEvents } from "../ade/events.ts";
import { type Failure, failureOf } from "../projects/store.ts";
import {
  applyQueuePause,
  applySnapshot,
  applyThreadEvent,
  emptyThreadState,
  lastUserMessage,
  resendableParts,
  setThread as setThreadOf,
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
  /**
   * Sends a message. `auto` (default): it queues while a turn runs. `now` ("Enviar agora"): it is
   * steered into the running turn. Resolves true when accepted.
   */
  readonly send: (parts: ReadonlyArray<Part>, delivery?: MessageDelivery) => Promise<boolean>;
  /** Actions on the queue (`queue.*`). Each resolves true when the server took it. */
  readonly queue: {
    readonly edit: (queuedId: string, parts: ReadonlyArray<Part>) => Promise<boolean>;
    readonly remove: (queuedId: string) => Promise<boolean>;
    readonly sendNow: (queuedId: string) => Promise<boolean>;
    readonly pause: () => Promise<boolean>;
    readonly resume: () => Promise<boolean>;
  };
  /** Changes model and effort (`thread.setModel`; no `effort` clears it). */
  readonly setModel: (model: string, effort: string | undefined) => Promise<boolean>;
  /** `workspace.searchFiles` in the thread's worktree. Rejects when the server fails. */
  readonly searchFiles: (query: string) => Promise<ReadonlyArray<WorkspaceEntry>>;
  /**
   * Compacts the conversation (`thread.compact`, `/compact`): the server summarizes it now, or when the
   * running turn ends. Resolves true when the server took it.
   */
  readonly compact: () => Promise<boolean>;
  /** Hides the notice of a failed compaction. */
  readonly dismissCompactError: () => void;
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
  /** The setup action that runs now ("Tentar de novo" or "Continuar mesmo assim" of the setup block). */
  readonly setupAction: Accessor<SetupAction | undefined>;
  /** "Tentar de novo" of a failed setup (`thread.rerunSetup`). Resolves true when the server took it. */
  readonly rerunSetup: () => Promise<boolean>;
  /** "Continuar mesmo assim" (`thread.skipSetup`): the held message goes to the agent. */
  readonly skipSetup: () => Promise<boolean>;
}

export type SetupAction = "rerunSetup" | "skipSetup";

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
      // `thread.get` brings the items, not whether the queue waits.
      if (detail.queue.length > 0) {
        const queue = await client.run((rpc) => rpc["queue.list"]({ threadId })).catch(() => undefined);
        if (queue !== undefined) setState((draft) => applyQueuePause(draft, queue));
      } else {
        setState((draft) => {
          draft.queuePaused = undefined;
        });
      }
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

  const send = async (parts: ReadonlyArray<Part>, delivery: MessageDelivery = "auto"): Promise<boolean> => {
    const result = await call((rpc) =>
      rpc.run((api) => api["message.send"]({ threadId, parts: [...parts], delivery })),
    );
    return result !== undefined;
  };

  const ok = async (run: (client: RpcClient) => Promise<unknown>): Promise<boolean> =>
    (await call(async (rpc) => {
      await run(rpc);
      return true;
    })) === true;

  const queue: ThreadController["queue"] = {
    edit: (queuedId, parts) =>
      ok((rpc) => rpc.run((api) => api["queue.edit"]({ threadId, queuedId, parts: [...parts] }))),
    remove: (queuedId) => ok((rpc) => rpc.run((api) => api["queue.remove"]({ threadId, queuedId }))),
    sendNow: (queuedId) => ok((rpc) => rpc.run((api) => api["queue.sendNow"]({ threadId, queuedId }))),
    pause: () => ok((rpc) => rpc.run((api) => api["queue.pause"]({ threadId }))),
    resume: () => ok((rpc) => rpc.run((api) => api["queue.resume"]({ threadId }))),
  };

  const setModel = async (model: string, effort: string | undefined): Promise<boolean> => {
    const thread = await call((rpc) =>
      rpc.run((api) => api["thread.setModel"]({ id: threadId, model, ...(effort === undefined ? {} : { effort }) })),
    );
    if (thread === undefined) return false;
    setState((draft) => {
      draft.thread = thread;
    });
    return true;
  };

  const searchFiles = async (query: string): Promise<ReadonlyArray<WorkspaceEntry>> => {
    if (client === undefined) return [];
    return client.run((api) => api["workspace.searchFiles"]({ threadId, query }));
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

  const [setupAction, setSetupAction] = createSignal<SetupAction | undefined>(undefined);
  const setupCall = async (action: SetupAction): Promise<boolean> => {
    if (setupAction() !== undefined) return false;
    setSetupAction(action);
    try {
      const thread = await call((rpc) =>
        rpc.run((api) =>
          action === "rerunSetup"
            ? api["thread.rerunSetup"]({ id: threadId })
            : api["thread.skipSetup"]({ id: threadId }),
        ),
      );
      if (thread === undefined) return false;
      setState((draft) => {
        setThreadOf(draft, thread);
      });
      return true;
    } finally {
      setSetupAction(undefined);
    }
  };

  return {
    state,
    failure,
    setupAction,
    rerunSetup: () => setupCall("rerunSetup"),
    skipSetup: () => setupCall("skipSetup"),
    decide,
    setPermissionMode,
    queue,
    setModel,
    searchFiles,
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
    compact: () => ok((rpc) => rpc.run((api) => api["thread.compact"]({ threadId }))),
    dismissCompactError: () =>
      setState((draft) => {
        draft.compactError = undefined;
      }),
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
