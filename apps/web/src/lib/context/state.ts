/**
 * The Context tab of the right panel (spec m1/03 §Painel direito, aba Contexto; m1/02 §Setup e §Ciclo
 * de vida; m1/07 §CI e reviews) as plain data: the thread from `thread.get`, the output of its
 * setup, and the pull request as `pr.status` and `pr.updated` describe it. No Solid here: the store
 * (`store.ts`) runs these functions on its draft, and the tests run them on plain objects.
 */
import type { AdeEvent, PrChecksState, PrStatus, Thread, ThreadDetail, ThreadPr } from "@disruptive/contracts";

import type { Failure } from "../projects/store.ts";

/** The server keeps the last 64 KB of the setup output; the tab keeps no more than that. */
export const SETUP_OUTPUT_LIMIT = 64 * 1024;

export interface ContextState {
  threadId: string;
  /** `loading` until the first `thread.get`; `notFound` when the server does not know the id. */
  status: "loading" | "ready" | "error" | "notFound";
  thread: Thread | undefined;
  /** stdout and stderr of the worktree setup, while it runs and after (the last 64 KB). */
  setupOutput: string;
  /** Last state read from GitHub (`pr.status`, `pr.updated`). Undefined until it arrives. */
  pr: PrStatus | undefined;
  /** `pr.status` of the thread: not asked (no PR), asking, answered, or failed with `prFailure`. */
  prLoad: "idle" | "loading" | "ready" | "error";
  prFailure: Failure | undefined;
  /** A compaction runs (`ThreadDetail.compacting`, `thread.compacting` … `compacted`/`compactFailed`). */
  compacting: boolean;
}

export function emptyContextState(threadId: string): ContextState {
  return {
    threadId,
    status: "loading",
    thread: undefined,
    setupOutput: "",
    pr: undefined,
    prLoad: "idle",
    prFailure: undefined,
    compacting: false,
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** Keeps the tail of the output within the limit (the start is the oldest and least useful). */
export function capOutput(text: string, limit: number = SETUP_OUTPUT_LIMIT): string {
  return text.length <= limit ? text : text.slice(text.length - limit);
}

/**
 * Takes a newer copy of the thread. A setup that started again ("Tentar de novo") starts an empty
 * output: what streamed before belongs to the run that failed.
 */
function setThread(draft: ContextState, thread: Thread): void {
  const before = draft.thread?.setup?.startedAt;
  const after = thread.setup?.startedAt;
  if (draft.thread !== undefined && after !== undefined && before !== after) draft.setupOutput = "";
  // A PR replaced by another (closed, then a new one) leaves the old status behind.
  if (draft.pr !== undefined && thread.pr !== undefined && thread.pr.number !== draft.pr.number) {
    draft.pr = undefined;
    draft.prLoad = "idle";
    draft.prFailure = undefined;
  }
  draft.thread = thread;
}

/** Replaces everything with a fresh `thread.get` (the PR status stays: it comes from `pr.status`). */
export function applyContextSnapshot(draft: ContextState, detail: ThreadDetail): void {
  setThread(draft, detail.thread);
  draft.setupOutput = capOutput(detail.setupOutput ?? "");
  draft.compacting = detail.compacting === true;
  draft.status = "ready";
}

/** `threadId` of a payload, or of its `thread` (`thread.updated`). */
function threadIdOf(payload: Record<string, unknown>): string | undefined {
  if (typeof payload.threadId === "string") return payload.threadId;
  const thread = payload.thread;
  return isRecord(thread) && typeof thread.id === "string" ? thread.id : undefined;
}

/**
 * Applies one event of the feed. Returns `false` when it is not about this thread (or not a type the
 * tab follows). Payloads come from our own server; only their shape is checked.
 */
export function applyContextEvent(draft: ContextState, event: AdeEvent): boolean {
  const payload = event.payload;
  if (!isRecord(payload) || threadIdOf(payload) !== draft.threadId) return false;
  switch (event.type) {
    case "thread.created":
    case "thread.updated":
    case "thread.archived": {
      if (isRecord(payload.thread)) setThread(draft, payload.thread as unknown as Thread);
      return true;
    }
    case "thread.setupOutput": {
      if (typeof payload.data === "string") draft.setupOutput = capOutput(draft.setupOutput + payload.data);
      return true;
    }
    case "thread.compacting":
      draft.compacting = true;
      return true;
    case "thread.compacted":
    case "thread.compactFailed":
      draft.compacting = false;
      return true;
    case "pr.updated": {
      if (isRecord(payload.pr) && typeof payload.pr.number === "number") {
        draft.pr = payload.pr as unknown as PrStatus;
        draft.prLoad = "ready";
        draft.prFailure = undefined;
      }
      return true;
    }
    default:
      return false;
  }
}

/** What the tab shows about the PR: the full status when it is in, else the summary on the thread. */
export interface PrView {
  readonly number: number;
  readonly url: string;
  readonly state: "open" | "closed" | "merged";
  readonly draft: boolean;
  readonly checks: PrChecksState;
  /** Undefined while only the summary of the thread is known. */
  readonly status: PrStatus | undefined;
}

const prStateOf = (state: string): PrView["state"] => (state === "merged" || state === "closed" ? state : "open");

export function prView(thread: Pick<Thread, "pr"> | undefined, pr: PrStatus | undefined): PrView | undefined {
  const summary: ThreadPr | undefined = thread?.pr;
  if (pr !== undefined && (summary === undefined || summary.number === pr.number)) {
    return { number: pr.number, url: pr.url, state: pr.state, draft: pr.draft, checks: pr.checks, status: pr };
  }
  if (summary === undefined) return undefined;
  return {
    number: summary.number,
    url: summary.url,
    state: prStateOf(summary.state),
    draft: false,
    checks: summary.checks,
    status: undefined,
  };
}

/** The CI of the header chip and the tab: nothing to show without checks, or once the PR is closed. */
export function ciOf(pr: Pick<ThreadPr, "checks" | "state"> | undefined): Exclude<PrChecksState, "none"> | undefined {
  if (pr === undefined || pr.checks === "none") return undefined;
  if (pr.state === "merged" || pr.state === "closed") return undefined;
  return pr.checks;
}

/** Reviews still waiting for the agent ("Corrigir"), newest first. */
export function pendingReviewCount(pr: PrStatus | undefined): number {
  if (pr === undefined) return 0;
  return pr.pendingReviews.length + pr.pendingComments.length;
}

/** `/thread/<id>` (with or without a query) → the id; anything else → undefined. */
export function threadIdOfPath(pathname: string): string | undefined {
  const match = /^\/thread\/([^/?#]+)/.exec(pathname);
  if (match?.[1] === undefined) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}
