/**
 * One open thread as plain data: the snapshot from `thread.get` and the changes from
 * `events.subscribe` (docs/contracts/ade-rpc.md §Eventos). No Solid here: the store (`store.ts`)
 * runs these functions on its draft, and the tests run them on plain objects.
 *
 * Event order is not trusted blindly:
 * - durable events are idempotent (`message.added` twice keeps one message, `message.partUpdated`
 *   sets a slot), and a part update or delta that arrives before its message or part waits for it;
 * - `message.delta` (ephemeral, no id) is appended to the text; once the final text of a part has
 *   arrived (`message.partUpdated` with text), later deltas of that part are duplicates and dropped;
 * - a `message.partUpdated` whose text is a stale prefix of what streamed already does not roll it back.
 */
import type {
  AdeEvent,
  Approval,
  Message,
  Part,
  QueuedMessage,
  QueuePauseReason,
  QueueState,
  Thread,
  ThreadDetail,
  TurnUsage,
} from "@disruptive/contracts";

import { capOutput } from "../context/state.ts";

/** The running turn, from `turn.started` until `turn.finished`. */
export interface ActiveTurn {
  turnId: string;
  /** ISO 8601: when it started. */
  startedAt: string;
  /** ISO 8601: last event of this thread while it runs ("Ainda trabalhando" after 20 s of silence). */
  lastEventAt: string;
}

export interface ThreadState {
  threadId: string;
  /** `loading` until the first `thread.get`; `notFound` when the server does not know the id. */
  status: "loading" | "ready" | "error" | "notFound";
  thread: Thread | undefined;
  /** Oldest first. */
  messages: Message[];
  approvals: Record<string, Approval>;
  queue: QueuedMessage[];
  /** The queue waits ("Fila pausada"), and why (`queue.updated`, `queue.list`). */
  queuePaused: QueuePauseReason | undefined;
  turn: ActiveTurn | undefined;
  /** Usage of the last finished turn (footer of the thread). */
  lastUsage: TurnUsage | undefined;
  /** Deltas whose part is not here yet, by `messageId:partIndex`. */
  pendingDeltas: Record<string, string>;
  /** Part updates whose message (or an earlier part) is not here yet, by message id and index. */
  pendingParts: Record<string, Record<number, Part>>;
  /** Text parts whose final text arrived, by `messageId:partIndex`. */
  sealed: Record<string, true>;
  /** A compaction runs (`thread.compacting` until `thread.compacted`/`thread.compactFailed`). */
  compacting: boolean;
  /** Why the last compaction failed, until the next one or the next turn. */
  compactError: string | undefined;
  /** Output of the worktree setup (the last 64 KB), while it runs and after: the block in the timeline. */
  setupOutput: string;
}

export function emptyThreadState(threadId: string): ThreadState {
  return {
    threadId,
    status: "loading",
    thread: undefined,
    messages: [],
    approvals: {},
    queue: [],
    queuePaused: undefined,
    turn: undefined,
    lastUsage: undefined,
    pendingDeltas: {},
    pendingParts: {},
    sealed: {},
    compacting: false,
    compactError: undefined,
    setupOutput: "",
  };
}

/**
 * Takes a newer copy of the thread. A setup that started again ("Tentar de novo") starts an empty
 * output: what streamed before belongs to the run that failed.
 */
export function setThread(draft: ThreadState, thread: Thread): void {
  const before = draft.thread?.setup?.startedAt;
  const after = thread.setup?.startedAt;
  if (draft.thread !== undefined && after !== undefined && before !== after) draft.setupOutput = "";
  draft.thread = thread;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const partKey = (messageId: string, partIndex: number): string => `${messageId}:${partIndex}`;

const isStreamable = (part: Part | undefined): part is Extract<Part, { type: "text" | "thinking" }> =>
  part?.type === "text" || part?.type === "thinking";

/** Last usage of a finished turn among the messages (the snapshot carries it on the assistant message). */
function lastUsageOf(messages: ReadonlyArray<Message>): TurnUsage | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const usage = messages[index]?.usage;
    if (usage !== undefined) return usage;
  }
  return undefined;
}

/**
 * Replaces everything with a fresh `thread.get`. A thread that is `running` or `waiting` keeps (or
 * gets) a turn, so the stop button and the "working" line survive a reload.
 */
export function applySnapshot(draft: ThreadState, detail: ThreadDetail, now: string = new Date().toISOString()): void {
  setThread(draft, detail.thread);
  draft.setupOutput = capOutput(detail.setupOutput ?? "");
  draft.messages = detail.messages.map((message) => ({ ...message, parts: [...message.parts] }));
  draft.approvals = Object.fromEntries(detail.approvals.map((approval) => [approval.id, approval]));
  draft.queue = [...detail.queue];
  draft.pendingDeltas = {};
  draft.pendingParts = {};
  draft.sealed = {};
  draft.lastUsage = lastUsageOf(detail.messages);
  draft.compacting = detail.compacting === true;
  const busy = detail.thread.status === "running" || detail.thread.status === "waiting";
  if (!busy) draft.turn = undefined;
  else if (draft.turn === undefined) {
    const last = detail.messages[detail.messages.length - 1];
    const turnId = last?.turnId ?? "";
    const startedAt = detail.messages.find((message) => message.turnId === turnId && turnId !== "")?.createdAt ?? now;
    draft.turn = { turnId, startedAt, lastEventAt: now };
  }
  draft.status = "ready";
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

function findMessage(draft: ThreadState, id: string): Message | undefined {
  // The message being streamed is almost always the last one.
  for (let index = draft.messages.length - 1; index >= 0; index--) {
    const message = draft.messages[index];
    if (message?.id === id) return message;
  }
  return undefined;
}

/** Applies the deltas that waited for this part, unless its final text is already in. */
function drainDeltas(draft: ThreadState, message: Message, partIndex: number): void {
  const key = partKey(message.id, partIndex);
  const waiting = draft.pendingDeltas[key];
  if (waiting === undefined) return;
  delete draft.pendingDeltas[key];
  const part = message.parts[partIndex];
  if (draft.sealed[key] === true || !isStreamable(part)) return;
  (message.parts as Part[])[partIndex] = { ...part, text: part.text + waiting };
}

/** Sets part `partIndex` of `message`. Returns false when an earlier part is still missing. */
function setPart(draft: ThreadState, message: Message, partIndex: number, part: Part): boolean {
  const parts = message.parts as Part[];
  if (partIndex > parts.length) return false;
  const key = partKey(message.id, partIndex);
  const current = parts[partIndex];
  if (isStreamable(part) && isStreamable(current) && current.type === part.type) {
    // A stale copy (the empty start of the part, replayed late) must not roll back the streamed text.
    const stale = part.text.length < current.text.length && current.text.startsWith(part.text);
    if (!stale) parts[partIndex] = part;
  } else {
    parts[partIndex] = part;
  }
  if (isStreamable(part) && part.text !== "") draft.sealed[key] = true;
  drainDeltas(draft, message, partIndex);
  return true;
}

/** Applies the part updates that waited for this message, in index order, as far as they connect. */
function drainParts(draft: ThreadState, message: Message): void {
  const waiting = draft.pendingParts[message.id];
  if (waiting === undefined) return;
  for (const index of Object.keys(waiting)
    .map(Number)
    .sort((a, b) => a - b)) {
    const part = waiting[index];
    if (part === undefined || !setPart(draft, message, index, part)) break;
    delete waiting[index];
  }
  if (Object.keys(waiting).length === 0) delete draft.pendingParts[message.id];
}

function addMessage(draft: ThreadState, incoming: Message): void {
  const existing = findMessage(draft, incoming.id);
  if (existing !== undefined) {
    // A replayed copy: keep what streamed since (more parts, longer text), take the usage.
    for (let index = 0; index < incoming.parts.length; index++) {
      const part = incoming.parts[index];
      if (part !== undefined) setPart(draft, existing, index, part);
    }
    if (incoming.usage !== undefined) (existing as Mutable<Message>).usage = incoming.usage;
    return;
  }
  const message: Message = { ...incoming, parts: [...incoming.parts] };
  let at = draft.messages.length;
  while (at > 0 && (draft.messages[at - 1]?.createdAt ?? "") > message.createdAt) at--;
  draft.messages.splice(at, 0, message);
  const added = draft.messages[at] ?? message;
  for (let index = 0; index < added.parts.length; index++) {
    const part = added.parts[index];
    if (isStreamable(part) && part.text !== "") draft.sealed[partKey(added.id, index)] = true;
    drainDeltas(draft, added, index);
  }
  drainParts(draft, added);
}

function updatePart(draft: ThreadState, messageId: string, partIndex: number, part: Part): void {
  const message = findMessage(draft, messageId);
  if (message === undefined || !setPart(draft, message, partIndex, part)) {
    const waiting = draft.pendingParts[messageId] ?? {};
    waiting[partIndex] = part;
    draft.pendingParts[messageId] = waiting;
    return;
  }
  drainParts(draft, message);
}

function addDelta(draft: ThreadState, messageId: string, partIndex: number, textDelta: string): void {
  const key = partKey(messageId, partIndex);
  if (draft.sealed[key] === true) return;
  const message = findMessage(draft, messageId);
  const part = message?.parts[partIndex];
  if (message === undefined || part === undefined) {
    draft.pendingDeltas[key] = (draft.pendingDeltas[key] ?? "") + textDelta;
    return;
  }
  if (!isStreamable(part)) return;
  (message.parts as Part[])[partIndex] = { ...part, text: part.text + textDelta };
}

/** The usage of a finished turn goes to its assistant message (the server does not send it again). */
function finishTurn(draft: ThreadState, turnId: string, usage: TurnUsage | undefined): void {
  if (usage !== undefined) {
    for (let index = draft.messages.length - 1; index >= 0; index--) {
      const message = draft.messages[index];
      if (message?.turnId === turnId && message.role === "assistant") {
        (message as Mutable<Message>).usage = usage;
        break;
      }
    }
    draft.lastUsage = usage;
  }
  if (draft.turn === undefined || draft.turn.turnId === turnId || draft.turn.turnId === "") draft.turn = undefined;
}

/** `threadId` of a payload, or of its `thread` (`thread.updated`). */
function threadIdOf(payload: Record<string, unknown>): string | undefined {
  if (typeof payload.threadId === "string") return payload.threadId;
  const thread = payload.thread;
  return isRecord(thread) && typeof thread.id === "string" ? thread.id : undefined;
}

/** The text parts, images and file references the user sent: what "Tentar de novo" sends again. */
export function resendableParts(message: Message): Part[] {
  return message.parts.filter((part) => part.type === "text" || part.type === "image" || part.type === "fileRef");
}

/** Last message of the user, for "Tentar de novo". */
export function lastUserMessage(state: Pick<ThreadState, "messages">): Message | undefined {
  for (let index = state.messages.length - 1; index >= 0; index--) {
    const message = state.messages[index];
    if (message?.role === "user") return message;
  }
  return undefined;
}

/**
 * Applies one event. Returns `false` when it is not about this thread (or not a type it follows).
 * Payloads come from our own server; only their shape is checked.
 */
export function applyThreadEvent(draft: ThreadState, event: AdeEvent): boolean {
  const payload = event.payload;
  if (!isRecord(payload) || threadIdOf(payload) !== draft.threadId) return false;
  if (draft.turn !== undefined && event.at > draft.turn.lastEventAt) draft.turn.lastEventAt = event.at;
  switch (event.type) {
    case "thread.created":
    case "thread.updated": {
      if (isRecord(payload.thread)) setThread(draft, payload.thread as unknown as Thread);
      return true;
    }
    case "thread.setupOutput": {
      if (typeof payload.data === "string") draft.setupOutput = capOutput(draft.setupOutput + payload.data);
      return true;
    }
    case "message.added": {
      const message = payload.message;
      if (isRecord(message) && typeof message.id === "string" && Array.isArray(message.parts)) {
        addMessage(draft, message as unknown as Message);
      }
      return true;
    }
    case "message.partUpdated": {
      const { messageId, partIndex, part } = payload;
      if (typeof messageId === "string" && typeof partIndex === "number" && isRecord(part)) {
        updatePart(draft, messageId, partIndex, part as unknown as Part);
      }
      return true;
    }
    case "message.delta": {
      const { messageId, partIndex, textDelta } = payload;
      if (typeof messageId === "string" && typeof partIndex === "number" && typeof textDelta === "string") {
        addDelta(draft, messageId, partIndex, textDelta);
      }
      return true;
    }
    case "thread.compacting":
      draft.compacting = true;
      draft.compactError = undefined;
      return true;
    case "thread.compacted":
      draft.compacting = false;
      return true;
    case "thread.compactFailed":
      draft.compacting = false;
      draft.compactError = typeof payload.message === "string" ? payload.message : "";
      return true;
    case "turn.started": {
      draft.compactError = undefined;
      if (typeof payload.turnId === "string") {
        draft.turn = { turnId: payload.turnId, startedAt: event.at, lastEventAt: event.at };
      }
      return true;
    }
    case "turn.finished": {
      if (typeof payload.turnId === "string") {
        finishTurn(
          draft,
          payload.turnId,
          isRecord(payload.usage) ? (payload.usage as unknown as TurnUsage) : undefined,
        );
      }
      return true;
    }
    case "turn.error":
      // The error itself comes as an `error` part of a system message (durable); nothing else to keep.
      return true;
    case "approval.requested": {
      const approval = payload.approval;
      if (isRecord(approval) && typeof approval.id === "string") {
        draft.approvals[approval.id] = approval as unknown as Approval;
      }
      return true;
    }
    case "approval.resolved": {
      const { approvalId, status } = payload;
      const approval = typeof approvalId === "string" ? draft.approvals[approvalId] : undefined;
      if (approval !== undefined && (status === "approved" || status === "denied" || status === "pending")) {
        (approval as Mutable<Approval>).status = status;
        (approval as Mutable<Approval>).decidedAt = event.at;
      }
      return true;
    }
    case "queue.updated": {
      if (Array.isArray(payload.queue)) draft.queue = payload.queue as QueuedMessage[];
      applyQueuePause(draft, payload as Partial<QueueState>);
      return true;
    }
    default:
      return false;
  }
}

/** Pause of the queue from a `queue.updated` or a `queue.list` (an empty queue is never paused). */
export function applyQueuePause(draft: ThreadState, queue: Partial<QueueState>): void {
  if (queue.paused === undefined) return;
  draft.queuePaused = queue.paused ? (queue.pausedReason ?? "user") : undefined;
}

/**
 * True while the agent works on this thread (or waits for an answer in the middle of a turn), or while
 * it compacts the conversation: what is sent meanwhile goes to the queue.
 */
export function isBusy(
  state: Pick<ThreadState, "thread" | "turn"> & Partial<Pick<ThreadState, "compacting">>,
): boolean {
  const status = state.thread?.status;
  return state.turn !== undefined || status === "running" || status === "waiting" || state.compacting === true;
}
