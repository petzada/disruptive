/**
 * Picks the brain driver of a run by `brain.kind`, and is the only place a reserve brain is ever used (spec M2-04:
 * "Só usar reserva configurada e autorizada, nunca trocar para API paga implicitamente"):
 *
 * - the run goes to its own brain first, always;
 * - it moves to the reserve only when the primary failed with a code of `RESERVE_ELIGIBLE_CODES` (no key, a refused
 *   sign-in or key, a plan limit, a model unavailable, a provider down, no driver), before producing anything (no text,
 *   no tool request), the run was not interrupted, and `session.start` carried a `fallback` the owner `authorized`;
 * - a reserve configured but not authorized ends the turn with `reserve_unauthorized`: the owner decides, nothing
 *   switched. No reserve at all keeps the primary's code (an action for the owner, see `ACTION_REQUIRED_CODES`);
 * - the reserve gets the run's messages again, without the primary's resume id, and its `done` carries no resume id:
 *   the session's resume id stays the primary brain's. The reserve's usage carries its own model.
 * - one switch at most: a reserve that fails ends the turn with its code.
 */
import { type Logger, silentLogger } from "../log.ts";
import type { BrainDriver, BrainDrivers, RunInfo, RunIO, ToolSettlement } from "../sessions.ts";
import { BRAIN_CODES, RESERVE_ELIGIBLE_CODES } from "./failures.ts";

interface Routed {
  readonly run: RunInfo;
  readonly io: RunIO;
  readonly messages: { messageId: string; text: string }[];
  driver: BrainDriver | undefined;
  /** Bumped on the switch: calls from the primary after that are ignored. */
  attempt: number;
  onReserve: boolean;
  produced: boolean;
  ended: boolean;
}

export class BrainRouter implements BrainDriver {
  private readonly runs = new Map<string, Routed>();
  private readonly log: Logger;

  constructor(
    private readonly drivers: BrainDrivers,
    opts: { log?: Logger } = {},
  ) {
    this.log = opts.log ?? silentLogger;
  }

  start(run: RunInfo, io: RunIO): void {
    const routed: Routed = {
      run,
      io,
      messages: [],
      driver: undefined,
      attempt: 0,
      onReserve: false,
      produced: false,
      ended: false,
    };
    this.runs.set(run.runId, routed);
    run.signal.addEventListener("abort", () => this.forget(routed), { once: true });
    this.launch(routed, run);
  }

  message(runId: string, messageId: string, text: string): void {
    const routed = this.runs.get(runId);
    if (!routed || routed.ended) return;
    routed.messages.push({ messageId, text });
    routed.driver?.message(runId, messageId, text);
  }

  close(): void {
    for (const driver of new Set(Object.values(this.drivers))) driver?.close?.();
  }

  private launch(routed: Routed, info: RunInfo): void {
    const attempt = routed.attempt;
    const driver = this.drivers[info.brain.kind];
    routed.driver = driver;
    const io = this.wrap(routed, attempt);
    if (!driver) {
      io.failed("brain_unavailable");
      return;
    }
    try {
      driver.start(info, io);
    } catch {
      io.failed("brain_error");
    }
  }

  private wrap(routed: Routed, attempt: number): RunIO {
    const live = () => !routed.ended && routed.attempt === attempt;
    return {
      delta: (text) => {
        if (!live()) return;
        if (text.length > 0) routed.produced = true;
        routed.io.delta(text);
      },
      usage: (model, inputTokens, outputTokens) => {
        if (live()) routed.io.usage(model, inputTokens, outputTokens);
      },
      requestTool: (name, args) => {
        if (!live()) return Promise.resolve<ToolSettlement>({ outcome: "expired" });
        routed.produced = true;
        return routed.io.requestTool(name, args);
      },
      done: (resumeId) => {
        if (!live()) return;
        this.forget(routed);
        // The session's resume id is the primary brain's: the reserve's would be another brain's session.
        routed.io.done(routed.onReserve ? undefined : resumeId);
      },
      failed: (code) => {
        if (!live()) return;
        const next = this.afterFailure(routed, code);
        if (next === "switched") return;
        this.forget(routed);
        routed.io.failed(next);
      },
    };
  }

  /** The code the turn ends with, or `switched` when the reserve took over. */
  private afterFailure(routed: Routed, code: string): string {
    const { run } = routed;
    const fallback = run.fallback;
    if (routed.onReserve || !fallback || routed.produced || run.signal.aborted || !RESERVE_ELIGIBLE_CODES.has(code))
      return code;
    if (fallback.kind === run.brain.kind && fallback.model === run.brain.model) return code;
    if (fallback.authorized !== true) {
      this.log("warn", "reserve brain not authorized; not switching", { runId: run.runId, code });
      return BRAIN_CODES.reserveUnauthorized;
    }
    this.log("info", "switching to the authorized reserve brain", { runId: run.runId, code, kind: fallback.kind });
    routed.attempt++;
    routed.onReserve = true;
    const info: RunInfo = {
      ...(run.git ? { git: run.git } : {}),
      runId: run.runId,
      sessionId: run.sessionId,
      projectId: run.projectId,
      instructions: run.instructions,
      brain: { kind: fallback.kind, model: fallback.model },
      signal: run.signal,
    };
    // Deferred: the primary is still inside its own `failed` call.
    queueMicrotask(() => {
      if (routed.ended) return;
      this.launch(routed, info);
      for (const m of routed.messages) {
        if (routed.ended) return;
        routed.driver?.message(run.runId, m.messageId, m.text);
      }
    });
    return "switched";
  }

  private forget(routed: Routed): void {
    routed.ended = true;
    if (this.runs.get(routed.run.runId) === routed) this.runs.delete(routed.run.runId);
  }
}
