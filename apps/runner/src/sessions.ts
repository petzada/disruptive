/**
 * Runs the server's typed session commands (`session.start`, `message`, `interrupt`, `tool.result`) on the brain
 * drivers of this container. After agentes.chat's `apps/server/runner/handlers.ts` (`RequestRunner`, `HeldTurns`),
 * reduced: runs outlive a dropped socket (the outbox resends what they emit), effects are deduplicated by `runId` and
 * `callId`, and a brain asks for a tool only through `decideTool`, so a tool without a policy never reaches the server.
 *
 * The CLI drivers (Claude Code, ACP, API) arrive with M2-04. Until then a run of a kind without a driver fails at once
 * with `brain_unavailable`: nothing on the host runs on the server's behalf.
 */
import type {
  Brain,
  BrainKind,
  RunnerPayload,
  RunnerSessionType,
  ServerSessionFrame,
  ToolOutcome,
} from "@disruptive/contracts/machine";
import { MAX_TEXT_CHARS } from "@disruptive/contracts/machine";

import { type Logger, silentLogger } from "./log.ts";
import { decideTool, EMPTY_POLICY, type ToolDenial, type ToolPolicy } from "./policy.ts";

/** The part of the connection a session host uses (`RunnerConnection.send`). */
export interface SessionChannel {
  send<T extends RunnerSessionType>(type: T, runId: string, sessionId: string, payload: RunnerPayload<T>): void;
}

export interface RunInfo {
  readonly runId: string;
  readonly sessionId: string;
  readonly projectId: string;
  readonly instructions: string;
  readonly brain: Brain;
  readonly resumeId?: string;
  /** Aborted on `interrupt` or when the runner stops. */
  readonly signal: AbortSignal;
}

export type ToolSettlement =
  | { readonly outcome: ToolOutcome; readonly result?: unknown }
  | { readonly outcome: "blocked"; readonly reason: ToolDenial };

/** What a brain driver may do for its run. Calls after the run ended are ignored. */
export interface RunIO {
  delta(text: string): void;
  usage(model: string, inputTokens: number, outputTokens: number): void;
  /** Blocked by the runner's policy: settles at once and nothing is sent. Otherwise waits for `tool.result`. */
  requestTool(name: string, args: Record<string, unknown>): Promise<ToolSettlement>;
  done(resumeId?: string): void;
  failed(code: string): void;
}

export interface BrainDriver {
  start(run: RunInfo, io: RunIO): void;
  message(runId: string, messageId: string, text: string): void;
}

export type BrainDrivers = Partial<Record<BrainKind, BrainDriver>>;

/** Finished run ids kept to refuse a repeated `session.start` (oldest dropped past this). */
export const FINISHED_RUNS_KEPT = 2_000;

interface ActiveRun {
  readonly info: RunInfo;
  readonly controller: AbortController;
  readonly driver: BrainDriver;
  /** UTF-8 bytes of answer already sent, the next delta's `offset`. */
  sentBytes: number;
  readonly pendingCalls: Map<string, (settlement: ToolSettlement) => void>;
}

export interface SessionHostOptions {
  readonly drivers?: BrainDrivers;
  readonly policy?: ToolPolicy;
  readonly log?: Logger;
  readonly newCallId?: () => string;
}

const encoder = new TextEncoder();

export class SessionHost {
  private channel: SessionChannel | undefined;
  private readonly active = new Map<string, ActiveRun>();
  private readonly finished = new Set<string>();
  private readonly drivers: BrainDrivers;
  private readonly policy: ToolPolicy;
  private readonly log: Logger;

  private readonly newCallId: () => string;

  constructor(opts: SessionHostOptions = {}) {
    this.drivers = opts.drivers ?? {};
    this.policy = opts.policy ?? EMPTY_POLICY;
    this.log = opts.log ?? silentLogger;
    this.newCallId = opts.newCallId ?? (() => crypto.randomUUID());
  }

  attach(channel: SessionChannel): void {
    this.channel = channel;
  }

  get runs(): number {
    return this.active.size;
  }

  /** The handler of in-order session frames from the connection. */
  handle(frame: ServerSessionFrame): void {
    switch (frame.type) {
      case "session.start":
        this.start(frame);
        return;
      case "message": {
        const run = this.active.get(frame.runId);
        if (!run) {
          if (!this.finished.has(frame.runId))
            this.emit(frame.runId, frame.sessionId, "failed", { code: "unknown_run" });
          return;
        }
        if (run.info.sessionId !== frame.sessionId) {
          this.emit(frame.runId, frame.sessionId, "failed", { code: "session_mismatch" });
          return;
        }
        try {
          run.driver.message(frame.runId, frame.payload.messageId, frame.payload.text);
        } catch {
          this.finish(run, "failed", { code: "brain_error" });
        }
        return;
      }
      case "interrupt": {
        const run = this.active.get(frame.runId);
        if (!run || run.info.sessionId !== frame.sessionId) return;
        this.finish(run, "failed", { code: "interrupted" });
        return;
      }
      case "tool.result": {
        const run = this.active.get(frame.runId);
        if (!run || run.info.sessionId !== frame.sessionId) return;
        const settle = run.pendingCalls.get(frame.payload.callId);
        // Unknown or already settled call: the effect happened once already.
        if (!settle) return;
        run.pendingCalls.delete(frame.payload.callId);
        settle(
          frame.payload.outcome === "allowed" && "result" in frame.payload
            ? { outcome: "allowed", result: frame.payload.result }
            : { outcome: frame.payload.outcome },
        );
        return;
      }
    }
  }

  /** Aborts every run (the runner is stopping). Nothing is sent: the server reconciles after it. */
  abortAll(): void {
    for (const run of [...this.active.values()]) this.drop(run, "expired");
  }

  private start(frame: Extract<ServerSessionFrame, { type: "session.start" }>): void {
    const { runId, sessionId, payload } = frame;
    // Same run started again (resent frame or a confused server): one effect only.
    if (this.active.has(runId) || this.finished.has(runId)) return;
    const driver = this.drivers[payload.brain.kind];
    if (!driver) {
      this.remember(runId);
      this.emit(runId, sessionId, "failed", { code: "brain_unavailable" });
      return;
    }
    const controller = new AbortController();
    const info: RunInfo = {
      runId,
      sessionId,
      projectId: payload.projectId,
      instructions: payload.instructions,
      brain: payload.brain,
      ...(payload.resumeId !== undefined ? { resumeId: payload.resumeId } : {}),
      signal: controller.signal,
    };
    const run: ActiveRun = { info, controller, driver, sentBytes: 0, pendingCalls: new Map() };
    this.active.set(runId, run);
    this.log("info", "run started", { runId, kind: payload.brain.kind });
    try {
      driver.start(info, this.io(run));
    } catch {
      this.finish(run, "failed", { code: "brain_error" });
    }
  }

  private io(run: ActiveRun): RunIO {
    const live = () => this.active.get(run.info.runId) === run;
    return {
      delta: (text) => {
        if (!live() || text.length === 0) return;
        for (let i = 0; i < text.length; i += MAX_TEXT_CHARS) {
          const chunk = text.slice(i, i + MAX_TEXT_CHARS);
          if (!this.emitFor(run, "delta", { offset: run.sentBytes, text: chunk })) return;
          run.sentBytes += encoder.encode(chunk).byteLength;
        }
      },
      usage: (model, inputTokens, outputTokens) => {
        if (live()) this.emitFor(run, "usage", { model, inputTokens, outputTokens });
      },
      requestTool: (name, args) => {
        if (!live()) return Promise.resolve({ outcome: "expired" });
        const decision = decideTool(this.policy, name, args);
        if (!decision.allowed) {
          this.log("warn", "tool blocked by runner policy", { runId: run.info.runId, reason: decision.reason });
          return Promise.resolve({ outcome: "blocked", reason: decision.reason });
        }
        const callId = this.newCallId();
        return new Promise<ToolSettlement>((resolve) => {
          run.pendingCalls.set(callId, resolve);
          if (!this.emitFor(run, "tool.request", { callId, name, args })) {
            run.pendingCalls.delete(callId);
            resolve({ outcome: "failed" });
          }
        });
      },
      done: (resumeId) => {
        if (live()) this.finish(run, "done", resumeId !== undefined ? { resumeId } : {});
      },
      failed: (code) => {
        if (live()) this.finish(run, "failed", { code: /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : "brain_error" });
      },
    };
  }

  private finish<T extends "done" | "failed">(run: ActiveRun, type: T, payload: RunnerPayload<T>): void {
    if (this.active.get(run.info.runId) !== run) return;
    this.drop(run, "expired");
    this.emit(run.info.runId, run.info.sessionId, type, payload);
  }

  /** Forgets an active run for good: aborts its driver and settles its pending calls. */
  private drop(run: ActiveRun, pending: "expired" | "failed"): void {
    this.active.delete(run.info.runId);
    this.remember(run.info.runId);
    run.controller.abort();
    for (const settle of run.pendingCalls.values()) settle({ outcome: pending });
    run.pendingCalls.clear();
  }

  private remember(runId: string): void {
    this.finished.add(runId);
    if (this.finished.size > FINISHED_RUNS_KEPT) {
      const oldest = this.finished.values().next().value;
      if (oldest !== undefined) this.finished.delete(oldest);
    }
  }

  /** Sends for an active run; a full backlog fails the run locally (the server reconciles after reconnecting). */
  private emitFor<T extends RunnerSessionType>(run: ActiveRun, type: T, payload: RunnerPayload<T>): boolean {
    if (this.emit(run.info.runId, run.info.sessionId, type, payload)) return true;
    if (this.active.get(run.info.runId) === run) this.drop(run, "failed");
    return false;
  }

  private emit<T extends RunnerSessionType>(
    runId: string,
    sessionId: string,
    type: T,
    payload: RunnerPayload<T>,
  ): boolean {
    if (!this.channel) return false;
    try {
      this.channel.send(type, runId, sessionId, payload);
      return true;
    } catch {
      this.log("error", "could not queue a frame; run dropped", { runId, type });
      return false;
    }
  }
}
