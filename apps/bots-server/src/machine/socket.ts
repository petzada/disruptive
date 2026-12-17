/**
 * Server end of the machine channel: `WS /api/machines/connect` (docs/contracts/bots-rpc.md §Canal de máquina). Only
 * the machine entry listens on it, on the bot networks; it is never routed through Serve or Funnel.
 *
 * - The first frame must be `hello` within 5 s. It is never logged or stored. The credential must be active (the
 *   launcher confirmed the isolation), unexpired and bound to the same instance, and the socket must come from that
 *   instance's address on its bot network. Otherwise: 4401 (unknown, expired, revoked), 4403 (identity swapped),
 *   4426 (other version), 4400 (anything else). Nothing is sent before `ready`.
 * - A second socket of the same instance replaces the first (4409).
 * - Runner session frames are processed in order once and acknowledged cumulatively; a repeated `seq` is acknowledged
 *   again, a gap closes the socket so the runner resends from the last ack. Typed session commands go the other way
 *   through `MachineChannel` (M2-04): attached on `ready` from the `hello`'s `lastAck`, acknowledged by the runner's
 *   `ack`, detached on close and retired when the instance is closed for good.
 * - Heartbeat: a `ping` every `heartbeatMs`; two intervals without any frame close the socket. A credential revoked
 *   meanwhile closes it with 4401.
 */
import type { Server, ServerWebSocket } from "bun";
import type { MachineChannel } from "./channel.ts";
import {
  type AckFrame,
  type BrowserServerFrame,
  type ConnectionState,
  decodeRunnerFrame,
  encodeFrame,
  isBrowserRunnerFrame,
  isRunnerSessionFrame,
  MACHINE_CONNECT_PATH,
  MACHINE_PROTOCOL_VERSION,
  MAX_MACHINE_FRAME_CHARS,
  MachineCloseCode,
  type ReadyFrame,
  type RunnerSessionFrame,
  type ServerSessionFrame,
} from "./contracts.ts";
import type { CredentialStore } from "./credentials.ts";
import type { MachineLogger, SocketControl } from "./supervisor.ts";

export const HELLO_TIMEOUT_MS = 5_000;
/** How long `hello` with a still-pending credential waits for the launcher's confirmation. */
export const PENDING_WAIT_MS = 8_000;
/** Close code for "try again": the runner dials again (not a final code). */
const CLOSE_RETRY = 1013;

export interface MachineSocketData {
  readonly remote: string;
  state: "hello" | "auth" | "ready" | "closed";
  instanceId?: string;
  botId?: string;
  timer?: ReturnType<typeof setTimeout>;
  heartbeat?: ReturnType<typeof setInterval>;
  lastSeen: number;
  /** This socket's sender of session commands, while attached to the channel. */
  sender?: (frame: ServerSessionFrame) => void;
}

export interface MachineSocketOptions {
  readonly store: CredentialStore;
  readonly heartbeatMs: number;
  readonly helloTimeoutMs?: number;
  readonly pendingWaitMs?: number;
  readonly log?: MachineLogger;
  /** Every in-order session frame of a runner (M2-04 consumes them). Throwing closes the socket without the ack. */
  readonly onRunnerFrame?: (botId: string, frame: RunnerSessionFrame) => void;
  /** Typed session commands to the runners and their results (M2-04). Without it the server stream stays empty. */
  readonly channel?: MachineChannel;
  readonly now?: () => number;
  /**
   * False until this process reconciled with the launcher. Meanwhile an unknown credential belongs to a runner of the
   * previous process: it is closed with "try again" (non-final), so the runner does not exit before being replaced.
   * Nothing is accepted that would not be accepted later.
   */
  readonly reconciled?: () => boolean;
}

/** `::ffff:a.b.c.d` and `a.b.c.d` are the same address. */
export function normalizeAddress(address: string): string {
  const lower = address.toLowerCase();
  return lower.startsWith("::ffff:") && lower.includes(".") ? lower.slice(7) : lower;
}

export function createMachineSocket(opts: MachineSocketOptions) {
  const log = opts.log ?? (() => {});
  const now = opts.now ?? Date.now;
  const pending = new Map<
    ServerWebSocket<MachineSocketData>,
    { id: string; finish: (state: ConnectionState) => void }
  >();
  const live = new Map<string, ServerWebSocket<MachineSocketData>>();
  /** Last runner seq processed, per instance, across reconnects. */
  const received = new Map<string, number>();

  const close = (ws: ServerWebSocket<MachineSocketData>, code: number, why: string) => {
    if (ws.data.state === "closed") return;
    if (code !== MachineCloseCode.replaced) log("warn", "machine socket closed", { code, why });
    ws.data.state = "closed";
    clearTimeout(ws.data.timer);
    clearInterval(ws.data.heartbeat);
    try {
      ws.close(code);
    } catch {
      // already closed
    }
  };

  const send = (
    ws: ServerWebSocket<MachineSocketData>,
    frame: ReadyFrame | AckFrame | ServerSessionFrame | BrowserServerFrame | { v: 1; type: "ping"; at: number },
  ) => {
    if (ws.data.state === "closed") return;
    ws.send(encodeFrame(frame));
  };

  const hello = async (ws: ServerWebSocket<MachineSocketData>, raw: string) => {
    const decoded = decodeRunnerFrame(raw);
    if (!decoded.ok) {
      close(
        ws,
        decoded.reason === "version_mismatch" ? MachineCloseCode.versionMismatch : MachineCloseCode.protocolError,
        decoded.reason,
      );
      return;
    }
    const frame = decoded.frame;
    if (frame.type !== "hello") {
      close(ws, MachineCloseCode.protocolError, "frame_before_hello");
      return;
    }
    let verified = opts.store.verify(frame.instanceId, frame.credential);
    if (!verified.ok && verified.reason === "pending") {
      await opts.store.settled(frame.instanceId, opts.pendingWaitMs ?? PENDING_WAIT_MS);
      if (ws.data.state === "closed") return;
      verified = opts.store.verify(frame.instanceId, frame.credential);
    }
    if (!verified.ok) {
      const early = verified.reason === "unknown" && !(opts.reconciled?.() ?? true);
      const code =
        verified.reason === "identity"
          ? MachineCloseCode.identityMismatch
          : verified.reason === "pending" || early
            ? CLOSE_RETRY
            : MachineCloseCode.unauthenticated;
      close(ws, code, verified.reason);
      return;
    }
    const record = verified.record;
    if (record.address === undefined || normalizeAddress(ws.data.remote) !== normalizeAddress(record.address)) {
      // The credential of one container presented from another place: never accepted.
      close(ws, MachineCloseCode.identityMismatch, "address");
      return;
    }
    const previous = live.get(record.instanceId);
    if (previous && previous !== ws) close(previous, MachineCloseCode.replaced, "replaced");
    live.set(record.instanceId, ws);
    ws.data.instanceId = record.instanceId;
    ws.data.botId = record.botId;
    ws.data.state = "ready";
    ws.data.lastSeen = now();
    send(ws, { v: MACHINE_PROTOCOL_VERSION, type: "ready", botId: record.botId, heartbeatMs: opts.heartbeatMs });
    if (opts.channel) {
      const sender = (session: ServerSessionFrame) => send(ws, session);
      ws.data.sender = sender;
      // Resends what this instance did not acknowledge; another instance's runs are lost, never replayed here.
      const control = (browser: BrowserServerFrame) => send(ws, browser);
      if (!opts.channel.attach(record.botId, record.instanceId, frame.lastAck, sender, control)) {
        close(ws, MachineCloseCode.protocolError, "last_ack_beyond_sent");
        return;
      }
    } else if (frame.lastAck !== 0) {
      close(ws, MachineCloseCode.protocolError, "last_ack_beyond_sent");
      return;
    }
    ws.data.heartbeat = setInterval(() => {
      const current = opts.store.get(record.instanceId);
      if (current?.state !== "active") {
        close(ws, MachineCloseCode.unauthenticated, "revoked");
        return;
      }
      if (now() - ws.data.lastSeen > 2 * opts.heartbeatMs) {
        close(ws, 1001, "heartbeat");
        return;
      }
      send(ws, { v: MACHINE_PROTOCOL_VERSION, type: "ping", at: now() });
    }, opts.heartbeatMs);
    log("info", "runner connected", { botId: record.botId, instanceId: record.instanceId });
  };

  const onReady = (ws: ServerWebSocket<MachineSocketData>, raw: string) => {
    ws.data.lastSeen = now();
    const decoded = decodeRunnerFrame(raw);
    if (!decoded.ok) {
      close(
        ws,
        decoded.reason === "version_mismatch" ? MachineCloseCode.versionMismatch : MachineCloseCode.protocolError,
        decoded.reason,
      );
      return;
    }
    const frame = decoded.frame;
    const instanceId = ws.data.instanceId as string;
    if (isRunnerSessionFrame(frame)) {
      const last = received.get(instanceId) ?? 0;
      if (frame.seq <= last) {
        send(ws, { v: MACHINE_PROTOCOL_VERSION, type: "ack", seq: last });
        return;
      }
      if (frame.seq !== last + 1) {
        close(ws, MachineCloseCode.protocolError, "gap");
        return;
      }
      try {
        opts.onRunnerFrame?.(ws.data.botId as string, frame);
        opts.channel?.runnerFrame(instanceId, frame);
      } catch {
        close(ws, CLOSE_RETRY, "handler");
        return;
      }
      received.set(instanceId, frame.seq);
      send(ws, { v: MACHINE_PROTOCOL_VERSION, type: "ack", seq: frame.seq });
      return;
    }
    if (isBrowserRunnerFrame(frame)) {
      // Browser control frames (M4-05): not sequenced; the channel checks the session belongs to this bot.
      opts.channel?.controlFrame(instanceId, frame);
      return;
    }
    switch (frame.type) {
      case "claude.status": {
        const check = pending.get(ws);
        if (check?.id === frame.id) check.finish(frame.state);
        return;
      }
      case "pong":
        return;
      case "ack":
        // Acknowledging what was never sent means the runner is confused or not ours.
        if (!(opts.channel ? opts.channel.acknowledge(instanceId, frame.seq) : frame.seq === 0))
          close(ws, MachineCloseCode.protocolError, "ack_beyond_sent");
        return;
      case "hello":
        close(ws, MachineCloseCode.protocolError, "second_hello");
        return;
    }
  };

  const control: SocketControl = {
    close(instanceId, code) {
      const ws = live.get(instanceId);
      if (ws) close(ws, code, "control");
      live.delete(instanceId);
      received.delete(instanceId);
      // Closed for good (stopped, revoked, replaced): its runs end as lost instead of waiting.
      opts.channel?.retire(instanceId);
    },
    connected: (instanceId) => live.get(instanceId)?.data.state === "ready",
  };

  return {
    control,
    claudeStatus(instanceId: string): Promise<ConnectionState> {
      const ws = live.get(instanceId);
      if (ws?.data.state !== "ready" || pending.has(ws) || opts.store.get(instanceId)?.state !== "active")
        return Promise.resolve("unavailable");
      return new Promise((resolve) => {
        const id = crypto.randomUUID();
        const timer = setTimeout(() => finish("unavailable"), 6500);
        function finish(state: ConnectionState) {
          clearTimeout(timer);
          if (ws) pending.delete(ws);
          resolve(
            live.get(instanceId) === ws && opts.store.get(instanceId)?.state === "active" ? state : "unavailable",
          );
        }
        pending.set(ws, { id, finish });
        try {
          ws.send(encodeFrame({ v: 1, type: "claude.check", id }));
        } catch {
          finish("unavailable");
        }
      });
    },
    /** Upgrades `GET /api/machines/connect`. `null` for any other path (not this listener's business). */
    upgrade(req: Request, server: Server<MachineSocketData>): Response | undefined | null {
      const url = new URL(req.url);
      if (url.pathname !== MACHINE_CONNECT_PATH) return null;
      // A browser always sends Origin; the runner never does. The credential is never accepted in the URL.
      if (req.method !== "GET" || req.headers.has("origin") || url.search !== "")
        return new Response(null, { status: 400 });
      const remote = server.requestIP(req)?.address ?? "";
      const data: MachineSocketData = { remote, state: "hello", lastSeen: now() };
      return server.upgrade(req, { data }) ? undefined : new Response(null, { status: 400 });
    },
    websocket: {
      maxPayloadLength: MAX_MACHINE_FRAME_CHARS * 4,
      open(ws: ServerWebSocket<MachineSocketData>) {
        ws.data.timer = setTimeout(
          () => close(ws, MachineCloseCode.protocolError, "hello_timeout"),
          opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS,
        );
      },
      message(ws: ServerWebSocket<MachineSocketData>, message: string | Buffer) {
        const raw = typeof message === "string" ? message : message.toString("utf8");
        switch (ws.data.state) {
          case "hello":
            ws.data.state = "auth";
            clearTimeout(ws.data.timer);
            void hello(ws, raw).catch(() => close(ws, MachineCloseCode.protocolError, "hello_failed"));
            return;
          case "auth":
            close(ws, MachineCloseCode.protocolError, "frame_before_ready");
            return;
          case "ready":
            onReady(ws, raw);
            return;
          case "closed":
            return;
        }
      },
      close(ws: ServerWebSocket<MachineSocketData>) {
        pending.get(ws)?.finish("unavailable");
        const wasLive = ws.data.instanceId !== undefined && live.get(ws.data.instanceId) === ws;
        ws.data.state = "closed";
        clearTimeout(ws.data.timer);
        clearInterval(ws.data.heartbeat);
        if (wasLive) live.delete(ws.data.instanceId as string);
        if (ws.data.instanceId !== undefined) opts.channel?.detach(ws.data.instanceId, ws.data.sender);
      },
    },
  };
}
