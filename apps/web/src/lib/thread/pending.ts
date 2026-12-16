/**
 * Approvals and questions of the local ADE that wait for you across every thread (spec M3-07 [3.7.2]): the
 * desktop Decisões screen lists them next to the VPS items and the sidebar adds them to its counter
 * (`pendingBots + pendingAde`). They live on the local ade-server, so they keep working with the VPS offline.
 *
 * Source: `thread.get` of the threads in `waiting`, kept current by `approval.requested`, `approval.resolved`,
 * `turn.finished` and `turn.error`. Answers go through `approval.decide`, like the card of the timeline.
 */
import type { AdeEvent, Approval, Thread, ThreadDetail } from "@disruptive/contracts";
import type { AdeClient } from "@disruptive/contracts/client";
import { createContext, createStore, type Store, useContext } from "solid-js";

import type { Failure } from "../projects/store.ts";
import type { Decision } from "./store.ts";

export interface AdePendingItem {
  readonly approval: Approval;
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  /** When the request was seen (event time, or the thread's last activity after a snapshot). */
  readonly at: string;
}

export interface AdePendingState {
  items: AdePendingItem[];
}

/** What the controller needs from the ade-server; `adePort` builds it over the RPC client. */
export interface AdePendingPort {
  readonly get: (threadId: string) => Promise<ThreadDetail>;
  readonly decide: (approvalId: string, decision: Decision) => Promise<void>;
}

export interface AdePending {
  readonly state: Store<AdePendingState>;
  readonly online: () => boolean;
  /** Pending requests only (an answered one stays listed, resolved, until its turn ends). */
  readonly pendingCount: () => number;
  readonly sync: () => Promise<void>;
  readonly applyEvent: (event: AdeEvent) => void;
  readonly decide: (approvalId: string, decision: Decision) => Promise<Failure | undefined>;
}

export interface AdePendingOptions {
  readonly port: AdePendingPort | undefined;
  readonly online: () => boolean;
  readonly threads: () => readonly Thread[];
  readonly initialItems?: readonly AdePendingItem[] | undefined;
  /** Message of an RPC failure (the projects store's `failureOf`); kept out so the PWA bundle stays ADE-free. */
  readonly failure?: ((error: unknown) => Failure) | undefined;
}

type RpcClient = Pick<AdeClient, "run">;

export function adePort(client: RpcClient): AdePendingPort {
  return {
    get: (threadId) => client.run((api) => api["thread.get"]({ id: threadId })),
    decide: async (approvalId, decision) => {
      await client.run((api) =>
        api["approval.decide"]({
          approvalId,
          decision: decision.decision,
          ...(decision.remember === true ? { remember: true } : {}),
          ...(decision.answers !== undefined ? { answers: { ...decision.answers } } : {}),
        }),
      );
    },
  };
}

/**
 * The requests of a snapshot that still wait: `pending` and from the running turn (the last turn of a busy
 * thread). Requests of a finished turn are expired, as in the timeline.
 */
export function pendingOfDetail(detail: ThreadDetail): Approval[] {
  const status = detail.thread.status;
  if (status !== "waiting" && status !== "running") return [];
  const turnId = detail.messages.at(-1)?.turnId;
  return detail.approvals.filter(
    (approval) =>
      approval.status === "pending" &&
      (turnId === undefined || approval.turnId === undefined || approval.turnId === turnId),
  );
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const isNotFound = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { _tag?: unknown })._tag === "NotFound";

export function createAdePending(options: AdePendingOptions): AdePending {
  const [state, setState] = createStore<AdePendingState>({ items: [...(options.initialItems ?? [])] });
  const threadOf = (threadId: string) => options.threads().find((thread) => thread.id === threadId);
  let generation = 0;

  const replaceThread = (threadId: string, items: readonly AdePendingItem[]) =>
    setState((draft) => {
      draft.items = [...draft.items.filter((item) => item.threadId !== threadId), ...items];
    });

  const loadThread = async (thread: Thread, mine: number) => {
    const port = options.port;
    if (port === undefined) return;
    try {
      const detail = await port.get(thread.id);
      if (mine !== generation) return;
      const at = detail.thread.updatedAt;
      replaceThread(
        thread.id,
        pendingOfDetail(detail).map((approval) => ({
          approval,
          threadId: thread.id,
          projectId: detail.thread.projectId,
          title: detail.thread.title,
          at,
        })),
      );
    } catch {
      // A thread that cannot be read now shows up on the next sync.
    }
  };

  const sync = async (): Promise<void> => {
    const mine = ++generation;
    const waiting = options.threads().filter((thread) => thread.status === "waiting");
    const ids = new Set(waiting.map((thread) => thread.id));
    // Threads that stopped waiting take their answered or expired requests with them.
    setState((draft) => {
      draft.items = draft.items.filter((item) => ids.has(item.threadId));
    });
    await Promise.all(waiting.map((thread) => loadThread(thread, mine)));
  };

  const applyEvent = (event: AdeEvent) => {
    const payload = event.payload;
    if (!isRecord(payload) || typeof payload.threadId !== "string") return;
    const threadId = payload.threadId;
    switch (event.type) {
      case "approval.requested": {
        const approval = payload.approval;
        if (!isRecord(approval) || typeof approval.id !== "string" || approval.status !== "pending") return;
        const thread = threadOf(threadId);
        const item: AdePendingItem = {
          approval: approval as unknown as Approval,
          threadId,
          projectId: thread?.projectId ?? "",
          title: thread?.title ?? "",
          at: event.at,
        };
        setState((draft) => {
          draft.items = [...draft.items.filter((candidate) => candidate.approval.id !== item.approval.id), item];
        });
        return;
      }
      case "approval.resolved": {
        const { approvalId, status } = payload;
        if (typeof approvalId !== "string" || (status !== "approved" && status !== "denied")) return;
        setState((draft) => {
          const item = draft.items.find((candidate) => candidate.approval.id === approvalId);
          if (item === undefined) return;
          const approval = item.approval as { -readonly [K in keyof Approval]: Approval[K] };
          approval.status = status;
          approval.decidedAt = event.at;
        });
        return;
      }
      case "turn.finished":
      case "turn.error": {
        const turnId = payload.turnId;
        setState((draft) => {
          draft.items = draft.items.filter(
            (item) =>
              item.threadId !== threadId || (item.approval.turnId !== undefined && item.approval.turnId !== turnId),
          );
        });
        return;
      }
      default:
        return;
    }
  };

  const decide = async (approvalId: string, decision: Decision): Promise<Failure | undefined> => {
    const port = options.port;
    if (port === undefined || !options.online()) return { key: "errors.unknown", vars: {} };
    try {
      await port.decide(approvalId, decision);
      const at = new Date().toISOString();
      setState((draft) => {
        const item = draft.items.find((candidate) => candidate.approval.id === approvalId);
        if (item === undefined || item.approval.status !== "pending") return;
        const approval = item.approval as { -readonly [K in keyof Approval]: Approval[K] };
        approval.status = decision.decision === "approve" ? "approved" : "denied";
        approval.decidedAt = at;
        if (decision.answers !== undefined) approval.answers = { ...decision.answers };
      });
      return undefined;
    } catch (error) {
      if (isNotFound(error)) {
        setState((draft) => {
          draft.items = draft.items.filter((item) => item.approval.id !== approvalId);
        });
        void sync();
        return { key: "thread.approval.gone", vars: {} };
      }
      return options.failure?.(error) ?? { key: "errors.unknown", vars: {} };
    }
  };

  return {
    state,
    online: options.online,
    pendingCount: () => state.items.filter((item) => item.approval.status === "pending").length,
    sync,
    applyEvent,
    decide,
  };
}

export const AdePendingContext = createContext<AdePending>();

/** The ADE requests store, or `undefined` outside the desktop shell (PWA, tests of other screens). */
export function useAdePending(): AdePending | undefined {
  try {
    return useContext(AdePendingContext);
  } catch {
    return undefined;
  }
}
