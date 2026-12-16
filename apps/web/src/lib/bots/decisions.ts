/**
 * Decisões (spec M3-07 [3.7.2], `docs/contracts/bots-rpc.md` § Decisões e busca global): the HTTP client of the
 * unified feed (`GET /decisions`) and of each decision route, plus the shared store used by the Decisões screen,
 * the bot DM and the sidebar counter.
 *
 * - One list of `DecisionItem` per workspace, kept current by `decision.changed` (and the older
 *   `approval.changed`, `key-request.changed`, `proposal.changed`) without reloading everything.
 * - A decision in flight blocks a second one synchronously (double click), a 409 reloads the item and leaves a
 *   notice, and nothing here ever holds a secret value or raw tool arguments.
 */
import { decodeBotApprovalCard, type RoutineProposal } from "@disruptive/contracts";
import type { BotsErrorCode } from "@disruptive/desktop";
import {
  createComponent,
  createContext,
  createStore,
  type Element as SolidElement,
  type Store,
  useContext,
} from "solid-js";

import { decodeInstructionProposal } from "../../../../../packages/contracts/src/bots/bots.ts";
import {
  type DecisionItem,
  type DecisionKind,
  type DecisionList,
  decodeDecisionList,
} from "../../../../../packages/contracts/src/bots/decisions.ts";
import { decodeEventServerFrame } from "../../../../../packages/contracts/src/bots/events.ts";
import { toBotsError } from "./errors.ts";
import type { BotsApiRequest } from "./native.ts";

export type { DecisionItem, DecisionKind, DecisionList };

type Call = <T>(request: BotsApiRequest, decode: (raw: unknown) => T) => Promise<T>;

/** The type filter of the screen: Tudo, Aprovações, Propostas, Chaves, Rascunhos. */
export const decisionFilters = ["all", "approvals", "proposals", "keys", "drafts"] as const;
export type DecisionFilter = (typeof decisionFilters)[number];

const FILTER_KINDS: Readonly<Record<Exclude<DecisionFilter, "all">, readonly DecisionKind[]>> = {
  approvals: ["approval"],
  proposals: ["instruction_proposal", "routine_proposal", "memory_proposal"],
  keys: ["key_request"],
  drafts: ["draft"],
};

/** Whether an item of `kind` shows under `filter`. ADE approvals and questions count as `approval`. */
export function matchesFilter(filter: DecisionFilter, kind: DecisionKind): boolean {
  return filter === "all" || FILTER_KINDS[filter].includes(kind);
}

export type DecisionAction = "approve" | "deny" | "accept" | "reject" | "discard";

export interface DecisionListQuery {
  readonly state: "pending" | "resolved";
  readonly kind?: DecisionKind | undefined;
  readonly botId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly after?: string | undefined;
  readonly limit?: number | undefined;
}

/** What a decision route answers, reduced to what the list needs. */
export interface DecisionOutcome {
  readonly id: string;
  readonly state: string;
  readonly version: number;
}

function decodeOutcome(raw: unknown): DecisionOutcome {
  if (typeof raw === "object" && raw !== null) {
    const { id, state, version } = raw as Record<string, unknown>;
    if (typeof id === "string" && typeof state === "string" && Number.isInteger(version) && Number(version) >= 1) {
      return { id, state, version: Number(version) };
    }
  }
  throw { code: "protocol" };
}

/** Client of `/decisions` and of the decision route of each kind. Every decision carries an `Idempotency-Key`. */
export function decisionApi(call: Call) {
  const route = (base: string, id: string) => `/${base}/${encodeURIComponent(id)}/decision`;
  return {
    list: (query: DecisionListQuery): Promise<DecisionList> => {
      const params = [`state=${query.state}`];
      if (query.kind !== undefined) params.push(`kind=${encodeURIComponent(query.kind)}`);
      if (query.botId !== undefined) params.push(`botId=${encodeURIComponent(query.botId)}`);
      if (query.projectId !== undefined) params.push(`projectId=${encodeURIComponent(query.projectId)}`);
      if (query.after !== undefined) params.push(`after=${encodeURIComponent(query.after)}`);
      params.push(`limit=${query.limit ?? 50}`);
      return call({ method: "GET", path: `/decisions?${params.join("&")}` }, decodeDecisionList);
    },
    /**
     * Sends `action` for `item`. `edit` is the reason of an approval, the `editedContent` of a memory proposal or
     * the `editedBody` of a draft; it is ignored everywhere else (tool arguments are never editable).
     */
    decide: (item: DecisionItem, action: DecisionAction, idempotencyKey: string, edit?: string) => {
      const send = <T>(path: string, body: unknown, decode: (raw: unknown) => T) =>
        call({ method: "POST", path, body, idempotencyKey }, decode);
      const text = edit?.trim() === "" ? undefined : edit;
      switch (item.kind) {
        case "approval":
          if (action !== "approve" && action !== "deny") break;
          return send(
            route("approvals", item.id),
            { version: item.version, decision: action, ...(text === undefined ? {} : { reason: text.trim() }) },
            (raw) => decodeOutcome(decodeBotApprovalCard(raw)),
          );
        case "instruction_proposal":
          if (action !== "accept" && action !== "reject") break;
          return send(route("proposals", item.id), { version: item.version, decision: action }, (raw) =>
            decodeOutcome(decodeInstructionProposal(raw)),
          );
        case "memory_proposal":
          if (action !== "accept" && action !== "reject") break;
          return send(
            route("memory-proposals", item.id),
            {
              version: item.version,
              decision: action,
              ...(action === "accept" && text !== undefined && text !== item.proposedContent
                ? { editedContent: text }
                : {}),
            },
            decodeOutcome,
          );
        case "draft":
          if (action !== "approve" && action !== "discard") break;
          return send(
            route("drafts", item.id),
            {
              version: item.version,
              decision: action,
              ...(action === "approve" && text !== undefined && text !== item.body ? { editedBody: text } : {}),
            },
            decodeOutcome,
          );
        default:
          break;
      }
      return Promise.reject({ code: "invalid_input" });
    },
  };
}
export type DecisionApi = ReturnType<typeof decisionApi>;

/** Effective pending state: approvals and key requests past `expiresAt` no longer wait for anyone. */
export function isDecisionPending(item: DecisionItem, nowMs: number): boolean {
  if (item.state !== "pending") return false;
  if (item.kind === "approval" || item.kind === "key_request") {
    const expires = Date.parse(item.expiresAt);
    if (!Number.isNaN(expires) && expires <= nowMs) return false;
  }
  return true;
}

/** Whether `iso` (a decision time) falls on the local day of `nowMs`. */
export function isSameLocalDay(iso: string | undefined, nowMs: number): boolean {
  if (iso === undefined) return false;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return false;
  const now = new Date(nowMs);
  return at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
}

/** One line of the before/after diff of an instruction proposal. */
export interface DiffLine {
  readonly kind: "same" | "add" | "del";
  readonly text: string;
}

const DIFF_MAX_LINES = 600;

/** Line diff (longest common subsequence). Beyond 600 lines on a side it shows everything removed and added. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES) {
    return [
      ...a.map((text): DiffLine => ({ kind: "del", text })),
      ...b.map((text): DiffLine => ({ kind: "add", text })),
    ];
  }
  const rows = a.length + 1;
  const cols = b.length + 1;
  const table = new Uint32Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * cols + j] =
        a[i] === b[j]
          ? (table[(i + 1) * cols + j + 1] ?? 0) + 1
          : Math.max(table[(i + 1) * cols + j] ?? 0, table[i * cols + j + 1] ?? 0);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i] ?? "" });
      i++;
      j++;
    } else if ((table[(i + 1) * cols + j] ?? 0) >= (table[i * cols + j + 1] ?? 0)) {
      out.push({ kind: "del", text: a[i] ?? "" });
      i++;
    } else {
      out.push({ kind: "add", text: b[j] ?? "" });
      j++;
    }
  }
  for (; i < a.length; i++) out.push({ kind: "del", text: a[i] ?? "" });
  for (; j < b.length; j++) out.push({ kind: "add", text: b[j] ?? "" });
  return out;
}

export type DecisionsStatus = "idle" | "loading" | "ready" | "error";
/** What the card says after a failed decision: reloaded after a 409, obsolete proposal, or a plain failure. */
export type DecisionNotice = "conflict" | "obsolete" | "failed" | "gone";

export interface DecisionsState {
  /** Every item seen (pending and resolved), newest first. */
  items: DecisionItem[];
  status: DecisionsStatus;
  pendingCursor: string | null;
  resolvedStatus: DecisionsStatus;
  resolvedCursor: string | null;
  /** `counts.pending` of the server, then `pendingCount` of each `decision.changed`. */
  pendingCount: number;
  submitting: Record<string, DecisionAction | undefined>;
  notices: Record<string, DecisionNotice | undefined>;
  /** Full routine proposals (the feed only brings name, prompt and trigger), by proposal id. */
  routines: Record<string, RoutineProposal | undefined>;
  nowMs: number;
}

export type DecideResult = { readonly ok: true } | { readonly ok: false; readonly code: BotsErrorCode };

export interface DecisionsController {
  readonly state: Store<DecisionsState>;
  readonly online: () => boolean;
  readonly load: () => Promise<void>;
  readonly loadMore: () => Promise<void>;
  readonly loadResolved: (more?: boolean) => Promise<void>;
  readonly decide: (id: string, action: DecisionAction, edit?: string) => Promise<DecideResult>;
  /** A card that decides through its own route (key request, routine proposal) reports the new state here. */
  readonly settle: (id: string, state: string) => void;
  readonly applyEvent: (raw: unknown) => void;
  readonly byId: (id: string) => DecisionItem | undefined;
  readonly pendingCount: () => number;
  readonly clear: () => void;
  readonly dispose: () => void;
}

export interface DecisionsOptions {
  readonly api: DecisionApi | undefined;
  /** Loads the full routine proposals of a bot (`GET /routine-proposals?state=pending&botId=`). */
  readonly routines?: { readonly proposals: (botId: string) => Promise<RoutineProposal[]> } | undefined;
  readonly online: () => boolean;
  readonly now?: (() => number) | undefined;
  readonly initialItems?: readonly DecisionItem[] | undefined;
  readonly initialPendingCount?: number | undefined;
  /** Wait before reloading after an event about an unknown item. Default 150 ms. */
  readonly refreshDelayMs?: number | undefined;
}

const RESOLVED_STATES: ReadonlySet<string> = new Set([
  "pending",
  "approved",
  "denied",
  "expired",
  "cancelled",
  "resolved",
  "accepted",
  "rejected",
  "obsolete",
  "discarded",
]);

function order(a: DecisionItem, b: DecisionItem): number {
  return b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
}

/** Keeps a local decision over an older pending copy that a list in flight brought back. */
function newer(prev: DecisionItem | undefined, next: DecisionItem): DecisionItem {
  if (prev !== undefined && prev.state !== "pending" && next.state === "pending" && next.version <= prev.version) {
    return prev;
  }
  return next;
}

export function createDecisionsController(options: DecisionsOptions): DecisionsController {
  const now = options.now ?? (() => Date.now());
  const initial = options.initialItems === undefined ? [] : [...options.initialItems].sort(order);
  const [state, setState] = createStore<DecisionsState>({
    items: initial,
    status: options.initialItems === undefined ? "idle" : "ready",
    pendingCursor: null,
    resolvedStatus: "idle",
    resolvedCursor: null,
    pendingCount: options.initialPendingCount ?? initial.filter((item) => item.state === "pending").length,
    submitting: {},
    notices: {},
    routines: {},
    nowMs: now(),
  });
  const inFlight = new Set<string>();
  const attempts = new Map<string, { body: string; key: string }>();
  let seq = 0;
  let resolvedSeq = 0;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const merge = (incoming: readonly DecisionItem[], drop?: (item: DecisionItem) => boolean) => {
    setState((draft) => {
      const byId = new Map(draft.items.map((item) => [item.id, item]));
      const seen = new Set<string>();
      const next: DecisionItem[] = [];
      for (const item of incoming) {
        seen.add(item.id);
        next.push(newer(byId.get(item.id), item));
      }
      for (const item of draft.items) {
        if (seen.has(item.id)) continue;
        if (drop?.(item) === true && !inFlight.has(item.id)) continue;
        next.push(item);
      }
      draft.items = next.sort(order);
      draft.nowMs = now();
    });
  };

  const loadRoutines = async () => {
    const source = options.routines;
    if (source === undefined) return;
    const bots = new Set(
      state.items
        .filter((item) => item.kind === "routine_proposal" && item.state === "pending" && !state.routines[item.id])
        .map((item) => item.botId),
    );
    for (const botId of bots) {
      try {
        const proposals = await source.proposals(botId);
        if (disposed) return;
        setState((draft) => {
          for (const proposal of proposals) draft.routines[proposal.id] = proposal;
        });
      } catch {
        // The card falls back to the summary of the feed; the decision stays in the DM.
      }
    }
  };

  const load = async (): Promise<void> => {
    if (options.api === undefined || !options.online()) return;
    const mine = ++seq;
    setState((draft) => {
      if (draft.status !== "ready") draft.status = "loading";
    });
    try {
      const page = await options.api.list({ state: "pending", limit: 50 });
      if (mine !== seq || disposed) return;
      const last = page.items.at(-1);
      // A pending item the first page should have listed but did not was decided elsewhere meanwhile.
      merge(
        page.items,
        (item) =>
          item.state === "pending" &&
          (page.nextCursor === null || (last !== undefined && order(item, last) <= 0)) &&
          state.submitting[item.id] === undefined,
      );
      setState((draft) => {
        draft.pendingCursor = page.nextCursor;
        draft.pendingCount = page.counts.pending;
        draft.status = "ready";
      });
      void loadRoutines();
    } catch {
      if (mine !== seq || disposed) return;
      setState((draft) => {
        draft.status = "error";
      });
    }
  };

  const loadMore = async (): Promise<void> => {
    const after = state.pendingCursor;
    if (options.api === undefined || !options.online() || after === null) return;
    const mine = seq;
    try {
      const page = await options.api.list({ state: "pending", after, limit: 50 });
      if (mine !== seq || disposed) return;
      merge(page.items);
      setState((draft) => {
        draft.pendingCursor = page.nextCursor;
        draft.pendingCount = page.counts.pending;
      });
      void loadRoutines();
    } catch {
      setState((draft) => {
        draft.status = "error";
      });
    }
  };

  const loadResolved = async (more = false): Promise<void> => {
    if (options.api === undefined || !options.online()) return;
    const after = more ? state.resolvedCursor : null;
    if (more && after === null) return;
    const mine = ++resolvedSeq;
    setState((draft) => {
      draft.resolvedStatus = "loading";
    });
    try {
      const page = await options.api.list({ state: "resolved", limit: 100, ...(after === null ? {} : { after }) });
      if (mine !== resolvedSeq || disposed) return;
      merge(page.items);
      setState((draft) => {
        draft.resolvedCursor = page.nextCursor;
        draft.resolvedStatus = "ready";
      });
    } catch {
      if (mine !== resolvedSeq || disposed) return;
      setState((draft) => {
        draft.resolvedStatus = "error";
      });
    }
  };

  const refreshSoon = () => {
    if (timer !== undefined || disposed) return;
    timer = setTimeout(() => {
      timer = undefined;
      void load();
    }, options.refreshDelayMs ?? 150);
  };

  /** Reads `item` again after a 409: first among the pending ones of its kind, then among the resolved. */
  const reloadItem = async (item: DecisionItem): Promise<DecisionItem | undefined> => {
    const api = options.api;
    if (api === undefined) return undefined;
    const scope = { kind: item.kind, botId: item.botId, projectId: item.projectId, limit: 100 } as const;
    for (const listState of ["pending", "resolved"] as const) {
      try {
        const page = await api.list({ state: listState, ...scope });
        const found = page.items.find((candidate) => candidate.id === item.id);
        if (found !== undefined) {
          if (disposed) return found;
          setState((draft) => {
            const index = draft.items.findIndex((candidate) => candidate.id === item.id);
            if (index === -1) draft.items.push(found);
            else draft.items[index] = found;
            draft.items.sort(order);
            if (listState === "pending") draft.pendingCount = page.counts.pending;
          });
          return found;
        }
      } catch {
        return undefined;
      }
    }
    return undefined;
  };

  const settle = (id: string, nextState: string) => {
    if (!RESOLVED_STATES.has(nextState)) return;
    setState((draft) => {
      const index = draft.items.findIndex((candidate) => candidate.id === id);
      const item = draft.items[index];
      if (item === undefined || item.state === nextState) return;
      const wasPending = item.state === "pending";
      // Replaced, not mutated in place: the cards read the item as a whole.
      draft.items[index] = {
        ...item,
        state: nextState,
        ...(nextState !== "pending" && item.decidedAt === undefined
          ? { decidedAt: new Date(now()).toISOString() }
          : {}),
      } as DecisionItem;
      if (wasPending && nextState !== "pending") draft.pendingCount = Math.max(0, draft.pendingCount - 1);
      draft.nowMs = now();
    });
  };

  const decide = async (id: string, action: DecisionAction, edit?: string): Promise<DecideResult> => {
    // Synchronous guard: a second click never reaches the network.
    if (inFlight.has(id)) return { ok: false, code: "conflict" };
    const api = options.api;
    if (api === undefined || !options.online()) return { ok: false, code: "network" };
    const item = state.items.find((candidate) => candidate.id === id);
    if (item === undefined) return { ok: false, code: "not_found" };
    if (!isDecisionPending(item, now())) return { ok: false, code: "expired" };
    inFlight.add(id);
    // The same answer retried reuses its key, so a lost response is not decided twice.
    const body = JSON.stringify([item.version, action, edit ?? null]);
    let attempt = attempts.get(id);
    if (attempt?.body !== body) {
      attempt = { body, key: generateKey() };
      attempts.set(id, attempt);
    }
    setState((draft) => {
      draft.submitting[id] = action;
      draft.notices[id] = undefined;
    });
    try {
      const outcome = await api.decide(item, action, attempt.key, edit);
      attempts.delete(id);
      if (!disposed) {
        setState((draft) => {
          const index = draft.items.findIndex((candidate) => candidate.id === id);
          const target = draft.items[index];
          if (target === undefined) return;
          const wasPending = target.state === "pending";
          const text = edit?.trim() === "" ? undefined : edit;
          draft.items[index] = {
            ...target,
            state: outcome.state,
            version: Math.max(target.version, outcome.version),
            decidedAt: target.decidedAt ?? new Date(now()).toISOString(),
            ...(text !== undefined && target.kind === "memory_proposal" && action === "accept"
              ? { proposedContent: text }
              : {}),
            ...(text !== undefined && target.kind === "draft" && action === "approve" ? { body: text } : {}),
          } as DecisionItem;
          if (wasPending && outcome.state !== "pending") draft.pendingCount = Math.max(0, draft.pendingCount - 1);
          draft.nowMs = now();
        });
      }
      return { ok: true };
    } catch (cause) {
      const error = toBotsError(cause);
      if (!disposed && (error.code === "conflict" || error.code === "expired" || error.code === "not_found")) {
        attempts.delete(id);
        const reloaded = await reloadItem(item);
        if (!disposed) {
          setState((draft) => {
            draft.notices[id] =
              reloaded === undefined
                ? "gone"
                : reloaded.kind === "instruction_proposal" && reloaded.state === "obsolete"
                  ? "obsolete"
                  : "conflict";
          });
        }
      } else if (!disposed) {
        setState((draft) => {
          draft.notices[id] = "failed";
        });
      }
      return { ok: false, code: error.code };
    } finally {
      inFlight.delete(id);
      if (!disposed) {
        setState((draft) => {
          draft.submitting[id] = undefined;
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
      if (state.resolvedStatus !== "idle") void loadResolved();
      return;
    }
    if (
      frame.type !== "decision.changed" &&
      frame.type !== "approval.changed" &&
      frame.type !== "key-request.changed" &&
      frame.type !== "proposal.changed"
    ) {
      return;
    }
    const { id, state: nextState } = frame.data;
    if (frame.type === "decision.changed") {
      const count = frame.data.pendingCount;
      setState((draft) => {
        draft.pendingCount = count;
      });
    }
    const known = state.items.find((item) => item.id === id);
    if (known === undefined) {
      // A new item (or one from a page not loaded yet): read the first page again, once for a burst.
      if (nextState === "pending") refreshSoon();
      return;
    }
    if (inFlight.has(id)) return;
    if (known.state === "pending" && nextState === "pending") {
      refreshSoon();
      return;
    }
    settle(id, nextState);
    // `decision.changed` carries the exact count (`settle` only estimates it, as for the older events).
    if (frame.type === "decision.changed") {
      const count = frame.data.pendingCount;
      setState((draft) => {
        draft.pendingCount = count;
      });
    }
  };

  const clear = () => {
    seq += 1;
    resolvedSeq += 1;
    inFlight.clear();
    attempts.clear();
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    setState((draft) => {
      draft.items = [];
      draft.status = "idle";
      draft.pendingCursor = null;
      draft.resolvedStatus = "idle";
      draft.resolvedCursor = null;
      draft.pendingCount = 0;
      draft.submitting = {};
      draft.notices = {};
      draft.routines = {};
      draft.nowMs = now();
    });
  };

  return {
    state,
    online: options.online,
    load,
    loadMore,
    loadResolved,
    decide,
    settle,
    applyEvent,
    byId: (id) => state.items.find((item) => item.id === id),
    pendingCount: () => state.pendingCount,
    clear,
    dispose: () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}

function generateKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export const DecisionsContext = createContext<DecisionsController>();

export interface DecisionsProviderProps {
  readonly controller: DecisionsController;
  readonly children?: SolidElement;
}

export function DecisionsProvider(props: DecisionsProviderProps): SolidElement {
  return createComponent(DecisionsContext, {
    value: props.controller,
    get children() {
      return props.children;
    },
  });
}

/** The app's decisions store, or `undefined` when no provider is mounted (tests of other screens). */
export function useDecisions(): DecisionsController | undefined {
  try {
    return useContext(DecisionsContext);
  } catch {
    return undefined;
  }
}

/** Opens the Decisões screen (desktop route or PWA path); `undefined` where there is none. */
export const OpenDecisionsContext = createContext<(() => void) | null>(null);

/** The opener of the Decisões screen, or `undefined` where there is none. */
export function useOpenDecisions(): (() => void) | undefined {
  try {
    return useContext(OpenDecisionsContext) ?? undefined;
  } catch {
    return undefined;
  }
}
