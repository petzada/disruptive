/**
 * The three judges on every turn a bot ends (spec M2-04 §Ligar os três juízes). Composes with `SessionCoordinator`
 * through its public `startTurn`, `subscribe` and `interrupt`, and holds only memory: a request's count of automatic
 * continuations lives while the request does.
 *
 * - `start` begins an owner's request (`requestId`: the request the events are about) with its first turn.
 * - Each `done` of a request's current run is judged: continuation, question and wording, together, within one wait.
 *   The decision (`decide.ts`) is announced to `subscribe`rs with the request, the run and the rule. A `continue` starts
 *   the request's next turn in the same session with `CONTINUE_NUDGE`, at most `MAX_CONTINUATIONS` times.
 * - `interrupt` marks the request: whatever comes back, it never goes on (checked again after the judges answer).
 * - A judge that fails, times out or answers outside its options leaves the request waiting for the owner.
 *
 * Nothing here reaches tools or approvals: the judges get text and give labels, and the next turn is an ordinary
 * `startTurn`, whose tool requests the channel still denies (M2-07). The wording judge sends nothing: its flags go out
 * with the decision only.
 */
import type { Admission } from "../../machine/channel.ts";
import type { MachineLogger } from "../../machine/supervisor.ts";
import type { SessionCoordinator, TurnEvent, TurnRequest, TurnStart } from "../coordinator.ts";
import { CONTINUE_NUDGE, decideTurnEnd, type Judgments, type TurnDecision } from "./decide.ts";
import { askWithin, JUDGE_TIMEOUT_MS, type JudgeEvaluator } from "./evaluator.ts";
import { type Ask, continuationVerdict, questionVerdict, wordingVerdict } from "./verdicts.ts";

/** An owner's request and its first turn. */
export type JudgedTurnRequest = TurnRequest & { readonly requestId: string };

export type JudgedStart = TurnStart | { readonly ok: false; readonly reason: "request_active" };

export interface TurnJudgedEvent extends TurnDecision {
  readonly type: "turn.judged";
  readonly workspaceId: string;
  readonly botId: string;
  readonly conversationId: string;
  readonly requestId: string;
  /** The run whose end was judged. */
  readonly runId: string;
  /** Automatic continuations of the request so far, this one included. */
  readonly continuations: number;
  /** `continue` only: the run that goes on. */
  readonly nextRunId?: string;
}

type Coordinator = Pick<SessionCoordinator, "startTurn" | "subscribe" | "interrupt">;

interface RequestState {
  readonly base: Omit<JudgedTurnRequest, "runId" | "messageId" | "text">;
  /** The owner's words: every turn of the request is judged against them. */
  readonly text: string;
  continuations: number;
  interrupted: boolean;
  runId: string;
}

interface RunState {
  readonly requestId: string;
  reply: string;
}

/** The reply kept per run for the judges: its end is what they read (`cutTextEnd`). */
const MAX_REPLY_CHARS = 64 * 1024;

export class TurnJudges {
  private readonly requests = new Map<string, RequestState>();
  private readonly runs = new Map<string, RunState>();
  private readonly listeners = new Set<(event: TurnJudgedEvent) => void>();
  private readonly ask: Ask;
  private readonly newId: () => string;
  private readonly log: MachineLogger;
  private readonly unsubscribe: () => void;
  private pending: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly coordinator: Coordinator,
    private readonly evaluator: JudgeEvaluator,
    opts: { timeoutMs?: number; newId?: () => string; log?: MachineLogger } = {},
  ) {
    const timeoutMs = opts.timeoutMs ?? JUDGE_TIMEOUT_MS;
    this.ask = (evaluator, request) => askWithin(evaluator, request, timeoutMs);
    this.newId = opts.newId ?? (() => crypto.randomUUID());
    this.log = opts.log ?? (() => {});
    this.unsubscribe = coordinator.subscribe((event) => this.onEvent(event));
  }

  subscribe(listener: (event: TurnJudgedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(req: JudgedTurnRequest): Promise<JudgedStart> {
    const active = this.requests.get(req.requestId);
    if (active && active.runId !== req.runId) return { ok: false, reason: "request_active" };
    if (!active) {
      const { runId: _r, messageId: _m, text, ...base } = req;
      this.requests.set(req.requestId, { base, text, continuations: 0, interrupted: false, runId: req.runId });
      this.runs.set(req.runId, { requestId: req.requestId, reply: "" });
    }
    let started: TurnStart;
    try {
      started = await this.coordinator.startTurn(stripRequestId(req));
    } catch (error) {
      if (!active) this.forget(req.requestId);
      throw error;
    }
    if (!started.ok && !active) this.forget(req.requestId);
    return started;
  }

  /** The owner stopped the request: it never goes on. Idempotent; an unknown request is a no-op. */
  interrupt(requestId: string): Admission {
    const request = this.requests.get(requestId);
    if (!request) return { ok: true, duplicate: true };
    request.interrupted = true;
    return this.coordinator.interrupt(request.runId);
  }

  /** Resolves when the judgments of the turn ends seen so far are done (tests, shutdown). */
  async settled(): Promise<void> {
    let seen: Promise<unknown> | undefined;
    while (seen !== this.pending) {
      seen = this.pending;
      await seen;
    }
  }

  dispose(): void {
    this.unsubscribe();
    this.listeners.clear();
  }

  private onEvent(event: TurnEvent): void {
    const run = this.runs.get(event.runId);
    if (!run) return;
    const request = this.requests.get(run.requestId);
    if (
      !request ||
      request.runId !== event.runId ||
      request.base.botId !== event.botId ||
      request.base.workspaceId !== event.workspaceId
    )
      return;
    switch (event.type) {
      case "delta":
        run.reply = (run.reply + event.text).slice(-MAX_REPLY_CHARS);
        return;
      case "usage":
        return;
      case "done":
        this.runs.delete(event.runId);
        this.track(this.conclude(run.requestId, event.runId, run.reply));
        return;
      case "failed":
      case "lost":
        this.runs.delete(event.runId);
        this.finish(request, event.runId, {
          outcome: request.interrupted ? "stopped" : "awaiting_owner",
          rule: request.interrupted ? "interrupted" : "run_failed",
          wording: [],
        });
        return;
    }
  }

  private async conclude(requestId: string, runId: string, reply: string): Promise<void> {
    const request = this.requests.get(requestId);
    if (!request) return;
    const judgments = request.interrupted ? null : await this.judge(request.text, reply);
    // The owner may have stopped it while the judges read: that wins.
    const decision = decideTurnEnd({
      interrupted: request.interrupted,
      continuations: request.continuations,
      judgments,
    });
    if (decision.outcome !== "continue") {
      this.finish(request, runId, decision);
      return;
    }
    request.continuations += 1;
    const next = { runId: this.newId(), messageId: this.newId() };
    request.runId = next.runId;
    this.runs.set(next.runId, { requestId, reply: "" });
    this.emit(request, runId, decision, next.runId);
    const started = await this.coordinator
      .startTurn({ ...request.base, ...next, text: CONTINUE_NUDGE })
      .catch((error: unknown) => {
        this.log("error", "continuation start failed", { error: errorName(error) });
        return { ok: false } as const;
      });
    if (!started.ok) {
      this.runs.delete(next.runId);
      this.finish(request, next.runId, {
        outcome: request.interrupted ? "stopped" : "awaiting_owner",
        rule: request.interrupted ? "interrupted" : "run_failed",
        wording: [],
      });
      return;
    }
    // The owner stopped the request while the run was starting: the coordinator did not know the run yet, so that
    // interrupt was a no-op. Stop it now; its `done` or `failed` ends the request as `interrupted`, once.
    if (request.interrupted && this.requests.get(requestId) === request) {
      const stopped = this.coordinator.interrupt(next.runId);
      if (!stopped.ok) {
        this.runs.delete(next.runId);
        this.finish(request, next.runId, { outcome: "stopped", rule: "interrupted", wording: [] });
      }
    }
  }

  /** The three judgments of one turn end. Any failure makes the whole judgment fail: the request waits. */
  private async judge(text: string, reply: string): Promise<Judgments> {
    const turn = { request: text, reply };
    try {
      const [continuation, question, wording] = await Promise.all([
        continuationVerdict(this.ask, this.evaluator, turn),
        questionVerdict(this.ask, this.evaluator, turn),
        wordingVerdict(this.ask, this.evaluator, turn),
      ]);
      return { ok: true, continuation, question, wording };
    } catch (error) {
      this.log("warn", "turn judge failed", { judge: this.evaluator.name, error: errorName(error) });
      return { ok: false };
    }
  }

  private finish(request: RequestState, runId: string, decision: TurnDecision): void {
    this.forget(request.base.requestId);
    this.emit(request, runId, decision);
  }

  private forget(requestId: string): void {
    const request = this.requests.get(requestId);
    if (!request) return;
    this.requests.delete(requestId);
    this.runs.delete(request.runId);
  }

  private emit(request: RequestState, runId: string, decision: TurnDecision, nextRunId?: string): void {
    const event: TurnJudgedEvent = {
      type: "turn.judged",
      workspaceId: request.base.workspaceId,
      botId: request.base.botId,
      conversationId: request.base.conversationId,
      requestId: request.base.requestId,
      runId,
      continuations: request.continuations,
      ...decision,
      ...(nextRunId !== undefined ? { nextRunId } : {}),
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        this.log("error", "turn judged listener failed", { rule: decision.rule });
      }
    }
  }

  private track(work: Promise<void>): void {
    const guarded = work.catch((error: unknown) =>
      this.log("error", "turn judging failed", { error: errorName(error) }),
    );
    this.pending = Promise.all([this.pending, guarded]);
  }
}

function stripRequestId(req: JudgedTurnRequest): TurnRequest {
  const { requestId: _, ...turn } = req;
  return turn;
}

/** Only the error's class: never its message, which may carry the reply's words. */
const errorName = (error: unknown) => (error instanceof Error ? error.name : typeof error);
