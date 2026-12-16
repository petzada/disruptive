/**
 * Shared reactive store and context for bot tool approvals (spec M2-07, issue #176).
 *
 * - Loads approvals from `GET /api/v1/approvals` and keeps them in sync via `approval.changed` and
 *   `resync.required` events.
 * - Prevents duplicate submissions synchronously (double-click protection), blocks mutations when
 *   offline or expired, and reloads the real card state from the server on 409 conflict or 410 expired.
 * - Never stores or reconstructs secret values or tool arguments.
 */
import type { BotsCommandError, BotsErrorCode } from "@disruptive/desktop";
import type { Element as SolidElement } from "solid-js";
import { createComponent, createContext, createStore, type Store, useContext } from "solid-js";

import { decodeEventServerFrame } from "../../../../../packages/contracts/src/bots/events.ts";
import {
  type BotApprovalCard,
  type BotApprovalDecisionKind,
  type BotApprovalDecisionRequest,
  type BotApprovalState,
  type BotsApi,
  generateIdempotencyKey,
} from "./api.ts";
import { toBotsError } from "./errors.ts";

export type BotApprovalsStatus = "idle" | "loading" | "ready" | "error";

export interface BotApprovalsState {
  items: BotApprovalCard[];
  status: BotApprovalsStatus;
  error: BotsErrorCode | undefined;
  submitting: Record<string, BotApprovalDecisionKind | undefined>;
  cardErrors: Record<string, BotsErrorCode | undefined>;
  conflictReloaded: Record<string, boolean | undefined>;
  nowMs: number;
}

export type BotApprovalDecisionResult =
  | { readonly ok: true; readonly card: BotApprovalCard }
  | { readonly ok: false; readonly error: BotsCommandError; readonly reloaded?: BotApprovalCard | undefined };

export interface BotApprovalsController {
  readonly state: Store<BotApprovalsState>;
  readonly online: () => boolean;
  readonly load: () => Promise<void>;
  readonly refresh: (approvalId: string) => Promise<BotApprovalCard | undefined>;
  readonly decide: (
    approvalId: string,
    decision: BotApprovalDecisionKind,
    reason?: string,
  ) => Promise<BotApprovalDecisionResult>;
  readonly applyEvent: (raw: unknown) => void;
  readonly byId: (approvalId: string) => BotApprovalCard | undefined;
  readonly forBot: (botId: string) => BotApprovalCard[];
  readonly pendingCount: () => number;
  readonly tick: () => void;
  readonly clear: () => void;
  readonly dispose: () => void;
}

export interface BotApprovalsOptions {
  readonly api: Pick<BotsApi, "approvals" | "approval" | "decideApproval"> | undefined;
  readonly online: () => boolean;
  readonly now?: (() => number) | undefined;
  readonly initialItems?: readonly BotApprovalCard[] | undefined;
  readonly initialStatus?: BotApprovalsStatus | undefined;
}

const VALID_STATES: ReadonlySet<string> = new Set<BotApprovalState>([
  "pending",
  "approved",
  "denied",
  "expired",
  "cancelled",
]);

/** Effective state of a card at `nowMs`: a pending card past `expiresAt` is treated as expired. */
export function effectiveApprovalState(card: BotApprovalCard, nowMs: number): BotApprovalState {
  if (card.state === "pending") {
    const expiresMs = Date.parse(card.expiresAt);
    if (!Number.isNaN(expiresMs) && expiresMs <= nowMs) return "expired";
  }
  return card.state;
}

export function isApprovalPending(card: BotApprovalCard, nowMs: number): boolean {
  return effectiveApprovalState(card, nowMs) === "pending";
}

export function createBotApprovalsController(options: BotApprovalsOptions): BotApprovalsController {
  const now = options.now ?? (() => Date.now());
  const [state, setState] = createStore<BotApprovalsState>({
    items: options.initialItems === undefined ? [] : [...options.initialItems],
    status: options.initialStatus ?? (options.initialItems !== undefined ? "ready" : "idle"),
    error: undefined,
    submitting: {},
    cardErrors: {},
    conflictReloaded: {},
    nowMs: now(),
  });

  const inFlight = new Set<string>();
  let requestSeq = 0;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const clearTimer = () => {
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
  };

  const scheduleExpiry = () => {
    clearTimer();
    if (disposed) return;
    const currentNow = now();
    let earliest: number | undefined;
    for (const card of state.items) {
      if (card.state !== "pending") continue;
      const ms = Date.parse(card.expiresAt);
      if (Number.isNaN(ms)) continue;
      if (ms <= currentNow) continue;
      if (earliest === undefined || ms < earliest) earliest = ms;
    }
    if (earliest === undefined) return;
    const delay = Math.min(2_147_483_647, Math.max(10, earliest - currentNow + 5));
    expiryTimer = setTimeout(() => {
      expiryTimer = undefined;
      if (disposed) return;
      setState((draft) => {
        draft.nowMs = now();
      });
      scheduleExpiry();
    }, delay);
  };

  const upsert = (card: BotApprovalCard) => {
    setState((draft) => {
      draft.nowMs = now();
      const idx = draft.items.findIndex((item) => item.id === card.id);
      if (idx === -1) {
        draft.items.unshift(card);
      } else {
        const current = draft.items[idx];
        if (current === undefined || card.version >= current.version) {
          draft.items[idx] = card;
        }
      }
      if (card.state !== "pending") {
        draft.cardErrors[card.id] = undefined;
      }
    });
    scheduleExpiry();
  };

  const load = async (): Promise<void> => {
    if (options.api === undefined) {
      setState((draft) => {
        draft.status = "ready";
        draft.error = undefined;
        draft.nowMs = now();
      });
      return;
    }
    if (!options.online()) return;
    const mine = ++requestSeq;
    setState((draft) => {
      draft.status = "loading";
      draft.error = undefined;
    });
    try {
      const collected: BotApprovalCard[] = [];
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
        const page = await options.api.approvals({ limit: 100, ...(cursor === undefined ? {} : { after: cursor }) });
        if (mine !== requestSeq || disposed) return;
        collected.push(...page.items);
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      if (mine !== requestSeq || disposed) return;
      setState((draft) => {
        const existingById = new Map(draft.items.map((item) => [item.id, item]));
        const seen = new Set<string>();
        const merged: BotApprovalCard[] = [];
        for (const item of collected) {
          seen.add(item.id);
          const prev = existingById.get(item.id);
          merged.push(prev !== undefined && prev.version > item.version ? prev : item);
        }
        // Keep any newer card received by event while the list was in flight.
        for (const prev of draft.items) {
          if (!seen.has(prev.id) && inFlight.has(prev.id)) {
            merged.unshift(prev);
          }
        }
        draft.items = merged;
        draft.status = "ready";
        draft.error = undefined;
        draft.nowMs = now();
      });
      scheduleExpiry();
    } catch (cause) {
      if (mine !== requestSeq || disposed) return;
      const err = toBotsError(cause);
      setState((draft) => {
        draft.status = "error";
        draft.error = err.code;
      });
    }
  };

  const refresh = async (approvalId: string): Promise<BotApprovalCard | undefined> => {
    if (options.api === undefined || !options.online()) return undefined;
    try {
      const card = await options.api.approval(approvalId);
      if (disposed) return undefined;
      upsert(card);
      return card;
    } catch {
      return undefined;
    }
  };

  const decide = async (
    approvalId: string,
    decision: BotApprovalDecisionKind,
    reason?: string,
  ): Promise<BotApprovalDecisionResult> => {
    if (inFlight.has(approvalId)) {
      return { ok: false, error: { code: "conflict" } };
    }
    if (options.api === undefined || !options.online()) {
      return { ok: false, error: { code: "network" } };
    }
    const currentNow = now();
    const card = state.items.find((item) => item.id === approvalId);
    if (card === undefined) {
      return { ok: false, error: { code: "not_found" } };
    }
    if (!isApprovalPending(card, currentNow)) {
      setState((draft) => {
        draft.nowMs = currentNow;
      });
      return { ok: false, error: { code: "expired" } };
    }

    inFlight.add(approvalId);
    setState((draft) => {
      draft.submitting[approvalId] = decision;
      draft.cardErrors[approvalId] = undefined;
      draft.conflictReloaded[approvalId] = undefined;
    });

    const trimmed = reason?.trim();
    const body: BotApprovalDecisionRequest = {
      version: card.version,
      decision,
      ...(trimmed !== undefined && trimmed !== "" ? { reason: trimmed } : {}),
    };

    try {
      const updated = await options.api.decideApproval(approvalId, body, generateIdempotencyKey());
      if (!disposed) upsert(updated);
      return { ok: true, card: updated };
    } catch (cause) {
      const err = toBotsError(cause);
      if (!disposed && (err.code === "conflict" || err.code === "expired")) {
        const reloaded = await refresh(approvalId);
        if (!disposed) {
          setState((draft) => {
            if (err.code === "conflict" && reloaded !== undefined) {
              draft.conflictReloaded[approvalId] = true;
              draft.cardErrors[approvalId] = undefined;
            } else if (reloaded === undefined) {
              draft.cardErrors[approvalId] = err.code;
            }
          });
        }
        return { ok: false, error: err, reloaded };
      }
      if (!disposed) {
        setState((draft) => {
          draft.cardErrors[approvalId] = err.code;
        });
      }
      return { ok: false, error: err };
    } finally {
      inFlight.delete(approvalId);
      if (!disposed) {
        setState((draft) => {
          draft.submitting[approvalId] = undefined;
        });
      }
    }
  };

  const applyEvent = (raw: unknown) => {
    let frame: ReturnType<typeof decodeEventServerFrame>;
    try {
      frame = decodeEventServerFrame(raw);
    } catch {
      return;
    }
    if (frame.type === "resync.required") {
      void load();
      return;
    }
    if (frame.type === "approval.changed") {
      const { id, state: nextState } = frame.data;
      if (VALID_STATES.has(nextState)) {
        const idx = state.items.findIndex((item) => item.id === id);
        if (idx !== -1) {
          setState((draft) => {
            const target = draft.items[idx];
            if (target !== undefined) {
              draft.items[idx] = { ...target, state: nextState as BotApprovalState };
            }
          });
        }
      }
      void refresh(id);
    }
  };

  const byId = (approvalId: string): BotApprovalCard | undefined => state.items.find((item) => item.id === approvalId);

  const forBot = (botId: string): BotApprovalCard[] => state.items.filter((item) => item.botId === botId);

  const pendingCount = (): number => {
    const currentNow = state.nowMs;
    let count = 0;
    for (const card of state.items) {
      if (isApprovalPending(card, currentNow)) count += 1;
    }
    return count;
  };

  const tick = () => {
    setState((draft) => {
      draft.nowMs = now();
    });
    scheduleExpiry();
  };

  const clear = () => {
    clearTimer();
    inFlight.clear();
    requestSeq += 1;
    setState((draft) => {
      draft.items = [];
      draft.status = "idle";
      draft.error = undefined;
      draft.submitting = {};
      draft.cardErrors = {};
      draft.conflictReloaded = {};
      draft.nowMs = now();
    });
  };

  const dispose = () => {
    disposed = true;
    clearTimer();
  };

  scheduleExpiry();

  return {
    state,
    online: options.online,
    load,
    refresh,
    decide,
    applyEvent,
    byId,
    forBot,
    pendingCount,
    tick,
    clear,
    dispose,
  };
}

export const BotApprovalsContext = createContext<BotApprovalsController>();

export interface BotApprovalsProviderProps {
  readonly controller: BotApprovalsController;
  readonly children?: SolidElement;
}

export function BotApprovalsProvider(props: BotApprovalsProviderProps): SolidElement {
  return createComponent(BotApprovalsContext, {
    value: props.controller,
    get children() {
      return props.children;
    },
  });
}

export function useBotApprovals(): BotApprovalsController | undefined {
  try {
    return useContext(BotApprovalsContext);
  } catch {
    return undefined;
  }
}
