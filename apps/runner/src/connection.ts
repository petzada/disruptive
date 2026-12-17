/**
 * The runner's end of the machine channel (docs/contracts/bots-rpc.md §Canal de máquina). Reduced port of
 * agentes.chat's `apps/server/runner/connection.ts`:
 *
 * - `hello {v, instanceId, credential, lastAck}` first; nothing else is sent or accepted until `ready`;
 * - `ready.botId` must be the bot this container was created for, on every connection, or the runner stops;
 * - session frames out are validated against the contract before they enter the outbox (an invalid frame is refused,
 *   never replayed), carry `seq` and stay there until the server's cumulative `ack` covers them, and are sent again
 *   after a reconnect. `done` and `failed` always fit, so a run's result is never lost to a full backlog;
 * - session frames in are processed in order exactly once and acknowledged only after the handler accepted them. A
 *   repeated `seq` is acknowledged and dropped, a gap drops the socket so the server resends from `lastAck`. While the
 *   outbox is full, frames in wait unacknowledged (back-pressure). A handler that throws drops the socket without the
 *   ack, so the frame comes again; after `MAX_FRAME_ATTEMPTS` the frame is settled with `onPoisonFrame` instead;
 * - a silent server (two heartbeats without any frame) or a missing `ready` drops the socket; reconnects wait from 1 to
 *   30 s with jitter, longer after a short-lived session;
 * - a closed credential, a version mismatch, a swapped identity or a replacement end `run()`: dialing again cannot help.
 *
 * Dropped from the original: welcome extras (egress, proxy, agents, pins), MCP, tasks, load reports, browser frames,
 * standby and the desktop app's hooks.
 */
import {
  type AckFrame,
  type ClaudeLoginResult,
  type ConnectionState,
  DEFAULT_HEARTBEAT_MS,
  decodeRunnerFrame,
  decodeServerFrame,
  encodeFrame,
  FINAL_CLOSE_CODES,
  type HelloFrame,
  isServerSessionFrame,
  MACHINE_PROTOCOL_VERSION,
  MachineCloseCode,
  READY_TIMEOUT_MS,
  type RunnerFrame,
  type RunnerPayload,
  type RunnerSessionFrame,
  type RunnerSessionType,
  type ServerSessionFrame,
} from "@disruptive/contracts/machine";

import { checkClaude } from "./claude/status.ts";
import { type Logger, silentLogger } from "./log.ts";
import { realScheduler, type Scheduler } from "./scheduler.ts";

export interface SocketHandlers {
  onOpen(): void;
  onMessage(data: string): void;
  onClose(code: number): void;
}

export interface Socket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** Opens a socket: the global WebSocket in production, a fake in tests. */
export type Dial = (url: string, handlers: SocketHandlers) => Socket;

export const webSocketDial: Dial = (url, handlers) => {
  const ws = new WebSocket(url);
  let closed = false;
  const decoder = new TextDecoder();
  ws.addEventListener("open", () => handlers.onOpen());
  ws.addEventListener("message", (event) => {
    const data: unknown = event.data;
    if (typeof data === "string") handlers.onMessage(data);
    else if (data instanceof ArrayBuffer) handlers.onMessage(decoder.decode(data));
  });
  ws.addEventListener("close", (event) => {
    if (closed) return;
    closed = true;
    handlers.onClose(event.code);
  });
  // An `error` is always followed by `close`.
  ws.addEventListener("error", () => {});
  return {
    send: (data) => ws.send(data),
    close: (code, reason) => {
      try {
        ws.close(code, reason);
      } catch {
        // already closed
      }
    },
  };
};

export const RECONNECT_MIN_MS = 1_000;
export const RECONNECT_MAX_MS = 30_000;
/** A session that stayed ready this long resets the reconnect waits. */
export const HEALTHY_SESSION_MS = 30_000;
/** Most session frames waiting for the server's ack. Past it `send` throws, except for `done` and `failed`. */
export const MAX_UNACKED_FRAMES = 10_000;
/** Frames in kept waiting while the outbox is full. Past it the socket drops (the server resends them later). */
export const MAX_WAITING_INBOUND = 64;
/** Times a frame in may make its handler throw before it is settled with `onPoisonFrame`. */
export const MAX_FRAME_ATTEMPTS = 3;
/** Close code when the runner drops the socket on purpose to have frames resent (not final). */
export const RETRY_CLOSE_CODE = 1013;

/** Terminal frames: one per run, so they never count against the backlog limit. */
const TERMINAL_TYPES: ReadonlySet<string> = new Set(["done", "failed"]);

/** 1 s, 2 s, 4 s… up to 30 s, each ±20 %, never outside [1 s, 30 s] (same bounds as the events socket). */
export function reconnectDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.max(0, Math.min(attempt, 20)));
  const jittered = Math.round(base * (0.8 + 0.4 * random()));
  return Math.max(RECONNECT_MIN_MS, Math.min(RECONNECT_MAX_MS, jittered));
}

export type ConnectionEnd = "stopped" | "unauthenticated" | "identity_mismatch" | "replaced" | "version_mismatch";

export interface ConnectionOutcome {
  readonly reason: ConnectionEnd;
  /** Exit code of the process: the launcher reads it (2: new credential needed, 3: other image, 4: wrong bot). */
  readonly exitCode: number;
}

const OUTCOME_BY_CLOSE: Readonly<Record<number, ConnectionOutcome>> = {
  [MachineCloseCode.unauthenticated]: { reason: "unauthenticated", exitCode: 2 },
  [MachineCloseCode.versionMismatch]: { reason: "version_mismatch", exitCode: 3 },
  [MachineCloseCode.identityMismatch]: { reason: "identity_mismatch", exitCode: 4 },
  [MachineCloseCode.replaced]: { reason: "replaced", exitCode: 0 },
};

export class BacklogFullError extends Error {
  constructor() {
    super("machine channel backlog is full");
    this.name = "BacklogFullError";
  }
}

export class InvalidFrameError extends Error {
  constructor() {
    super("frame outside the machine contract");
    this.name = "InvalidFrameError";
  }
}

/** Login do Claude do bot pelo app (#350): `claude.login.start` e `claude.login.code`. */
export interface ClaudeLoginPort {
  start(): Promise<ClaudeLoginResult>;
  submit(code: string): Promise<ClaudeLoginResult>;
}

export interface ConnectionOptions {
  readonly claudeStatus?: () => Promise<ConnectionState>;
  /** Sem ele, todo pedido de login responde `unavailable`. */
  readonly claudeLogin?: ClaudeLoginPort;
  readonly url: string;
  readonly instanceId: string;
  readonly botId: string;
  readonly credential: string;
  /** Every in-order session frame from the server. Throwing means "not accepted": it is not acknowledged. */
  readonly onSessionFrame: (frame: ServerSessionFrame) => void;
  /** A frame whose handler kept throwing: settle it (fail its run) so the stream can move on. */
  readonly onPoisonFrame?: (frame: ServerSessionFrame) => void;
  readonly onState?: (state: "connecting" | "ready" | "offline") => void;
  readonly dial?: Dial;
  readonly scheduler?: Scheduler;
  readonly random?: () => number;
  readonly log?: Logger;
  readonly newId?: () => string;
  readonly maxUnacked?: number;
}

interface SessionEnd {
  readonly outcome: ConnectionOutcome | undefined;
  readonly healthy: boolean;
}

export class RunnerConnection {
  private stopped = false;
  private endSession: ((outcome?: ConnectionOutcome, closeCode?: number) => void) | undefined;
  private wake: (() => void) | undefined;
  /** Sender of the ready session; null while connecting or down. */
  private live: ((frame: RunnerFrame) => void) | null = null;

  private nextSeq = 1;
  private readonly outbox: RunnerSessionFrame[] = [];
  private serverAck = 0;
  private processed = 0;
  /** Handler failures of the next frame in, across reconnects. */
  private failures: { seq: number; count: number } = { seq: 0, count: 0 };

  private readonly scheduler: Scheduler;
  private readonly log: Logger;

  constructor(private readonly opts: ConnectionOptions) {
    this.scheduler = opts.scheduler ?? realScheduler;
    this.log = opts.log ?? silentLogger;
  }

  /** Last server seq processed (what the next `hello` carries as `lastAck`). */
  get lastProcessed(): number {
    return this.processed;
  }

  /** Session frames not yet acknowledged by the server. */
  get unacked(): number {
    return this.outbox.length;
  }

  get online(): boolean {
    return this.live !== null;
  }

  /**
   * Queues a session frame. It goes out now when the session is ready, otherwise after the next `ready`, and again
   * after every reconnect until the server acknowledges it.
   */
  send<T extends RunnerSessionType>(type: T, runId: string, sessionId: string, payload: RunnerPayload<T>): void {
    if (!TERMINAL_TYPES.has(type) && !this.hasRoom) throw new BacklogFullError();
    const frame = {
      v: MACHINE_PROTOCOL_VERSION,
      id: (this.opts.newId ?? crypto.randomUUID.bind(crypto))(),
      seq: this.nextSeq,
      type,
      runId,
      sessionId,
      payload,
    } as RunnerSessionFrame;
    // A frame the server would refuse must never enter the outbox: it would be resent forever.
    if (!decodeRunnerFrame(encodeFrame(frame)).ok) throw new InvalidFrameError();
    this.nextSeq++;
    this.outbox.push(frame);
    this.live?.(frame);
  }

  /** Whether a non-terminal frame fits in the outbox now. */
  get hasRoom(): boolean {
    return this.outbox.length < (this.opts.maxUnacked ?? MAX_UNACKED_FRAMES);
  }

  async run(): Promise<ConnectionOutcome> {
    let attempt = 0;
    while (!this.stopped) {
      const end = await this.session();
      if (end.outcome) return end.outcome;
      if (this.stopped) break;
      if (end.healthy) attempt = 0;
      const delay = reconnectDelay(attempt, this.opts.random);
      attempt++;
      this.log("info", "machine channel down; reconnecting", { delayMs: delay });
      await this.sleep(delay);
    }
    return { reason: "stopped", exitCode: 0 };
  }

  /** Closes the socket and makes `run()` return. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.endSession?.(undefined, MachineCloseCode.stopped);
    this.wake?.();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        this.scheduler.clear(handle);
        this.wake = undefined;
        resolve();
      };
      const handle = this.scheduler.set(done, ms);
      this.wake = done;
    });
  }

  private ack(seq: number): boolean {
    // Acking past what was ever sent means the server is confused or not ours: drop the socket.
    if (seq >= this.nextSeq) return false;
    if (seq <= this.serverAck) return true;
    this.serverAck = seq;
    while (this.outbox.length > 0 && (this.outbox[0]?.seq ?? Number.POSITIVE_INFINITY) <= seq) this.outbox.shift();
    return true;
  }

  private session(): Promise<SessionEnd> {
    return new Promise<SessionEnd>((resolve) => {
      const { opts, scheduler, log } = this;
      let socket: Socket | undefined;
      let finished = false;
      let ready = false;
      let readyAt = 0;
      let heartbeatMs = DEFAULT_HEARTBEAT_MS;
      let timer: unknown;
      let ackScheduled = false;
      /** Frames in, in order after `processed`, waiting for room in the outbox. */
      const waiting: ServerSessionFrame[] = [];

      const transmit = (frame: RunnerFrame) => {
        if (finished || !socket) return;
        try {
          socket.send(encodeFrame(frame));
        } catch {
          // closing; the session ends on `close`
        }
      };

      const end = (outcome?: ConnectionOutcome, closeCode?: number) => {
        if (finished) return;
        finished = true;
        if (timer !== undefined) scheduler.clear(timer);
        if (this.live === transmit) this.live = null;
        this.endSession = undefined;
        if (closeCode !== undefined) socket?.close(closeCode);
        else socket?.close();
        opts.onState?.("offline");
        resolve({ outcome, healthy: ready && scheduler.now() - readyAt >= HEALTHY_SESSION_MS });
      };

      const violation = (why: string) => {
        log("warn", "machine channel protocol violation", { why });
        end(undefined, MachineCloseCode.protocolError);
      };

      const arm = (ms: number, why: string) => {
        if (timer !== undefined) scheduler.clear(timer);
        timer = scheduler.set(() => {
          log("warn", "machine channel timed out", { why });
          end();
        }, ms);
      };

      const scheduleAck = () => {
        if (ackScheduled) return;
        ackScheduled = true;
        queueMicrotask(() => {
          ackScheduled = false;
          const frame: AckFrame = { v: MACHINE_PROTOCOL_VERSION, type: "ack", seq: this.processed };
          transmit(frame);
        });
      };

      const accept = (frame: ServerSessionFrame) => {
        waiting.shift();
        this.processed = frame.seq;
        this.failures = { seq: 0, count: 0 };
        scheduleAck();
      };

      /** Runs waiting frames while the outbox has room. Returns false when the session ended. */
      const drain = (): boolean => {
        while (!finished && waiting.length > 0 && this.hasRoom) {
          const frame = waiting[0] as ServerSessionFrame;
          try {
            opts.onSessionFrame(frame);
          } catch {
            const count = this.failures.seq === frame.seq ? this.failures.count + 1 : 1;
            this.failures = { seq: frame.seq, count };
            log("error", "session frame handler failed", { type: frame.type, attempt: count });
            if (count < MAX_FRAME_ATTEMPTS) {
              // Not acknowledged: the server sends it again after the reconnect.
              end(undefined, RETRY_CLOSE_CODE);
              return false;
            }
            try {
              opts.onPoisonFrame?.(frame);
            } catch {
              log("error", "could not settle a failing frame", { type: frame.type });
              end(undefined, RETRY_CLOSE_CODE);
              return false;
            }
          }
          accept(frame);
        }
        return !finished;
      };

      const onSessionFrame = (frame: ServerSessionFrame) => {
        if (frame.seq <= this.processed) {
          // Resent after a reconnect: already done. Ack again so the server can drop it.
          scheduleAck();
          return;
        }
        const expected = this.processed + waiting.length + 1;
        if (frame.seq < expected) return; // already waiting
        if (frame.seq !== expected) {
          violation("gap");
          return;
        }
        if (waiting.length >= MAX_WAITING_INBOUND) {
          log("warn", "machine channel backlog full; dropping the socket to be resent later");
          end(undefined, RETRY_CLOSE_CODE);
          return;
        }
        waiting.push(frame);
        drain();
      };

      const onMessage = (raw: string) => {
        const decoded = decodeServerFrame(raw);
        if (!decoded.ok) {
          if (decoded.reason === "version_mismatch") {
            log("error", "server speaks another protocol version");
            end(OUTCOME_BY_CLOSE[MachineCloseCode.versionMismatch], MachineCloseCode.versionMismatch);
          } else violation(decoded.reason);
          return;
        }
        const frame = decoded.frame;
        if (!ready) {
          if (frame.type !== "ready") {
            violation("frame_before_ready");
            return;
          }
          if (frame.botId.toLowerCase() !== opts.botId) {
            log("error", "server named another bot; stopping");
            end(OUTCOME_BY_CLOSE[MachineCloseCode.identityMismatch], MachineCloseCode.identityMismatch);
            return;
          }
          ready = true;
          readyAt = scheduler.now();
          heartbeatMs = frame.heartbeatMs;
          this.live = transmit;
          opts.onState?.("ready");
          log("info", "machine channel ready", { unacked: this.outbox.length, lastAck: this.processed });
          // What the server has not acknowledged goes again, in order; it drops the seqs it already has.
          for (const pending of this.outbox) transmit(pending);
          arm(2 * heartbeatMs, "heartbeat");
          return;
        }
        arm(2 * heartbeatMs, "heartbeat");
        if (isServerSessionFrame(frame)) {
          onSessionFrame(frame);
          return;
        }
        switch (frame.type) {
          case "ready":
            violation("second_ready");
            return;
          case "claude.check":
            void (opts.claudeStatus ?? checkClaude)()
              .catch(() => "unavailable" as const)
              .then((state) => transmit({ v: 1, type: "claude.status", id: frame.id, state }));
            return;
          case "claude.login.start":
          case "claude.login.code": {
            // O código só vai ao stdin da CLI: nunca a log, evento ou outro quadro.
            const login = opts.claudeLogin;
            const result: Promise<ClaudeLoginResult> =
              login === undefined
                ? Promise.resolve({ state: "unavailable" })
                : frame.type === "claude.login.start"
                  ? login.start()
                  : login.submit(frame.code);
            void result
              .catch((): ClaudeLoginResult => ({ state: "unavailable" }))
              .then((r) => transmit({ v: 1, type: "claude.login.state", id: frame.id, ...r }));
            return;
          }
          case "ping":
            transmit({ v: MACHINE_PROTOCOL_VERSION, type: "pong", at: frame.at });
            return;
          case "ack":
            if (!this.ack(frame.seq)) violation("ack_beyond_sent");
            else drain();
            return;
        }
      };

      this.endSession = end;
      opts.onState?.("connecting");
      try {
        socket = (opts.dial ?? webSocketDial)(opts.url, {
          onOpen: () => {
            if (finished) return;
            const hello: HelloFrame = {
              v: MACHINE_PROTOCOL_VERSION,
              type: "hello",
              instanceId: opts.instanceId,
              credential: opts.credential,
              lastAck: this.processed,
            };
            transmit(hello);
          },
          onMessage: (raw) => {
            if (!finished) onMessage(raw);
          },
          onClose: (code) => {
            if (finished) return;
            const outcome = FINAL_CLOSE_CODES.has(code) ? OUTCOME_BY_CLOSE[code] : undefined;
            if (outcome) log("error", "server closed the machine channel for good", { code });
            end(outcome);
          },
        });
      } catch {
        log("warn", "could not open the machine channel");
        end();
        return;
      }
      if (!finished) arm(READY_TIMEOUT_MS, "ready");
    });
  }
}
