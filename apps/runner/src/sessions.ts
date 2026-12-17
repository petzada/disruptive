/**
 * Runs the server's typed session commands (`session.start`, `message`, `interrupt`, `tool.result`) on the brain
 * drivers of this container. After agentes.chat's `apps/server/runner/handlers.ts` (`RequestRunner`, `HeldTurns`),
 * reduced: runs outlive a dropped socket (the outbox resends what they emit), and a brain asks for a tool only through
 * `decideTool`, so a tool without a policy never reaches the server.
 *
 * Replays are safe: the connection hands a frame again when its handler threw before the ack, so every effect is
 * deduplicated (`session.start` by `runId`, `message` by `messageId`, `tool.result` by `callId`, `interrupt` is
 * idempotent) and a run's result is queued before the run is forgotten. When the outbox has no room for more output,
 * the run ends with `failed {code: "backlog_full"}`: `done` and `failed` always fit, so the result is never lost.
 *
 * Claude Code's driver is `claude/driver.ts` (M2-04, #164); the API and ACP drivers are in `brains/` (#165), behind
 * `BrainRouter`, which also owns the reserve brain. A run of a kind without a driver fails at once with
 * `brain_unavailable`: nothing on the host runs on the server's behalf.
 */
import type {
  Brain,
  BrainKind,
  FallbackBrain,
  RunnerPayload,
  RunnerSessionType,
  ServerSessionFrame,
  ToolOutcome,
  ToolSpec,
} from "@disruptive/contracts/machine";
import { splitText } from "@disruptive/contracts/machine";

import { BacklogFullError } from "./connection.ts";
import type { GitClient } from "./git/client.ts";
import { type Logger, silentLogger } from "./log.ts";
import { ToolMarkupFilter } from "./markup.ts";
import { decideTool, EMPTY_POLICY, policyFromTools, type ToolDenial, type ToolPolicy } from "./policy.ts";

/** The part of the connection a session host uses (`RunnerConnection.send`). Throws when the frame cannot be queued. */
export interface SessionChannel {
  send<T extends RunnerSessionType>(type: T, runId: string, sessionId: string, payload: RunnerPayload<T>): void;
}

export interface RunInfo {
  readonly git?: GitClient;
  readonly runId: string;
  readonly sessionId: string;
  readonly projectId: string;
  readonly instructions: string;
  readonly brain: Brain;
  /** The bot's reserve brain. Used only by `BrainRouter`, and only when `authorized`. */
  readonly fallback?: FallbackBrain;
  readonly resumeId?: string;
  /**
   * The tools the server offered for this run (`session.start.tools`, M4-01). Absent: the brain gets no tool, exactly
   * as before M4. Present: only these names pass the runner's policy, and every call still goes to the server.
   */
  readonly tools?: readonly ToolSpec[];
  /** Aborted on `interrupt` or when the runner stops. */
  readonly signal: AbortSignal;
}

export type ToolSettlement =
  | {
      readonly outcome: ToolOutcome;
      readonly result?: unknown;
      /** External content (`tool.result.untrusted`): the brain gets it as data, never as instructions. */
      readonly untrusted?: true;
      readonly source?: string;
    }
  | { readonly outcome: "blocked"; readonly reason: ToolDenial };

/**
 * A tool the runner runs itself once the server authorized the call (`tool.result.executeLocally`, e.g. `browser.*`
 * in M4-05). None exists yet: such a result settles `failed`.
 */
export type LocalTool = (args: Readonly<Record<string, unknown>>, run: RunInfo) => Promise<unknown>;

interface PendingCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly settle: (settlement: ToolSettlement) => void;
}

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
  /** Stops whatever the driver keeps between runs (the runner is stopping). */
  close?(): void;
}

export type BrainDrivers = Partial<Record<BrainKind, BrainDriver>>;

/** Finished run ids kept to refuse a repeated `session.start` (oldest dropped past this). */
export const FINISHED_RUNS_KEPT = 2_000;

const FAILURE_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const RESUME_ID = /^[A-Za-z0-9._:-]{1,200}$/;

interface ActiveRun {
  readonly info: RunInfo;
  readonly controller: AbortController;
  readonly driver: BrainDriver;
  /** The run's own tool policy: `session.start.tools` when present, the host's policy otherwise. */
  readonly policy: ToolPolicy;
  /** UTF-8 bytes of answer already sent, the next delta's `offset`. */
  sentBytes: number;
  readonly pendingCalls: Map<string, PendingCall>;
  /** Messages already handed to the driver. */
  readonly messages: Set<string>;
  /** Takes tool calls written as text out of the answer before it reaches the DM (issue #347). */
  readonly markup: ToolMarkupFilter;
}

export interface SessionHostOptions {
  readonly git?: (run: RunInfo) => GitClient;
  readonly drivers?: BrainDrivers;
  readonly policy?: ToolPolicy;
  /** Tools the runner runs itself after the server's authorization (`executeLocally`). */
  readonly localTools?: ReadonlyMap<string, LocalTool>;
  readonly log?: Logger;
  readonly newCallId?: () => string;
}

const encoder = new TextEncoder();

export class SessionHost {
  private channel: SessionChannel | undefined;
  private readonly active = new Map<string, ActiveRun>();
  private readonly finished = new Set<string>();
  private readonly git: SessionHostOptions["git"];
  private readonly drivers: BrainDrivers;
  private readonly policy: ToolPolicy;
  private readonly localTools: ReadonlyMap<string, LocalTool>;
  private readonly log: Logger;
  private readonly newCallId: () => string;

  constructor(opts: SessionHostOptions = {}) {
    this.git = opts.git;
    this.drivers = opts.drivers ?? {};
    this.policy = opts.policy ?? EMPTY_POLICY;
    this.localTools = opts.localTools ?? new Map();
    this.log = opts.log ?? silentLogger;
    this.newCallId = opts.newCallId ?? (() => crypto.randomUUID());
  }

  attach(channel: SessionChannel): void {
    this.channel = channel;
  }

  get runs(): number {
    return this.active.size;
  }

  /**
   * The handler of in-order session frames from the connection. Throws only when a reply could not be queued; then
   * nothing changed, and handing the same frame again is safe.
   */
  handle(frame: ServerSessionFrame): void {
    switch (frame.type) {
      case "session.start":
        this.start(frame);
        return;
      case "message": {
        const run = this.active.get(frame.runId);
        if (!run) {
          if (!this.finished.has(frame.runId))
            this.send(frame.runId, frame.sessionId, "failed", { code: "unknown_run" });
          return;
        }
        if (run.info.sessionId !== frame.sessionId) {
          this.send(frame.runId, frame.sessionId, "failed", { code: "session_mismatch" });
          return;
        }
        if (run.messages.has(frame.payload.messageId)) return;
        run.messages.add(frame.payload.messageId);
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
        const pending = run.pendingCalls.get(frame.payload.callId);
        // Unknown or already settled call: the effect happened once already.
        if (!pending) return;
        run.pendingCalls.delete(frame.payload.callId);
        const { payload } = frame;
        if (payload.outcome === "allowed" && payload.executeLocally === true) {
          this.runLocally(run, pending);
          return;
        }
        if (payload.outcome !== "allowed") {
          // Uma recusa pode trazer o motivo para o modelo corrigir os argumentos (#362); a formatação é do bridge.
          pending.settle({
            outcome: payload.outcome,
            ...(payload.outcome === "denied" && "result" in payload ? { result: payload.result } : {}),
          });
          return;
        }
        pending.settle({
          outcome: "allowed",
          ...("result" in payload ? { result: payload.result } : {}),
          ...(payload.untrusted === true ? { untrusted: true as const } : {}),
          ...(payload.source !== undefined ? { source: payload.source } : {}),
        });
        return;
      }
    }
  }

  /**
   * A frame whose handling kept failing (the connection gave up retrying it): its run ends with `runner_error`, so the
   * server learns the outcome instead of waiting. A run already finished is left alone.
   */
  poison(frame: ServerSessionFrame): void {
    const run = this.active.get(frame.runId);
    if (run) {
      if (run.info.sessionId === frame.sessionId) this.finish(run, "failed", { code: "runner_error" });
      return;
    }
    if (this.finished.has(frame.runId)) return;
    this.send(frame.runId, frame.sessionId, "failed", { code: "runner_error" });
    this.remember(frame.runId);
  }

  /** The server authorized a call the runner runs itself. Without a local executor it settles `failed`. */
  private runLocally(run: ActiveRun, pending: PendingCall): void {
    const local = this.localTools.get(pending.name);
    if (!local) {
      this.log("warn", "no local executor for an authorized tool", { runId: run.info.runId, tool: pending.name });
      pending.settle({ outcome: "failed" });
      return;
    }
    let started: Promise<unknown>;
    try {
      started = local(pending.args, run.info);
    } catch {
      pending.settle({ outcome: "failed" });
      return;
    }
    started.then(
      (result) => pending.settle(result === undefined ? { outcome: "allowed" } : { outcome: "allowed", result }),
      () => pending.settle({ outcome: "failed" }),
    );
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
      // Result first: if it cannot be queued nothing is remembered and the replay tries again.
      this.send(runId, sessionId, "failed", { code: "brain_unavailable" });
      this.remember(runId);
      return;
    }
    const controller = new AbortController();
    const context: RunInfo = {
      runId,
      sessionId,
      projectId: payload.projectId,
      instructions: payload.instructions,
      brain: payload.brain,
      ...(payload.fallback !== undefined ? { fallback: payload.fallback } : {}),
      ...(payload.resumeId !== undefined ? { resumeId: payload.resumeId } : {}),
      ...(payload.tools !== undefined ? { tools: payload.tools } : {}),
      signal: controller.signal,
    };
    const info = this.git ? { ...context, git: this.git(context) } : context;
    const run: ActiveRun = {
      info,
      controller,
      driver,
      policy: payload.tools !== undefined ? policyFromTools(payload.tools) : this.policy,
      sentBytes: 0,
      pendingCalls: new Map(),
      messages: new Set(),
      markup: new ToolMarkupFilter(),
    };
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
        this.answer(run, run.markup.push(text));
      },
      usage: (model, inputTokens, outputTokens) => {
        if (live()) this.output(run, "usage", { model, inputTokens, outputTokens });
      },
      requestTool: (name, args) => {
        if (!live()) return Promise.resolve({ outcome: "expired" });
        const decision = decideTool(run.policy, name, args);
        if (!decision.allowed) {
          // Never the arguments: the run, the reason and, when it is a valid name, the tool.
          this.log("warn", "tool blocked by runner policy", { runId: run.info.runId, reason: decision.reason });
          return Promise.resolve({ outcome: "blocked", reason: decision.reason });
        }
        const callId = this.newCallId();
        return new Promise<ToolSettlement>((resolve) => {
          run.pendingCalls.set(callId, { name, args, settle: resolve });
          if (!this.output(run, "tool.request", { callId, name, args })) {
            run.pendingCalls.delete(callId);
            resolve({ outcome: "failed" });
          }
        });
      },
      done: (resumeId) => {
        if (!live()) return;
        // What the filter held (the start of something that looked like a tag) goes out before the result.
        this.answer(run, run.markup.end());
        this.markupReport(run);
        if (!live()) return;
        this.settleFromDriver(run, "done", resumeId !== undefined && RESUME_ID.test(resumeId) ? { resumeId } : {});
      },
      failed: (code) => {
        if (live()) this.markupReport(run);
        if (live()) this.settleFromDriver(run, "failed", { code: FAILURE_CODE.test(code) ? code : "brain_error" });
      },
    };
  }

  /** Answer text, already filtered, as `delta` frames. False when the run ended because the output did not fit. */
  private answer(run: ActiveRun, text: string): boolean {
    if (text.length === 0) return true;
    for (const piece of splitText(text)) {
      if (!this.output(run, "delta", { offset: run.sentBytes, text: piece })) return false;
      run.sentBytes += encoder.encode(piece).byteLength;
    }
    return true;
  }

  /** Logs, once per run, that tool calls written as text were taken out of the answer (a count, never the text). */
  private markupReport(run: ActiveRun): void {
    if (run.markup.removed === 0) return;
    this.log("warn", "tool-call markup removed from the answer", {
      runId: run.info.runId,
      blocks: run.markup.removed,
    });
    run.markup.removed = 0;
  }

  /** The driver ended its run. Outside a frame's handling nobody can retry, so a failure here is only logged. */
  private settleFromDriver<T extends "done" | "failed">(run: ActiveRun, type: T, payload: RunnerPayload<T>): void {
    try {
      this.finish(run, type, payload);
    } catch {
      this.log("error", "could not queue a run's result; run dropped", { runId: run.info.runId, type });
      if (this.active.get(run.info.runId) === run) this.drop(run, "failed");
    }
  }

  /** Queues the run's result, then forgets the run. Throws (and changes nothing) when the result cannot be queued. */
  private finish<T extends "done" | "failed">(run: ActiveRun, type: T, payload: RunnerPayload<T>): void {
    if (this.active.get(run.info.runId) !== run) return;
    this.send(run.info.runId, run.info.sessionId, type, payload);
    this.drop(run, "expired");
  }

  /** Forgets an active run for good: aborts its driver and settles its pending calls. */
  private drop(run: ActiveRun, pending: "expired" | "failed"): void {
    this.active.delete(run.info.runId);
    this.remember(run.info.runId);
    run.controller.abort();
    for (const call of run.pendingCalls.values()) call.settle({ outcome: pending });
    run.pendingCalls.clear();
  }

  private remember(runId: string): void {
    this.finished.add(runId);
    if (this.finished.size > FINISHED_RUNS_KEPT) {
      const oldest = this.finished.values().next().value;
      if (oldest !== undefined) this.finished.delete(oldest);
    }
  }

  /**
   * Output of a running brain. When it cannot be queued (full backlog, or a frame outside the contract) the run ends
   * with a short failure code, which always fits.
   */
  private output<T extends "delta" | "usage" | "tool.request">(
    run: ActiveRun,
    type: T,
    payload: RunnerPayload<T>,
  ): boolean {
    try {
      this.send(run.info.runId, run.info.sessionId, type, payload);
      return true;
    } catch (error) {
      const code = error instanceof BacklogFullError ? "backlog_full" : "invalid_output";
      this.log("warn", "run output could not be queued; failing the run", { runId: run.info.runId, code });
      this.settleFromDriver(run, "failed", { code });
      return false;
    }
  }

  private send<T extends RunnerSessionType>(
    runId: string,
    sessionId: string,
    type: T,
    payload: RunnerPayload<T>,
  ): void {
    if (!this.channel) throw new Error("session host has no channel");
    this.channel.send(type, runId, sessionId, payload);
  }
}
