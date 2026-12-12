/**
 * Minimal orchestrator (spec m1/03 §Adaptador, m1/02 §Ciclo de vida): turns user messages into
 * provider turns, and the provider's events into `Message`/`Part`, approvals, thread state and
 * events.
 *
 * - `message.send`: idle thread → the user message is saved and a turn starts. Turn running (or an
 *   approval pending) → `delivery: "auto"` puts it in the thread queue (`queued: true`);
 *   `delivery: "now"` steers it into the running turn (`ProviderSession.steer`), or is `Busy` when the
 *   provider cannot. A steered message is saved in the turn, and the answer goes on in a new assistant
 *   message below it.
 * - Queue (1.4.4, spec m1/04 §Fila): `queued_messages` in `position` order. When a turn ends well and
 *   the queue is not paused, its first item goes as a new turn (removed from the queue, saved as the
 *   user message). A turn that ends with an error, interrupted, or with an approval still pending
 *   pauses the queue (`threads.queue_paused`) until `queue.resume`; an empty queue is never paused.
 *   Everything that changes a thread runs under its lock, so a thread has one dispatch and one turn
 *   at a time, and a second end of the same turn finds no turn and does nothing.
 * - One provider session per thread, kept between turns. A change of model, effort, permission mode
 *   or folder opens a new session that resumes the saved `providerSessionId`.
 * - Thread state: `running` during a turn, `waiting` while an approval is pending, `idle` after it,
 *   `error` after a provider error (the next message clears it).
 * - On start, a thread left `running`/`waiting` by a server that went down goes back to `idle`, with
 *   an `interrupted` marker; its pending approvals become `denied` (their session is gone), and its
 *   queue pauses (`interrupted`). An idle thread with a queue that is not paused sends its next item.
 *
 * - Compaction (1.4.5, spec m1/04 §Compactação): `compact` (manual) or, at the end of a successful turn,
 *   the context use at the percentage of Ajustes (85% by default, when the switch is on). Always
 *   between turns: asked during a turn, it runs when the turn ends; the queue waits for it (messages
 *   sent meanwhile are queued, "Enviar agora" is `Busy`). The `CompactionSummarizer` writes the
 *   summary; then the live session is closed, `providerSessionId` is cleared, and the next session
 *   starts anew with the summary in its system prompt (`systemAppend`, taken from the last `compacted`
 *   marker, for every session of the thread until the next compaction). A `system` message with the
 *   `compacted` marker (summary, tokens before and after) goes to the timeline; the visible history
 *   does not change. Events: `thread.compacting`, then `thread.compacted` or `thread.compactFailed`
 *   (the session stays as it was). Without a summarizer (tests), there is no compaction.
 *
 * Events (docs/contracts/ade-rpc.md §Eventos). Durable state goes to the `EventStore` in the same
 * transaction as its table: `message.added`, `message.partUpdated` (each part when it is complete or
 * changes state), `approval.requested`/`resolved`, `turn.started`/`finished`/`error`, `queue.updated`
 * (the whole `QueueState`), and `thread.updated` (through `ThreadService`). Text and thinking deltas (`message.delta`) are only
 * broadcast (`seq: null`): the `message.partUpdated` at the end of the part carries the whole text, so
 * a client that reconnects loses nothing.
 *
 * Port in slices of T3 Code (v0.1.15, apps/server/src/orchestration-v2/{Orchestrator,
 * ThreadMessageIntake,ProviderTurnControlService,ProviderRuntimeRecoveryService,QueuedRunOrder}.ts):
 * intake (start, queue or steer), turn control (interrupt with a forced stop), the queue and its
 * order, and the recovery of turns cut by a restart.
 * Left out: the v1 importer, projections, relay and the rest.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  type Approval,
  Busy,
  type Message,
  NotFound,
  type Part,
  ProviderNotInstalled,
  ProviderNotLoggedIn,
  type ProvidersStatus,
  type QueuePauseReason,
  type QueueState,
  type Thread,
  type TurnUsage,
} from "@disruptive/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { isAttachmentId } from "../attachments/AttachmentStore.ts";
import { defaultDataDir } from "../config.ts";
import { EventStore, type NewEvent } from "../persistence/EventStore.ts";
import { ProjectEvents } from "../project/ProjectEvents.ts";
import { approvalDetail, approvalKind, approvalSummary } from "../provider/claude/permissions.ts";
import {
  ProviderAdapter,
  type ProviderError,
  type ProviderEvent,
  type ProviderImage,
  type ProviderRequest,
  type ProviderSession,
  type ProviderTurnUsage,
  type ProviderUserInput,
} from "../provider/ProviderAdapter.ts";
import * as SettingsService from "../settings/Settings.ts";
import { type ApprovalRow, type QueuedMessageRow, toApproval, toQueuedMessage } from "../thread/rows.ts";
import { ThreadService } from "../thread/ThreadService.ts";
import {
  buildTranscript,
  CompactionSummarizer,
  lastSummary,
  shouldAutoCompact,
  summarySystemAppend,
} from "./compaction.ts";

/** After `turn.interrupt`, how long the provider has to end the turn before the session is closed. */
export const DEFAULT_INTERRUPT_TIMEOUT_MS = 5000;

export interface OrchestratorOptions {
  /** Attachments: `<attachmentsDir>/<threadId>/<attachmentId>`. Default `%LOCALAPPDATA%\disruptive\attachments`. */
  readonly attachmentsDir?: string;
  readonly interruptTimeoutMs?: number;
}

export interface SendInput {
  readonly threadId: string;
  readonly parts: ReadonlyArray<Part>;
  readonly delivery: "auto" | "now";
}

export interface QueueItemInput {
  readonly threadId: string;
  readonly queuedId: string;
}

export interface DecideInput {
  readonly approvalId: string;
  readonly decision: "approve" | "deny";
  readonly remember?: boolean;
  readonly answers?: Readonly<Record<string, string>>;
}

export interface OrchestratorShape {
  readonly send: (
    input: SendInput,
  ) => Effect.Effect<
    { readonly messageId: string; readonly queued: boolean },
    NotFound | ProviderNotInstalled | ProviderNotLoggedIn | Busy
  >;
  /**
   * The first message of a new thread (`thread.create`). The user message is saved before this
   * returns; the turn starts in the background, and a provider problem becomes a `turn.error`.
   */
  readonly sendInitial: (threadId: string, parts: ReadonlyArray<Part>) => Effect.Effect<void>;
  readonly interrupt: (threadId: string) => Effect.Effect<void, NotFound>;
  /**
   * Archiving (1.2.3): ends the thread's live session (its process holds the worktree as its folder).
   * A running turn ends `interrupted` at once. The next message opens a new session that resumes the
   * saved `providerSessionId`. Nothing when the thread has no live session.
   */
  readonly release: (threadId: string) => Effect.Effect<void>;
  readonly decide: (input: DecideInput) => Effect.Effect<void, NotFound>;
  readonly status: (refresh?: boolean) => Effect.Effect<ProvidersStatus>;
  readonly queueList: (threadId: string) => Effect.Effect<QueueState, NotFound>;
  readonly queueEdit: (
    input: QueueItemInput & { readonly parts: ReadonlyArray<Part> },
  ) => Effect.Effect<void, NotFound>;
  readonly queueRemove: (input: QueueItemInput) => Effect.Effect<void, NotFound>;
  readonly queueReorder: (input: QueueItemInput & { readonly toIndex: number }) => Effect.Effect<void, NotFound>;
  readonly queuePause: (threadId: string) => Effect.Effect<void, NotFound>;
  readonly queueResume: (threadId: string) => Effect.Effect<void, NotFound>;
  /** "Enviar agora" of a queue item: steered into the running turn, or a new turn when idle. */
  readonly queueSendNow: (
    input: QueueItemInput,
  ) => Effect.Effect<
    { readonly messageId: string; readonly steered: boolean },
    NotFound | ProviderNotInstalled | ProviderNotLoggedIn | Busy
  >;
  /**
   * Compacts the thread (`thread.compact`): now when it is between turns, else when the running turn
   * ends. Nothing when there is no agent session yet or a compaction is running. `Busy` when archived.
   */
  readonly compact: (threadId: string) => Effect.Effect<void, NotFound | Busy>;
  /** A compaction of the thread is running (`ThreadDetail.compacting`). */
  readonly isCompacting: (threadId: string) => boolean;
}

export class Orchestrator extends Context.Service<Orchestrator, OrchestratorShape>()("disruptive/ade/Orchestrator") {}

interface AssistantMessage {
  readonly id: string;
  readonly parts: Array<Part>;
}

/** Where a part lives: its assistant message (a steer starts a new one) and its index there. */
interface PartRef {
  readonly message: AssistantMessage;
  readonly index: number;
}

interface Turn {
  readonly id: string;
  readonly startedAt: number;
  /** The assistant message new parts go to; `null` before the first part and after a steer. */
  assistant: AssistantMessage | null;
  /** The last assistant message of the turn: it gets the usage. */
  lastAssistant: AssistantMessage | null;
  /** Text/thinking item → its part. */
  readonly items: Map<string, PartRef>;
  /** Tool call → its part and start time. */
  readonly tools: Map<string, PartRef & { readonly startedAt: number }>;
  /** Provider request → approval, while pending. */
  readonly approvals: Map<string, string>;
  interrupting: boolean;
}

interface Live {
  readonly session: ProviderSession;
  readonly key: string;
  readonly resumed: boolean;
  turn: Turn | null;
  /** Approval → provider request, while pending. */
  readonly requests: Map<string, string>;
  context: { usedTokens?: number; windowTokens?: number };
  sessionId: string | undefined;
}

const NOT_INSTALLED: ProviderError = {
  kind: "not_installed",
  message: "Claude Code is not installed, or is older than the minimum version.",
  retryable: true,
};
const NOT_LOGGED_IN: ProviderError = { kind: "auth", message: "Claude Code is not signed in.", retryable: true };
const SESSION_ENDED: ProviderError = {
  kind: "other",
  message: "Claude Code stopped unexpectedly.",
  retryable: true,
};

/** `text` parts, then the file references as `@path` mentions, as Claude Code reads them. */
export function userText(parts: ReadonlyArray<Part>): string {
  const texts: Array<string> = [];
  const refs: Array<string> = [];
  for (const part of parts) {
    if (part.type === "text" && part.text !== "") texts.push(part.text);
    else if (part.type === "fileRef") {
      const range = part.range === undefined ? "" : `#L${part.range.start}-${part.range.end}`;
      refs.push(`@${part.path}${range}`);
    }
  }
  if (refs.length > 0) texts.push(refs.join(" "));
  return texts.join("\n\n");
}

const toUsage = (usage: ProviderTurnUsage): TurnUsage => ({
  inputTokens: usage.inputTokens,
  outputTokens: usage.outputTokens,
  cacheReadTokens: usage.cacheReadTokens,
  cacheWriteTokens: usage.cacheWriteTokens,
  ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
  durationMs: usage.durationMs,
  ...(usage.model === undefined ? {} : { model: usage.model }),
});

export const make = (options: OrchestratorOptions = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* EventStore;
    const bus = yield* ProjectEvents;
    const threads = yield* ThreadService;
    const adapter = yield* ProviderAdapter;
    const scope = yield* Effect.scope;
    const summarizer = Option.getOrUndefined(yield* Effect.serviceOption(CompactionSummarizer));
    const settings = yield* SettingsService.optional;

    const attachmentsDir = options.attachmentsDir ?? join(defaultDataDir(), "attachments");
    const interruptTimeoutMs = options.interruptTimeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS;
    const lives = new Map<string, Live>();
    /** Threads with a compaction running, and threads with one asked for during a turn. */
    const compacting = new Set<string>();
    const pendingCompact = new Set<string>();
    const locks = new Map<string, Semaphore.Semaphore>();

    /** Everything that changes one thread runs one at a time. */
    const withLock = <A, E, R>(threadId: string, effect: Effect.Effect<A, E, R>) => {
      let lock = locks.get(threadId);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(threadId, lock);
      }
      return lock.withPermits(1)(effect);
    };

    const nowIso = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

    /** Runs `write`, appends `events` in the same transaction, then broadcasts them. */
    const commit = <A>(write: Effect.Effect<A>, events: (result: A) => ReadonlyArray<NewEvent>) =>
      Effect.gen(function* () {
        const result = yield* write;
        const stored = yield* store.append(events(result));
        return { result, stored };
      }).pipe(
        sql.withTransaction,
        Effect.orDie,
        Effect.tap(({ stored }) => Effect.forEach(stored, bus.publish, { discard: true })),
        Effect.map(({ result }) => result),
      );

    const emit = (threadId: string, type: string, payload: unknown) =>
      commit(Effect.void, () => [{ type, aggregateId: threadId, payload }]);

    const insertMessage = (message: Message) =>
      commit(
        sql`
          INSERT INTO messages (id, thread_id, role, parts, created_at, turn_id, usage)
          VALUES (${message.id}, ${message.threadId}, ${message.role}, ${JSON.stringify(message.parts)},
            ${message.createdAt}, ${message.turnId ?? null}, ${message.usage === undefined ? null : JSON.stringify(message.usage)})
        `.pipe(Effect.orDie),
        () => [
          { type: "message.added", aggregateId: message.threadId, payload: { threadId: message.threadId, message } },
        ],
      );

    const saveParts = (threadId: string, messageId: string, parts: ReadonlyArray<Part>, partIndex: number) =>
      commit(
        sql`UPDATE messages SET parts = ${JSON.stringify(parts)} WHERE id = ${messageId}`.pipe(Effect.orDie),
        () => [
          {
            type: "message.partUpdated",
            aggregateId: threadId,
            payload: { threadId, messageId, partIndex, part: parts[partIndex] },
          },
        ],
      );

    const systemMessage = (threadId: string, turnId: string | undefined, part: Part) =>
      Effect.gen(function* () {
        yield* insertMessage({
          id: randomUUID(),
          threadId,
          role: "system",
          parts: [part],
          createdAt: yield* nowIso,
          ...(turnId === undefined ? {} : { turnId }),
        });
      });

    const setStatus = (threadId: string, status: Thread["status"]) =>
      threads.updateRuntime(threadId, { status }).pipe(Effect.catch(() => Effect.void));

    /** Appends a part to the turn's current assistant message (created with its first part). */
    const appendPart = (threadId: string, turn: Turn, part: Part) =>
      Effect.gen(function* () {
        if (turn.assistant === null) {
          const message: Message = {
            id: randomUUID(),
            threadId,
            role: "assistant",
            parts: [part],
            createdAt: yield* nowIso,
            turnId: turn.id,
          };
          const assistant: AssistantMessage = { id: message.id, parts: [part] };
          turn.assistant = assistant;
          turn.lastAssistant = assistant;
          yield* insertMessage(message);
          return { message: assistant, index: 0 } satisfies PartRef;
        }
        const assistant = turn.assistant;
        assistant.parts.push(part);
        const index = assistant.parts.length - 1;
        yield* saveParts(threadId, assistant.id, assistant.parts, index);
        return { message: assistant, index } satisfies PartRef;
      });

    const replacePart = (threadId: string, ref: PartRef, part: Part) =>
      Effect.gen(function* () {
        ref.message.parts[ref.index] = part;
        yield* saveParts(threadId, ref.message.id, ref.message.parts, ref.index);
      });

    const resolveApproval = (
      threadId: string,
      approvalId: string,
      status: "approved" | "denied",
      answers?: Readonly<Record<string, string>>,
    ) =>
      Effect.gen(function* () {
        const decidedAt = yield* nowIso;
        const answersJson = answers === undefined ? null : JSON.stringify(answers);
        yield* commit(
          sql<{ readonly id: string }>`
            UPDATE approvals SET status = ${status}, decided_at = ${decidedAt},
              answers = COALESCE(${answersJson}, answers)
            WHERE id = ${approvalId} AND status = 'pending'
            RETURNING id
          `.pipe(Effect.orDie),
          (rows) =>
            rows.length === 0
              ? []
              : [{ type: "approval.resolved", aggregateId: threadId, payload: { threadId, approvalId, status } }],
        );
      });

    /** The queue of a thread, in order. An empty queue is never paused. */
    const readQueue = (threadId: string) =>
      Effect.gen(function* () {
        const rows = yield* sql<QueuedMessageRow>`
          SELECT * FROM queued_messages WHERE thread_id = ${threadId} ORDER BY position ASC, created_at ASC, rowid ASC
        `;
        const thread = yield* sql<{ readonly queue_paused: QueuePauseReason | null }>`
          SELECT queue_paused FROM threads WHERE id = ${threadId}
        `;
        const reason = rows.length === 0 ? null : (thread[0]?.queue_paused ?? null);
        const state: QueueState = {
          threadId,
          queue: rows.map(toQueuedMessage),
          paused: reason !== null,
          ...(reason === null ? {} : { pausedReason: reason }),
        };
        return state;
      }).pipe(Effect.orDie);

    /** Runs `write` on the queue, then saves and broadcasts the new state (`queue.updated`) with it. */
    const changeQueue = <A>(threadId: string, write: Effect.Effect<A>) =>
      commit(
        Effect.gen(function* () {
          const result = yield* write;
          yield* sql`
            UPDATE threads SET queue_paused = NULL
            WHERE id = ${threadId} AND NOT EXISTS (SELECT 1 FROM queued_messages WHERE thread_id = ${threadId})
          `.pipe(Effect.orDie);
          return { result, state: yield* readQueue(threadId) };
        }),
        ({ state }) => [{ type: "queue.updated", aggregateId: threadId, payload: state }],
      ).pipe(Effect.map(({ result }) => result));

    /** Pauses a queue that has items (an empty one stays as it is). */
    const pauseQueue = (threadId: string, reason: QueuePauseReason) =>
      Effect.gen(function* () {
        const state = yield* readQueue(threadId);
        if (state.queue.length === 0 || state.pausedReason === reason) return;
        yield* changeQueue(
          threadId,
          sql`UPDATE threads SET queue_paused = ${reason} WHERE id = ${threadId}`.pipe(Effect.orDie, Effect.asVoid),
        );
      });

    const deleteQueued = (threadId: string, queuedId: string) =>
      changeQueue(
        threadId,
        sql`DELETE FROM queued_messages WHERE id = ${queuedId} AND thread_id = ${threadId}`.pipe(
          Effect.orDie,
          Effect.asVoid,
        ),
      );

    /** The queue item, or `NotFound` (also for an unknown thread). */
    const findQueued = (threadId: string, queuedId: string) =>
      Effect.gen(function* () {
        yield* threads.find(threadId);
        const item = (yield* readQueue(threadId)).queue.find((queued) => queued.id === queuedId);
        if (item === undefined) return yield* Effect.fail(new NotFound());
        return item;
      });

    const providerStatus = Effect.promise(() => adapter.status());

    const checkProvider = Effect.gen(function* () {
      const status = yield* providerStatus;
      if (!status.claude.installed) return yield* Effect.fail(new ProviderNotInstalled());
      if (!status.claude.loggedIn) return yield* Effect.fail(new ProviderNotLoggedIn());
    });

    /**
     * Text and images of the user parts. Images come from the thread's attachments folder; missing
     * ones, and ids that are not `<sha256>.<ext>` (no reading outside the folder), are skipped.
     */
    const resolveInput = (threadId: string, parts: ReadonlyArray<Part>) =>
      Effect.gen(function* () {
        const images: Array<ProviderImage> = [];
        for (const part of parts) {
          if (part.type !== "image") continue;
          if (!isAttachmentId(part.attachmentId)) {
            yield* Effect.logWarning("orchestrator.attachment.invalid").pipe(Effect.annotateLogs({ threadId }));
            continue;
          }
          const data = yield* Effect.promise(() =>
            readFile(join(attachmentsDir, threadId, part.attachmentId)).then(
              (buffer) => buffer.toString("base64"),
              () => null,
            ),
          );
          if (data === null) {
            yield* Effect.logWarning("orchestrator.attachment.missing").pipe(Effect.annotateLogs({ threadId }));
            continue;
          }
          images.push({ mime: part.mime, dataBase64: data });
        }
        return { text: userText(parts), images } satisfies ProviderUserInput;
      });

    /** A turn that could not start: the error stays in the timeline and the thread goes to `error`. */
    const failTurn = (threadId: string, turnId: string, error: ProviderError) =>
      Effect.gen(function* () {
        yield* systemMessage(threadId, turnId, {
          type: "error",
          kind: error.kind,
          message: error.message,
          retryable: error.retryable,
          ...(error.resetsAt === undefined ? {} : { resetsAt: error.resetsAt }),
        });
        yield* setStatus(threadId, "error");
        yield* emit(threadId, "turn.error", { threadId, turnId, ...error });
        yield* pauseQueue(threadId, "error");
      });

    /** Ends the running turn of `live`: closes what is still open, saves usage and state, and tells. */
    const finishTurn = (
      threadId: string,
      live: Live,
      outcome: "success" | "interrupted" | "error",
      usage: ProviderTurnUsage | undefined,
      error: ProviderError | undefined,
    ) =>
      Effect.gen(function* () {
        const turn = live.turn;
        if (turn === null) return;
        live.turn = null;
        const approvalPending = turn.approvals.size > 0;
        const now = yield* Clock.currentTimeMillis;
        for (const [, tool] of turn.tools) {
          const part = tool.message.parts[tool.index];
          if (part?.type !== "toolCall" || part.status !== "running") continue;
          yield* replacePart(threadId, tool, { ...part, status: "error", durationMs: now - tool.startedAt });
        }
        if (turn.lastAssistant !== null && usage !== undefined) {
          yield* sql`UPDATE messages SET usage = ${JSON.stringify(toUsage(usage))} WHERE id = ${turn.lastAssistant.id}`.pipe(
            Effect.orDie,
          );
        }
        for (const [requestId, approvalId] of turn.approvals) {
          live.requests.delete(approvalId);
          turn.approvals.delete(requestId);
          yield* resolveApproval(threadId, approvalId, "denied");
        }
        if (outcome === "interrupted") yield* systemMessage(threadId, turn.id, { type: "marker", kind: "interrupted" });
        if (outcome === "error" && error !== undefined) {
          yield* systemMessage(threadId, turn.id, {
            type: "error",
            kind: error.kind,
            message: error.message,
            retryable: error.retryable,
            ...(error.resetsAt === undefined ? {} : { resetsAt: error.resetsAt }),
          });
        }
        const context =
          live.context.usedTokens !== undefined && live.context.windowTokens !== undefined
            ? { usedTokens: live.context.usedTokens, windowTokens: live.context.windowTokens }
            : undefined;
        yield* threads
          .updateRuntime(threadId, {
            status: outcome === "error" ? "error" : "idle",
            ...(context === undefined ? {} : { contextUsage: context }),
          })
          .pipe(Effect.catch(() => Effect.void));
        if (outcome === "error" && error !== undefined) {
          yield* emit(threadId, "turn.error", { threadId, turnId: turn.id, ...error });
        }
        yield* emit(threadId, "turn.finished", {
          threadId,
          turnId: turn.id,
          outcome,
          ...(usage === undefined ? {} : { usage: toUsage(usage) }),
        });
        const pause: QueuePauseReason | null =
          outcome === "error"
            ? "error"
            : outcome === "interrupted"
              ? "interrupted"
              : approvalPending
                ? "approval"
                : null;
        const manual = pendingCompact.delete(threadId);
        if (!approvalPending && (manual || (outcome === "success" && autoCompactDue(live.context)))) {
          if (pause !== null) yield* pauseQueue(threadId, pause);
          yield* startCompaction(threadId, manual ? "manual" : "auto");
          return;
        }
        if (pause !== null) yield* pauseQueue(threadId, pause);
        else yield* dispatchNext(threadId);
      });

    const openRequest = (threadId: string, live: Live, turn: Turn, request: ProviderRequest) =>
      Effect.gen(function* () {
        const approvalId = randomUUID();
        const kind = request.kind === "question" ? "question" : approvalKind(request.toolName);
        const row: ApprovalRow = {
          id: approvalId,
          thread_id: threadId,
          turn_id: turn.id,
          kind,
          summary:
            kind === "question"
              ? (request.questions?.[0]?.question ?? request.toolName)
              : approvalSummary(request.toolName, request.input, request.title),
          detail: approvalDetail(request.input, request.reason),
          status: "pending",
          tool_name: request.toolName,
          input: JSON.stringify(request.input ?? null),
          questions: request.questions === undefined ? null : JSON.stringify(request.questions),
          answers: null,
          can_remember: request.canRemember ? 1 : 0,
          created_at: yield* nowIso,
          decided_at: null,
        };
        const approval: Approval = toApproval(row);
        yield* commit(
          sql`
            INSERT INTO approvals (id, thread_id, turn_id, kind, summary, detail, status, tool_name, input,
              questions, answers, can_remember, created_at, decided_at)
            VALUES (${row.id}, ${row.thread_id}, ${row.turn_id}, ${row.kind}, ${row.summary}, ${row.detail},
              ${row.status}, ${row.tool_name}, ${row.input}, ${row.questions}, ${row.answers}, ${row.can_remember},
              ${row.created_at}, ${row.decided_at})
          `.pipe(Effect.orDie),
          () => [{ type: "approval.requested", aggregateId: threadId, payload: { threadId, approval } }],
        );
        turn.approvals.set(request.requestId, approvalId);
        live.requests.set(approvalId, request.requestId);
        yield* appendPart(threadId, turn, { type: "approval", approvalId });
        yield* setStatus(threadId, "waiting");
      });

    const handle = (threadId: string, live: Live, event: ProviderEvent) =>
      Effect.gen(function* () {
        if (lives.get(threadId) !== live) return;
        const turn = live.turn;
        switch (event.type) {
          case "session.started": {
            if (live.sessionId === event.sessionId) return;
            live.sessionId = event.sessionId;
            yield* threads
              .updateRuntime(threadId, { providerSessionId: event.sessionId })
              .pipe(Effect.catch(() => Effect.void));
            return;
          }
          case "content.started": {
            if (turn === null) return;
            const ref = yield* appendPart(threadId, turn, { type: event.kind, text: "" });
            turn.items.set(event.itemId, ref);
            return;
          }
          case "content.delta": {
            const ref = turn?.items.get(event.itemId);
            if (ref === undefined) return;
            const part = ref.message.parts[ref.index];
            if (part?.type !== "text" && part?.type !== "thinking") return;
            ref.message.parts[ref.index] = { ...part, text: part.text + event.text };
            yield* bus.publishEphemeral("message.delta", {
              threadId,
              messageId: ref.message.id,
              partIndex: ref.index,
              textDelta: event.text,
            });
            return;
          }
          case "content.completed": {
            const ref = turn?.items.get(event.itemId);
            if (ref === undefined) return;
            const part = ref.message.parts[ref.index];
            if (part?.type !== "text" && part?.type !== "thinking") return;
            yield* replacePart(threadId, ref, { ...part, text: event.text });
            return;
          }
          case "tool.started": {
            if (turn === null || turn.tools.has(event.callId)) return;
            const startedAt = yield* Clock.currentTimeMillis;
            const ref = yield* appendPart(threadId, turn, {
              type: "toolCall",
              callId: event.callId,
              name: event.name,
              input: event.input,
              status: "running",
            });
            turn.tools.set(event.callId, { ...ref, startedAt });
            return;
          }
          case "tool.input": {
            const tool = turn?.tools.get(event.callId);
            if (tool === undefined) return;
            const part = tool.message.parts[tool.index];
            if (part?.type !== "toolCall") return;
            yield* replacePart(threadId, tool, { ...part, input: event.input });
            return;
          }
          case "tool.completed": {
            const tool = turn?.tools.get(event.callId);
            if (tool === undefined) return;
            const part = tool.message.parts[tool.index];
            if (part?.type !== "toolCall") return;
            const now = yield* Clock.currentTimeMillis;
            yield* replacePart(threadId, tool, {
              ...part,
              status: event.isError ? "error" : "done",
              output: event.output,
              durationMs: now - tool.startedAt,
            });
            return;
          }
          case "request.opened": {
            if (turn === null) {
              // No turn to attach it to: refuse it rather than leave the provider waiting.
              yield* Effect.promise(() => live.session.respond(event.request.requestId, { decision: "deny" }));
              return;
            }
            yield* openRequest(threadId, live, turn, event.request);
            return;
          }
          case "request.closed": {
            const approvalId = turn?.approvals.get(event.requestId);
            if (turn === null || approvalId === undefined) return;
            turn.approvals.delete(event.requestId);
            live.requests.delete(approvalId);
            yield* resolveApproval(threadId, approvalId, "denied");
            if (turn.approvals.size === 0 && !turn.interrupting) yield* setStatus(threadId, "running");
            return;
          }
          case "context.usage": {
            live.context = {
              ...live.context,
              ...(event.usedTokens === undefined ? {} : { usedTokens: event.usedTokens }),
              ...(event.windowTokens === undefined ? {} : { windowTokens: event.windowTokens }),
            };
            return;
          }
          case "turn.completed": {
            yield* finishTurn(threadId, live, event.outcome, event.usage, event.error);
            return;
          }
          case "session.exited": {
            // A released session (archiving) may end after a new one was opened: never drop the new one.
            if (lives.get(threadId) === live) lives.delete(threadId);
            live.session.close();
            if (event.error !== undefined && live.resumed && live.sessionId === undefined) {
              // The saved session could not be resumed: the next message starts a new one.
              yield* threads.updateRuntime(threadId, { providerSessionId: null }).pipe(Effect.catch(() => Effect.void));
            }
            if (turn !== null) {
              if (turn.interrupting) yield* finishTurn(threadId, live, "interrupted", undefined, undefined);
              else yield* finishTurn(threadId, live, "error", undefined, event.error ?? SESSION_ENDED);
            }
            return;
          }
        }
      });

    const consume = (threadId: string, live: Live) =>
      Stream.fromAsyncIterable(live.session.events, (error) => error).pipe(
        Stream.runForEach((event) =>
          withLock(threadId, handle(threadId, live, event)).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("orchestrator.event.failed").pipe(
                Effect.annotateLogs({ threadId, event: event.type, cause: Cause.pretty(cause) }),
              ),
            ),
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logError("orchestrator.session.failed").pipe(
            Effect.annotateLogs({ threadId, cause: Cause.pretty(cause) }),
          ),
        ),
      );

    /** The live session of the thread, opened (or reopened with resume) for its current settings. */
    const ensureSession = (thread: Thread) =>
      Effect.gen(function* () {
        const summary = yield* compactedSummary(thread.id);
        const config = {
          threadId: thread.id,
          cwd: thread.workspace.path,
          model: thread.model,
          ...(thread.effort === undefined ? {} : { effort: thread.effort }),
          permissionMode: thread.permissionMode,
          ...(summary === undefined ? {} : { systemAppend: summarySystemAppend(summary) }),
        };
        const key = JSON.stringify(config);
        const existing = lives.get(thread.id);
        if (existing !== undefined && existing.key === key) return existing;
        if (existing !== undefined) {
          lives.delete(thread.id);
          existing.session.close();
        }
        const resume = thread.providerSessionId;
        const session = yield* Effect.try({
          try: () => adapter.open({ ...config, ...(resume === undefined ? {} : { resumeSessionId: resume }) }),
          catch: (cause) => cause,
        });
        const live: Live = {
          session,
          key,
          resumed: resume !== undefined,
          turn: null,
          requests: new Map(),
          context: thread.contextUsage === undefined ? {} : { ...thread.contextUsage },
          sessionId: undefined,
        };
        lives.set(thread.id, live);
        yield* Effect.forkIn(scope)(consume(thread.id, live));
        return live;
      });

    /** Starts a turn for an already saved user message. Never fails: problems become `turn.error`. */
    const startTurn = (thread: Thread, turnId: string, parts: ReadonlyArray<Part>) =>
      Effect.gen(function* () {
        const opened = yield* Effect.result(ensureSession(thread));
        if (opened._tag === "Failure") {
          const message = opened.failure instanceof Error ? opened.failure.message : String(opened.failure);
          return yield* failTurn(thread.id, turnId, { kind: "other", message, retryable: true });
        }
        const live = opened.success;
        live.turn = {
          id: turnId,
          startedAt: yield* Clock.currentTimeMillis,
          assistant: null,
          lastAssistant: null,
          items: new Map(),
          tools: new Map(),
          approvals: new Map(),
          interrupting: false,
        };
        yield* setStatus(thread.id, "running");
        yield* emit(thread.id, "turn.started", { threadId: thread.id, turnId });
        const input = yield* resolveInput(thread.id, parts);
        live.session.send(input);
      });

    const saveUserMessage = (threadId: string, turnId: string, parts: ReadonlyArray<Part>) =>
      Effect.gen(function* () {
        const message: Message = {
          id: randomUUID(),
          threadId,
          role: "user",
          parts: [...parts],
          createdAt: yield* nowIso,
          turnId,
        };
        yield* insertMessage(message);
        return message;
      });

    /**
     * Steer: the message goes into the running turn. Saved in the turn after the provider took it; the
     * answer goes on in a new assistant message below it. `Busy` when the provider cannot steer now.
     */
    const steerInto = (threadId: string, live: Live, turn: Turn, parts: ReadonlyArray<Part>) =>
      Effect.gen(function* () {
        const steer = live.session.steer;
        if (steer === undefined || turn.interrupting) return yield* Effect.fail(new Busy());
        const input = yield* resolveInput(threadId, parts);
        if (!steer(input)) return yield* Effect.fail(new Busy());
        const message = yield* saveUserMessage(threadId, turn.id, parts);
        turn.assistant = null;
        return message;
      });

    /** Starts a turn with a queue item: it leaves the queue and becomes the user message. */
    const startQueued = (thread: Thread, item: { readonly id: string; readonly parts: ReadonlyArray<Part> }) =>
      Effect.gen(function* () {
        const check = yield* Effect.result(checkProvider);
        yield* deleteQueued(thread.id, item.id);
        const turnId = randomUUID();
        const message = yield* saveUserMessage(thread.id, turnId, item.parts);
        if (check._tag === "Failure") {
          yield* failTurn(
            thread.id,
            turnId,
            check.failure._tag === "ProviderNotLoggedIn" ? NOT_LOGGED_IN : NOT_INSTALLED,
          );
        } else yield* startTurn(thread, turnId, item.parts);
        return message;
      });

    /** With no turn running and the queue not paused, the first item goes as a new turn. Call under the lock. */
    const dispatchNext = (threadId: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (lives.get(threadId)?.turn != null || compacting.has(threadId)) return;
        const state = yield* readQueue(threadId);
        const next = state.queue[0];
        if (state.paused || next === undefined) return;
        const found = yield* Effect.result(threads.find(threadId));
        if (found._tag === "Failure" || found.success.status === "archived") return;
        yield* startQueued(found.success, next);
      });

    /** The summary of the thread's last compaction, if any: every new session starts from it. */
    const compactedSummary = (threadId: string) =>
      Effect.gen(function* () {
        const rows = yield* sql<{ readonly parts: string }>`
          SELECT parts FROM messages
          WHERE thread_id = ${threadId} AND role = 'system' AND parts LIKE '%"compacted"%'
          ORDER BY created_at DESC, rowid DESC LIMIT 1
        `.pipe(Effect.orDie);
        const row = rows[0];
        if (row === undefined) return undefined;
        try {
          const parts = JSON.parse(row.parts) as ReadonlyArray<Part>;
          return lastSummary([{ id: "", threadId, role: "system", parts, createdAt: "" }]);
        } catch {
          return undefined;
        }
      });

    /** The automatic compaction is due: Ajustes allow it and the context reached their percentage. */
    const autoCompactDue = (context: Live["context"]) => {
      if (summarizer === undefined) return false;
      const current = settings?.current() ?? SettingsService.DEFAULT_SETTINGS;
      return shouldAutoCompact(context, current);
    };

    /** Ends a compaction: the flag goes, and the queue goes on. Call under the lock. */
    const endCompaction = (threadId: string) =>
      Effect.gen(function* () {
        compacting.delete(threadId);
        yield* dispatchNext(threadId);
      });

    /**
     * Starts a compaction between turns (call under the lock, with no turn running): tells the UI, and
     * runs the summary in the background. Nothing without a summarizer or an agent session.
     */
    const startCompaction = (threadId: string, trigger: "auto" | "manual"): Effect.Effect<void> =>
      Effect.gen(function* () {
        const found = yield* Effect.result(threads.find(threadId));
        const live = lives.get(threadId);
        const sessionId = live?.sessionId ?? (found._tag === "Success" ? found.success.providerSessionId : undefined);
        if (
          summarizer === undefined ||
          found._tag === "Failure" ||
          found.success.status === "archived" ||
          sessionId === undefined ||
          compacting.has(threadId)
        ) {
          return yield* dispatchNext(threadId);
        }
        const thread = found.success;
        const usedTokens = live?.context.usedTokens ?? thread.contextUsage?.usedTokens;
        const windowTokens = live?.context.windowTokens ?? thread.contextUsage?.windowTokens;
        compacting.add(threadId);
        yield* emit(threadId, "thread.compacting", {
          threadId,
          trigger,
          ...(usedTokens === undefined ? {} : { tokensBefore: usedTokens }),
        });
        const detail = yield* Effect.result(threads.get(threadId));
        const messages = detail._tag === "Success" ? detail.success.messages : [];
        const previousSummary = lastSummary(messages);
        const request = {
          threadId,
          cwd: thread.workspace.path,
          model: thread.model,
          sessionId,
          ...(previousSummary === undefined ? {} : { previousSummary }),
          transcript: buildTranscript(messages),
        };
        yield* Effect.forkIn(scope)(
          Effect.tryPromise({ try: () => summarizer.summarize(request), catch: (cause) => cause }).pipe(
            Effect.result,
            Effect.flatMap((result) =>
              withLock(
                threadId,
                result._tag === "Success"
                  ? finishCompaction(threadId, result.success, usedTokens, windowTokens)
                  : failCompaction(threadId, result.failure),
              ),
            ),
            Effect.catchCause((cause) =>
              Effect.logError("orchestrator.compaction.failed").pipe(
                Effect.annotateLogs({ threadId, cause: Cause.pretty(cause) }),
                Effect.andThen(withLock(threadId, endCompaction(threadId))),
              ),
            ),
          ),
        );
        yield* Effect.logInfo("orchestrator.compaction.started").pipe(Effect.annotateLogs({ threadId, trigger }));
      });

    /** The summary is ready: the agent starts over from it (a new session), and the marker goes in. */
    const finishCompaction = (
      threadId: string,
      result: { readonly summary: string; readonly tokens: number; readonly via: "api" | "provider" },
      tokensBefore: number | undefined,
      windowTokens: number | undefined,
    ) =>
      Effect.gen(function* () {
        const live = lives.get(threadId);
        if (live !== undefined && live.turn === null) {
          lives.delete(threadId);
          live.session.close();
        }
        yield* threads
          .updateRuntime(threadId, {
            providerSessionId: null,
            ...(windowTokens === undefined ? {} : { contextUsage: { usedTokens: result.tokens, windowTokens } }),
          })
          .pipe(Effect.catch(() => Effect.void));
        const messageId = randomUUID();
        yield* insertMessage({
          id: messageId,
          threadId,
          role: "system",
          parts: [
            {
              type: "marker",
              kind: "compacted",
              summary: result.summary,
              ...(tokensBefore === undefined ? {} : { tokensBefore }),
              tokensAfter: result.tokens,
            },
          ],
          createdAt: yield* nowIso,
        });
        yield* emit(threadId, "thread.compacted", {
          threadId,
          messageId,
          ...(tokensBefore === undefined ? {} : { tokensBefore }),
          tokensAfter: result.tokens,
        });
        yield* Effect.logInfo("orchestrator.compaction.done").pipe(
          Effect.annotateLogs({ threadId, via: result.via, tokensBefore, tokensAfter: result.tokens }),
        );
        yield* endCompaction(threadId);
      });

    /** The summary failed: the thread and its session stay as they were. */
    const failCompaction = (threadId: string, cause: unknown) =>
      Effect.gen(function* () {
        const message = cause instanceof Error ? cause.message : String(cause);
        yield* Effect.logWarning("orchestrator.compaction.failed").pipe(Effect.annotateLogs({ threadId, message }));
        yield* emit(threadId, "thread.compactFailed", { threadId, message });
        yield* endCompaction(threadId);
      });

    const compact: OrchestratorShape["compact"] = (threadId) =>
      withLock(
        threadId,
        Effect.gen(function* () {
          const thread = yield* threads.find(threadId);
          if (thread.status === "archived") return yield* Effect.fail(new Busy());
          if (compacting.has(threadId)) return;
          if (lives.get(threadId)?.turn != null) {
            pendingCompact.add(threadId);
            return;
          }
          yield* startCompaction(threadId, "manual");
        }),
      ).pipe(Effect.withSpan("Orchestrator.compact"));

    const send: OrchestratorShape["send"] = (input) =>
      withLock(
        input.threadId,
        Effect.gen(function* () {
          const thread = yield* threads.find(input.threadId);
          if (thread.status === "archived") return yield* Effect.fail(new Busy());
          const live = lives.get(thread.id);
          const busy = live !== undefined && live.turn !== null;
          if (busy || compacting.has(thread.id)) {
            if (input.delivery === "now") {
              // During a compaction there is no turn to steer into.
              if (!busy || live === undefined || live.turn === null) return yield* Effect.fail(new Busy());
              const steered = yield* steerInto(thread.id, live, live.turn, input.parts);
              return { messageId: steered.id, queued: false };
            }
            const queued = { id: randomUUID(), threadId: thread.id, parts: [...input.parts], createdAt: yield* nowIso };
            yield* changeQueue(
              thread.id,
              sql`
                INSERT INTO queued_messages (id, thread_id, parts, created_at, position)
                VALUES (${queued.id}, ${queued.threadId}, ${JSON.stringify(queued.parts)}, ${queued.createdAt},
                  COALESCE((SELECT MAX(position) FROM queued_messages WHERE thread_id = ${queued.threadId}), 0) + 1)
              `.pipe(Effect.orDie, Effect.asVoid),
            );
            return { messageId: queued.id, queued: true };
          }
          yield* checkProvider;
          const turnId = randomUUID();
          const message = yield* saveUserMessage(thread.id, turnId, input.parts);
          yield* startTurn(thread, turnId, input.parts);
          return { messageId: message.id, queued: false };
        }),
      ).pipe(Effect.withSpan("Orchestrator.send"));

    const sendInitial: OrchestratorShape["sendInitial"] = (threadId, parts) =>
      Effect.gen(function* () {
        if (userText(parts).trim() === "" && !parts.some((part) => part.type === "image")) return;
        const turnId = randomUUID();
        const saved = yield* withLock(threadId, saveUserMessage(threadId, turnId, parts));
        yield* Effect.forkIn(scope)(
          withLock(
            threadId,
            Effect.gen(function* () {
              const thread = yield* threads.find(threadId);
              const check = yield* Effect.result(checkProvider);
              if (check._tag === "Failure") {
                return yield* failTurn(
                  threadId,
                  turnId,
                  check.failure._tag === "ProviderNotLoggedIn" ? NOT_LOGGED_IN : NOT_INSTALLED,
                );
              }
              yield* startTurn(thread, turnId, saved.parts);
            }),
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("orchestrator.initial.failed").pipe(
                Effect.annotateLogs({ threadId, cause: Cause.pretty(cause) }),
              ),
            ),
          ),
        );
      }).pipe(Effect.withSpan("Orchestrator.sendInitial"));

    const interrupt: OrchestratorShape["interrupt"] = (threadId) =>
      Effect.gen(function* () {
        const target = yield* withLock(
          threadId,
          Effect.gen(function* () {
            yield* threads.find(threadId);
            const live = lives.get(threadId);
            if (live === undefined || live.turn === null || live.turn.interrupting) return null;
            live.turn.interrupting = true;
            return { live, turnId: live.turn.id };
          }),
        );
        if (target === null) return;
        yield* Effect.promise(() => target.live.session.interrupt());
        // If the provider does not end the turn in time, the session is closed and the turn ends here.
        yield* Effect.forkIn(scope)(
          Effect.sleep(interruptTimeoutMs).pipe(
            Effect.andThen(
              withLock(
                threadId,
                Effect.gen(function* () {
                  const live = target.live;
                  if (lives.get(threadId) !== live || live.turn?.id !== target.turnId) return;
                  lives.delete(threadId);
                  live.session.close();
                  yield* finishTurn(threadId, live, "interrupted", undefined, undefined);
                }),
              ),
            ),
          ),
        );
      }).pipe(Effect.withSpan("Orchestrator.interrupt"));

    const release: OrchestratorShape["release"] = (threadId) =>
      withLock(
        threadId,
        Effect.gen(function* () {
          pendingCompact.delete(threadId);
          const live = lives.get(threadId);
          if (live === undefined) return;
          lives.delete(threadId);
          if (live.turn !== null) {
            live.turn.interrupting = true;
            yield* Effect.promise(() => live.session.interrupt().catch(() => undefined));
          }
          live.session.close();
          yield* finishTurn(threadId, live, "interrupted", undefined, undefined);
        }),
      ).pipe(Effect.withSpan("Orchestrator.release"));

    const decide: OrchestratorShape["decide"] = (input) =>
      Effect.gen(function* () {
        const rows = yield* sql<ApprovalRow>`SELECT * FROM approvals WHERE id = ${input.approvalId}`.pipe(Effect.orDie);
        const row = rows[0];
        if (row === undefined || row.status !== "pending") return yield* Effect.fail(new NotFound());
        const threadId = row.thread_id;
        yield* withLock(
          threadId,
          Effect.gen(function* () {
            const live = lives.get(threadId);
            const requestId = live?.requests.get(input.approvalId);
            if (live === undefined || requestId === undefined) {
              // Its session is gone: the request can no longer be answered.
              yield* resolveApproval(threadId, input.approvalId, "denied");
              return yield* Effect.fail(new NotFound());
            }
            const answered = yield* Effect.promise(() =>
              live.session.respond(requestId, {
                decision: input.decision,
                ...(input.remember === undefined ? {} : { remember: input.remember }),
                ...(input.answers === undefined ? {} : { answers: input.answers }),
              }),
            );
            live.requests.delete(input.approvalId);
            live.turn?.approvals.delete(requestId);
            if (!answered) {
              yield* resolveApproval(threadId, input.approvalId, "denied");
              return yield* Effect.fail(new NotFound());
            }
            yield* resolveApproval(
              threadId,
              input.approvalId,
              input.decision === "approve" ? "approved" : "denied",
              row.kind === "question" && input.decision === "approve" ? (input.answers ?? {}) : undefined,
            );
            if (live.turn !== null && live.turn.approvals.size === 0 && !live.turn.interrupting) {
              yield* setStatus(threadId, "running");
            }
          }),
        );
      }).pipe(Effect.withSpan("Orchestrator.decide"));

    const status: OrchestratorShape["status"] = (refresh = false) => Effect.promise(() => adapter.status({ refresh }));

    const queueList: OrchestratorShape["queueList"] = (threadId) =>
      Effect.gen(function* () {
        yield* threads.find(threadId);
        return yield* readQueue(threadId);
      });

    const queueEdit: OrchestratorShape["queueEdit"] = (input) =>
      withLock(
        input.threadId,
        Effect.gen(function* () {
          yield* findQueued(input.threadId, input.queuedId);
          yield* changeQueue(
            input.threadId,
            sql`UPDATE queued_messages SET parts = ${JSON.stringify(input.parts)} WHERE id = ${input.queuedId}`.pipe(
              Effect.orDie,
              Effect.asVoid,
            ),
          );
        }),
      ).pipe(Effect.withSpan("Orchestrator.queueEdit"));

    const queueRemove: OrchestratorShape["queueRemove"] = (input) =>
      withLock(
        input.threadId,
        Effect.gen(function* () {
          yield* findQueued(input.threadId, input.queuedId);
          yield* deleteQueued(input.threadId, input.queuedId);
        }),
      ).pipe(Effect.withSpan("Orchestrator.queueRemove"));

    const queueReorder: OrchestratorShape["queueReorder"] = (input) =>
      withLock(
        input.threadId,
        Effect.gen(function* () {
          yield* findQueued(input.threadId, input.queuedId);
          const ids = (yield* readQueue(input.threadId)).queue.map((item) => item.id);
          ids.splice(ids.indexOf(input.queuedId), 1);
          const toIndex = Number.isFinite(input.toIndex) ? Math.trunc(input.toIndex) : ids.length;
          ids.splice(Math.min(Math.max(toIndex, 0), ids.length), 0, input.queuedId);
          yield* changeQueue(
            input.threadId,
            Effect.forEach(
              ids,
              (id, index) =>
                sql`UPDATE queued_messages SET position = ${index + 1} WHERE id = ${id}`.pipe(Effect.orDie),
              { discard: true },
            ),
          );
        }),
      ).pipe(Effect.withSpan("Orchestrator.queueReorder"));

    const queuePause: OrchestratorShape["queuePause"] = (threadId) =>
      withLock(
        threadId,
        Effect.gen(function* () {
          yield* threads.find(threadId);
          yield* pauseQueue(threadId, "user");
        }),
      ).pipe(Effect.withSpan("Orchestrator.queuePause"));

    const queueResume: OrchestratorShape["queueResume"] = (threadId) =>
      withLock(
        threadId,
        Effect.gen(function* () {
          yield* threads.find(threadId);
          if ((yield* readQueue(threadId)).paused) {
            yield* changeQueue(
              threadId,
              sql`UPDATE threads SET queue_paused = NULL WHERE id = ${threadId}`.pipe(Effect.orDie, Effect.asVoid),
            );
          }
          yield* dispatchNext(threadId);
        }),
      ).pipe(Effect.withSpan("Orchestrator.queueResume"));

    const queueSendNow: OrchestratorShape["queueSendNow"] = (input) =>
      withLock(
        input.threadId,
        Effect.gen(function* () {
          const item = yield* findQueued(input.threadId, input.queuedId);
          const thread = yield* threads.find(input.threadId);
          if (thread.status === "archived") return yield* Effect.fail(new Busy());
          const live = lives.get(thread.id);
          if (live !== undefined && live.turn !== null) {
            const steered = yield* steerInto(thread.id, live, live.turn, item.parts);
            yield* deleteQueued(thread.id, item.id);
            return { messageId: steered.id, steered: true };
          }
          if (compacting.has(thread.id)) return yield* Effect.fail(new Busy());
          yield* checkProvider;
          const message = yield* startQueued(thread, item);
          return { messageId: message.id, steered: false };
        }),
      ).pipe(Effect.withSpan("Orchestrator.queueSendNow"));

    // Recovery: turns cut by a restart. Their sessions are gone; the thread can resume with a new message.
    const orphanApprovals = yield* sql<{ readonly id: string; readonly thread_id: string }>`
      SELECT id, thread_id FROM approvals WHERE status = 'pending'
    `.pipe(Effect.orDie);
    for (const approval of orphanApprovals) yield* resolveApproval(approval.thread_id, approval.id, "denied");
    const stuck = yield* sql<{ readonly id: string }>`
      SELECT id FROM threads WHERE status IN ('running', 'waiting')
    `.pipe(Effect.orDie);
    for (const { id } of stuck) {
      yield* systemMessage(id, undefined, { type: "marker", kind: "interrupted" });
      yield* setStatus(id, "idle");
      yield* pauseQueue(id, "interrupted");
    }
    if (stuck.length > 0) {
      yield* Effect.logInfo("orchestrator.recovered").pipe(Effect.annotateLogs({ threads: stuck.length }));
    }
    // A queue left running by a server that went down between two turns goes on.
    const waiting = yield* sql<{ readonly id: string }>`
      SELECT id FROM threads
      WHERE status NOT IN ('archived', 'running', 'waiting') AND queue_paused IS NULL
        AND EXISTS (SELECT 1 FROM queued_messages WHERE thread_id = threads.id)
    `.pipe(Effect.orDie);
    if (waiting.length > 0) {
      yield* Effect.forkIn(scope)(
        Effect.forEach(
          waiting,
          ({ id }) =>
            withLock(id, dispatchNext(id)).pipe(
              Effect.catchCause((cause) =>
                Effect.logError("orchestrator.queue.resume.failed").pipe(
                  Effect.annotateLogs({ threadId: id, cause: Cause.pretty(cause) }),
                ),
              ),
            ),
          { discard: true },
        ),
      );
    }

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const live of lives.values()) live.session.close();
        lives.clear();
      }),
    );

    return Orchestrator.of({
      send,
      sendInitial,
      interrupt,
      release,
      decide,
      status,
      queueList,
      queueEdit,
      queueRemove,
      queueReorder,
      queuePause,
      queueResume,
      queueSendNow,
      compact,
      isCompacting: (threadId) => compacting.has(threadId),
    });
  });

/** `Orchestrator` over the database, the event bus, the threads and a `ProviderAdapter`. */
export const layer = (options: OrchestratorOptions = {}) => Layer.effect(Orchestrator, make(options));
