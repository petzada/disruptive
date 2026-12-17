/**
 * Typed session commands from the bots-server to each bot's runner, over the machine socket (docs/contracts/bots-rpc.md
 * §Canal de máquina; spec M2-04). This is the server half of the reliable stream the runner already speaks:
 *
 * - Commands are only the contract's four: `session.start`, `message`, `interrupt` and `tool.result`. There is no
 *   generic host command or exec. Each is validated against the contract before it is queued, so a frame the runner
 *   would refuse never enters the outbox.
 * - One outbox per bot instance, `seq` from 1. A frame stays there until the runner's cumulative `ack` covers it and is
 *   sent again after a reconnect of the same instance, from the `lastAck` of its `hello`. An `ack` beyond what was sent
 *   is a protocol error (the socket closes).
 * - Effects are deduplicated: a run starts once (`runId`), a message goes once per run (`messageId`), an interrupt once
 *   per run, a tool result once per call (`callId`). Runner frames for a run the server never started for this bot, or
 *   after the run's result, are dropped (and acknowledged: the runner must not resend them).
 * - A new instance of the bot (container replaced, runner restarted: its state is gone) or a retired one (stopped,
 *   revoked) never gets the old frames: its runs end with a `lost` event, so the caller fails them instead of running
 *   them twice. Reconciling first, resuming after (contract: "Após perda de estado reconciliar com o servidor").
 * - Tools go through `decideTool` (M2-07 gateway, `apps/bots-server/src/tools/gateway.ts`). Without a gateway,
 *   `denyAllTools` denies every `tool.request`. Returning `undefined` (synchronously or from a promise) holds the
 *   call in `state.calls` without sending `tool.result`, which is the hook for "aguarda decisão" (#174/#175).
 */

import { effectiveBotModel } from "../../../../packages/contracts/src/bots/models.ts";
import {
  type BrowserRunnerFrame,
  type BrowserServerFrame,
  decodeServerFrame,
  encodeFrame,
  isBrowserServerFrame,
  isServerSessionFrame,
  MACHINE_PROTOCOL_VERSION,
  type RunnerSessionFrame,
  type ServerSessionFrame,
  type ToolOutcome,
  type ToolSpec,
} from "./contracts.ts";
import type { MachineLogger } from "./supervisor.ts";

/** Most frames waiting for a bot's ack. Past it a command is refused with `backlog_full`. */
export const MAX_SERVER_UNACKED = 10_000;
/** Finished run ids kept per bot to refuse a repeated start or a late frame. */
export const FINISHED_RUNS_KEPT = 2_000;

type Brain = Extract<ServerSessionFrame, { type: "session.start" }>["payload"]["brain"];
type Fallback = NonNullable<Extract<ServerSessionFrame, { type: "session.start" }>["payload"]["fallback"]>;

export interface StartRun {
  readonly runId: string;
  readonly sessionId: string;
  readonly projectId: string;
  readonly instructions: string;
  readonly brain: Brain;
  readonly fallback?: Fallback;
  readonly resumeId?: string;
  /** Ferramentas oferecidas ao cérebro do turno (calculadas pelo gateway). Ausente ou vazia: nenhuma. */
  readonly tools?: readonly ToolSpec[];
}

export type Admission =
  | { readonly ok: true; readonly duplicate: boolean }
  | {
      readonly ok: false;
      readonly reason: "offline" | "backlog_full" | "unknown_run" | "finished" | "session_mismatch" | "invalid";
    };

/** What the runner reported for a run, after deduplication. `lost`: the runner that held it is gone. */
export type ChannelEvent =
  | {
      readonly type: "delta";
      readonly botId: string;
      readonly runId: string;
      readonly sessionId: string;
      readonly offset: number;
      readonly text: string;
    }
  | {
      readonly type: "usage";
      readonly botId: string;
      readonly runId: string;
      readonly sessionId: string;
      readonly frameId: string;
      readonly seq: number;
      readonly model: string;
      readonly inputTokens: number;
      readonly outputTokens: number;
    }
  | {
      readonly type: "done";
      readonly botId: string;
      readonly runId: string;
      readonly sessionId: string;
      readonly resumeId?: string;
    }
  | {
      readonly type: "failed";
      readonly botId: string;
      readonly runId: string;
      readonly sessionId: string;
      readonly code: string;
    }
  | { readonly type: "lost"; readonly botId: string; readonly runId: string; readonly sessionId: string };

export interface ToolDeciderResult {
  readonly outcome: ToolOutcome;
  readonly result?: unknown;
  /** Só com `allowed`: conteúdo externo, entregue ao cérebro como dado. */
  readonly untrusted?: true;
  readonly source?: string;
  /** Só com `allowed`: o runner executa a ferramenta já autorizada. */
  readonly executeLocally?: true;
}

/** Marcações extras de um `tool.result` permitido (todas opcionais e aditivas no protocolo). */
export type ToolResultFlags = Pick<ToolDeciderResult, "untrusted" | "source" | "executeLocally">;

/**
 * How the server settles a runner's `tool.request`.
 *
 * Returning `undefined` (directly or via a resolved Promise) leaves the call held in `state.calls` without sending
 * `tool.result` yet — this is the hook for "aguarda decisão" used by the M2-07 tool gateway (#174) and settled later
 * via `MachineChannel.toolResult(...)` when the owner decides (#175). If an async decider rejects, the channel fails
 * closed and replies with `outcome: "denied"`.
 */
export type ToolDecider = (call: {
  botId: string;
  runId: string;
  sessionId: string;
  callId: string;
  name: string;
  args: Record<string, unknown>;
}) => ToolDeciderResult | undefined | Promise<ToolDeciderResult | undefined>;

export const denyAllTools: ToolDecider = () => ({ outcome: "denied" });

/** A browser control frame to a runner (M4-05), without `v` and `id` (the channel fills them). */
export type BrowserCommand = BrowserServerFrame extends infer F
  ? F extends BrowserServerFrame
    ? Omit<F, "v" | "id">
    : never
  : never;

interface RunState {
  readonly sessionId: string;
  readonly messages: Set<string>;
  /** Tool calls waiting for the server's result. */
  readonly calls: Set<string>;
  /** Every call id the runner asked for in this run: one decision per call. */
  readonly requested: Set<string>;
  interrupted: boolean;
  /** Next byte offset of the answer: a delta must continue it. */
  offset: number;
}

interface BotStream {
  readonly botId: string;
  instanceId: string;
  nextSeq: number;
  readonly outbox: ServerSessionFrame[];
  /** Runner's cumulative ack of this stream. */
  acked: number;
  send: ((frame: ServerSessionFrame) => void) | undefined;
  /** Sender of browser control frames on the live socket (not queued: control frames are not replayed). */
  control: ((frame: BrowserServerFrame) => void) | undefined;
  readonly runs: Map<string, RunState>;
  readonly finished: Set<string>;
}

export interface MachineChannelOptions {
  readonly log?: MachineLogger;
  readonly decideTool?: ToolDecider;
  readonly newId?: () => string;
  readonly maxUnacked?: number;
}

export class MachineChannel {
  private readonly bots = new Map<string, BotStream>();
  private readonly byInstance = new Map<string, string>();
  private readonly listeners = new Set<(event: ChannelEvent) => void>();
  private readonly controlListeners = new Set<(botId: string, frame: BrowserRunnerFrame) => void>();
  private readonly goneListeners = new Set<(botId: string) => void>();
  private readonly log: MachineLogger;
  private readonly decideTool: ToolDecider;
  private readonly newId: () => string;

  constructor(private readonly opts: MachineChannelOptions = {}) {
    this.log = opts.log ?? (() => {});
    this.decideTool = opts.decideTool ?? denyAllTools;
    this.newId = opts.newId ?? (() => crypto.randomUUID());
  }

  /** Receives every run event, in the order the runner sent them. Returns the unsubscribe. */
  subscribe(listener: (event: ChannelEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Whether the bot has a runner instance this channel can queue commands for (connected now or reconnecting). */
  available(botId: string): boolean {
    return this.bots.has(botId.toLowerCase());
  }

  /** Reservar espaço para o par session.start + message antes de retirar da fila. */
  canStartTurn(botId: string): boolean {
    const bot = this.bots.get(botId.toLowerCase());
    return !!bot && bot.outbox.length + 2 <= (this.opts.maxUnacked ?? MAX_SERVER_UNACKED);
  }

  private readonly readyListeners = new Set<(botId: string) => void>();

  onAvailable(listener: (botId: string) => void): () => void {
    this.readyListeners.add(listener);
    return () => this.readyListeners.delete(listener);
  }

  /**
   * Browser control frames of the runners (M4-05), with the bot of the authenticated instance. Listeners must not
   * throw; a throwing one is ignored. Returns the unsubscribe.
   */
  onControl(listener: (botId: string, frame: BrowserRunnerFrame) => void): () => void {
    this.controlListeners.add(listener);
    return () => this.controlListeners.delete(listener);
  }

  /** The bot's runner instance is gone for good (stopped, revoked, replaced): its browser is gone with it. */
  onInstanceGone(listener: (botId: string) => void): () => void {
    this.goneListeners.add(listener);
    return () => this.goneListeners.delete(listener);
  }

  /**
   * Sends a browser control frame to the bot's runner now. False when it is not connected or the frame is outside the
   * contract. Control frames are never queued nor replayed, and their content (the owner's input) is never logged.
   */
  sendControl(botId: string, command: BrowserCommand): boolean {
    const bot = this.bots.get(botId.toLowerCase());
    if (!bot?.control) return false;
    const decoded = decodeServerFrame(
      encodeFrame({ v: MACHINE_PROTOCOL_VERSION, id: this.newId(), ...command } as never),
    );
    if (!decoded.ok || !isBrowserServerFrame(decoded.frame)) return false;
    try {
      bot.control(decoded.frame);
      return true;
    } catch {
      return false;
    }
  }

  /** One browser control frame of a runner instance (the socket already decoded it). */
  controlFrame(instanceId: string, frame: BrowserRunnerFrame): void {
    const bot = this.streamOf(instanceId);
    if (!bot) return;
    for (const listener of this.controlListeners) {
      try {
        listener(bot.botId, frame);
      } catch {
        this.log("warn", "browser control listener failed", { botId: bot.botId, type: frame.type });
      }
    }
  }

  /** Conta também pedidos negados. Nenhum argumento de ferramenta sai do canal. */
  requestedTool(botId: string, runId: string): boolean {
    return Boolean(this.bots.get(botId.toLowerCase())?.runs.get(runId)?.requested.size);
  }

  startRun(botId: string, run: StartRun): Admission {
    const bot = this.bots.get(botId.toLowerCase());
    if (!bot) return { ok: false, reason: "offline" };
    const existing = bot.runs.get(run.runId);
    if (existing)
      return existing.sessionId === run.sessionId
        ? { ok: true, duplicate: true }
        : { ok: false, reason: "session_mismatch" };
    if (bot.finished.has(run.runId)) return { ok: false, reason: "finished" };
    // Modelo aposentado (Claude 4.x) roda no sucessor; o banco só muda quando o dono salva a troca (issue #348).
    // Todo turno passa por aqui (DM, canal, handoff, rotina, WhatsApp), então a troca vale para todos.
    const brain = effectiveBotModel(run.brain);
    const fallback = run.fallback === undefined ? undefined : effectiveBotModel(run.fallback);
    if (brain !== run.brain || fallback !== run.fallback) {
      this.log("info", "retired model mapped to its successor", {
        botId: bot.botId,
        from: run.brain.model,
        to: brain.model,
      });
    }
    const admitted = this.enqueue(bot, "session.start", run.runId, run.sessionId, {
      projectId: run.projectId,
      instructions: run.instructions,
      brain,
      ...(fallback !== undefined ? { fallback } : {}),
      ...(run.resumeId !== undefined ? { resumeId: run.resumeId } : {}),
      // Só com ferramentas: um runner sem a ponte continua recebendo exatamente o quadro de antes.
      ...(run.tools !== undefined && run.tools.length > 0 ? { tools: [...run.tools] } : {}),
    });
    if (!admitted.ok) return admitted;
    bot.runs.set(run.runId, {
      sessionId: run.sessionId,
      messages: new Set(),
      calls: new Set(),
      requested: new Set(),
      interrupted: false,
      offset: 0,
    });
    return { ok: true, duplicate: false };
  }

  message(botId: string, runId: string, sessionId: string, messageId: string, text: string): Admission {
    const found = this.run(botId, runId, sessionId);
    if (!found.ok) return found;
    const { bot, state } = found;
    if (state.messages.has(messageId)) return { ok: true, duplicate: true };
    const admitted = this.enqueue(bot, "message", runId, sessionId, { messageId, text });
    if (!admitted.ok) return admitted;
    state.messages.add(messageId);
    return { ok: true, duplicate: false };
  }

  /** Idempotent: a second interrupt of the same run sends nothing. */
  interrupt(botId: string, runId: string, sessionId: string): Admission {
    const found = this.run(botId, runId, sessionId);
    if (!found.ok) return found.reason === "finished" ? { ok: true, duplicate: true } : found;
    const { bot, state } = found;
    if (state.interrupted) return { ok: true, duplicate: true };
    const admitted = this.enqueue(bot, "interrupt", runId, sessionId, {});
    if (!admitted.ok) return admitted;
    state.interrupted = true;
    return { ok: true, duplicate: false };
  }

  toolResult(
    botId: string,
    runId: string,
    sessionId: string,
    callId: string,
    outcome: ToolOutcome,
    result?: unknown,
    flags: ToolResultFlags = {},
  ): Admission {
    const found = this.run(botId, runId, sessionId);
    if (!found.ok) return found;
    const { bot, state } = found;
    if (!state.calls.has(callId)) return { ok: false, reason: "unknown_run" };
    const admitted = this.enqueue(bot, "tool.result", runId, sessionId, {
      callId,
      outcome,
      // `denied` leva resultado só para dizer ao modelo o que corrigir (argumento inválido, #362); nunca conteúdo externo.
      ...((outcome === "allowed" || outcome === "denied") && result !== undefined ? { result } : {}),
      ...(outcome === "allowed" && flags.untrusted ? { untrusted: true as const } : {}),
      ...(outcome === "allowed" && flags.untrusted && flags.source !== undefined ? { source: flags.source } : {}),
      ...(outcome === "allowed" && flags.executeLocally ? { executeLocally: true as const } : {}),
    });
    if (!admitted.ok) return admitted;
    state.calls.delete(callId);
    return { ok: true, duplicate: false };
  }

  // ------------------------------------------------------------------------------------------------------------
  // Socket side

  /**
   * A runner instance passed `hello` and got `ready`. Same instance: what it has not acknowledged goes again, after
   * `lastAck`. Another instance of the bot: the old one's runs are lost and its frames dropped. False when `lastAck`
   * is beyond what was sent to a known instance (the socket must close).
   */
  attach(
    botId: string,
    instanceId: string,
    lastAck: number,
    send: (frame: ServerSessionFrame) => void,
    control?: (frame: BrowserServerFrame) => void,
  ): boolean {
    const key = botId.toLowerCase();
    let bot = this.bots.get(key);
    if (bot && bot.instanceId !== instanceId) {
      this.retireStream(bot, "replaced");
      bot = undefined;
    }
    if (!bot) {
      // Nothing of this instance is known here (new instance, or this process restarted and lost its streams): the
      // numbering goes on after what the runner processed, so it never waits for frames that will not come.
      bot = {
        botId: key,
        instanceId,
        nextSeq: lastAck + 1,
        outbox: [],
        acked: lastAck,
        send: undefined,
        control: undefined,
        runs: new Map(),
        finished: new Set(),
      };
      this.bots.set(key, bot);
      this.byInstance.set(instanceId, key);
    }
    if (!this.ack(bot, lastAck)) return false;
    bot.send = send;
    bot.control = control;
    for (const frame of bot.outbox) send(frame);
    for (const listener of this.readyListeners) listener(key);
    return true;
  }

  /** The socket of this instance closed; frames wait for its reconnection. */
  detach(instanceId: string, send?: (frame: ServerSessionFrame) => void): void {
    const bot = this.streamOf(instanceId);
    if (bot && (send === undefined || bot.send === send)) {
      bot.send = undefined;
      bot.control = undefined;
    }
  }

  /** The instance is gone for good (stopped, revoked, replaced): its runs are lost. */
  retire(instanceId: string): void {
    const bot = this.streamOf(instanceId);
    if (bot) this.retireStream(bot, "retired");
  }

  /**
   * Retires every instance outside `keep`: what the machine entry still knows (it was restarted, or retired instances
   * while the bridge was down, #337). Their runs end as `lost`.
   */
  retireExcept(keep: ReadonlySet<string>): void {
    for (const bot of [...this.bots.values()]) if (!keep.has(bot.instanceId)) this.retireStream(bot, "unknown");
  }

  /** The runner's cumulative ack. False when it acknowledges what was never sent. */
  acknowledge(instanceId: string, seq: number): boolean {
    const bot = this.streamOf(instanceId);
    if (!bot) return seq === 0;
    const blocked = !this.canStartTurn(bot.botId);
    if (!this.ack(bot, seq)) return false;
    if (blocked && this.canStartTurn(bot.botId)) {
      for (const listener of this.readyListeners) listener(bot.botId);
    }
    return true;
  }

  /**
   * One in-order runner frame (the socket already dropped repeated seqs). Throws only if a listener threw: the frame
   * is then not acknowledged and comes again.
   */
  runnerFrame(instanceId: string, frame: RunnerSessionFrame): void {
    const bot = this.streamOf(instanceId);
    if (!bot) return;
    const state = bot.runs.get(frame.runId);
    if (!state || state.sessionId !== frame.sessionId) {
      // A run this server did not start for this bot, or one already settled: never forwarded.
      this.log("warn", "runner frame for an unknown run dropped", { botId: bot.botId, type: frame.type });
      return;
    }
    const base = { botId: bot.botId, runId: frame.runId, sessionId: frame.sessionId };
    switch (frame.type) {
      case "delta": {
        const { offset, text } = frame.payload;
        if (offset < state.offset) return; // already forwarded
        if (offset > state.offset) {
          this.log("warn", "runner delta out of order", { botId: bot.botId });
          return;
        }
        // Listeners first: if one throws, nothing changed and the frame comes again.
        this.emit({ type: "delta", ...base, offset, text });
        state.offset += Buffer.byteLength(text, "utf8");
        return;
      }
      case "usage":
        this.emit({ type: "usage", ...base, frameId: frame.id, seq: frame.seq, ...frame.payload });
        return;
      case "tool.request": {
        const { callId, name, args } = frame.payload;
        if (state.requested.has(callId)) return;
        state.requested.add(callId);
        state.calls.add(callId);
        let decision: ToolDeciderResult | undefined | Promise<ToolDeciderResult | undefined>;
        try {
          decision = this.decideTool({ ...base, callId, name, args });
        } catch {
          this.log("warn", "tool decider threw synchronously; failing closed", { botId: bot.botId });
          this.toolResult(bot.botId, frame.runId, frame.sessionId, callId, "denied");
          return;
        }
        if (decision instanceof Promise) {
          void decision.then(
            (settled) => {
              if (settled) {
                this.toolResult(
                  bot.botId,
                  frame.runId,
                  frame.sessionId,
                  callId,
                  settled.outcome,
                  settled.result,
                  settled,
                );
              }
            },
            () => {
              this.log("warn", "tool decider rejected; failing closed", { botId: bot.botId });
              this.toolResult(bot.botId, frame.runId, frame.sessionId, callId, "denied");
            },
          );
          return;
        }
        if (decision)
          this.toolResult(bot.botId, frame.runId, frame.sessionId, callId, decision.outcome, decision.result, decision);
        return;
      }
      case "done":
        this.emit({ type: "done", ...base, ...frame.payload });
        this.finish(bot, frame.runId);
        return;
      case "failed":
        this.emit({ type: "failed", ...base, code: frame.payload.code });
        this.finish(bot, frame.runId);
        return;
    }
  }

  // ------------------------------------------------------------------------------------------------------------

  private run(
    botId: string,
    runId: string,
    sessionId: string,
  ):
    | { ok: true; bot: BotStream; state: RunState }
    | { ok: false; reason: "offline" | "unknown_run" | "finished" | "session_mismatch" } {
    const bot = this.bots.get(botId.toLowerCase());
    if (!bot) return { ok: false, reason: "offline" };
    const state = bot.runs.get(runId);
    if (!state) return { ok: false, reason: bot.finished.has(runId) ? "finished" : "unknown_run" };
    if (state.sessionId !== sessionId) return { ok: false, reason: "session_mismatch" };
    return { ok: true, bot, state };
  }

  private enqueue<T extends ServerSessionFrame["type"]>(
    bot: BotStream,
    type: T,
    runId: string,
    sessionId: string,
    payload: Extract<ServerSessionFrame, { type: T }>["payload"],
  ): Admission {
    if (bot.outbox.length >= (this.opts.maxUnacked ?? MAX_SERVER_UNACKED)) return { ok: false, reason: "backlog_full" };
    const candidate = {
      v: MACHINE_PROTOCOL_VERSION,
      id: this.newId(),
      seq: bot.nextSeq,
      type,
      runId,
      sessionId,
      payload,
    };
    // Only what the runner would accept enters the outbox: it would be resent forever otherwise.
    const decoded = decodeServerFrame(encodeFrame(candidate as ServerSessionFrame));
    if (!decoded.ok || !isServerSessionFrame(decoded.frame)) return { ok: false, reason: "invalid" };
    const frame = decoded.frame as ServerSessionFrame;
    bot.nextSeq++;
    bot.outbox.push(frame);
    bot.send?.(frame);
    return { ok: true, duplicate: false };
  }

  private ack(bot: BotStream, seq: number): boolean {
    if (seq >= bot.nextSeq) return false;
    if (seq <= bot.acked) return true;
    bot.acked = seq;
    while (bot.outbox.length > 0 && (bot.outbox[0]?.seq ?? Number.POSITIVE_INFINITY) <= seq) bot.outbox.shift();
    return true;
  }

  private finish(bot: BotStream, runId: string): void {
    bot.runs.delete(runId);
    bot.finished.add(runId);
    if (bot.finished.size > FINISHED_RUNS_KEPT) {
      const oldest = bot.finished.values().next().value;
      if (oldest !== undefined) bot.finished.delete(oldest);
    }
  }

  private retireStream(bot: BotStream, why: string): void {
    if (this.bots.get(bot.botId) === bot) this.bots.delete(bot.botId);
    this.byInstance.delete(bot.instanceId);
    bot.send = undefined;
    bot.control = undefined;
    bot.outbox.length = 0;
    const runs = [...bot.runs.entries()];
    bot.runs.clear();
    if (runs.length > 0)
      this.log("warn", "runner instance gone; runs lost", { botId: bot.botId, runs: runs.length, why });
    for (const [runId, state] of runs) this.emit({ type: "lost", botId: bot.botId, runId, sessionId: state.sessionId });
    for (const listener of this.goneListeners) {
      try {
        listener(bot.botId);
      } catch {
        this.log("warn", "instance gone listener failed", { botId: bot.botId });
      }
    }
  }

  private streamOf(instanceId: string): BotStream | undefined {
    const botId = this.byInstance.get(instanceId);
    const bot = botId ? this.bots.get(botId) : undefined;
    return bot && bot.instanceId === instanceId ? bot : undefined;
  }

  private emit(event: ChannelEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}
