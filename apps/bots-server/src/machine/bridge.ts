/**
 * Bridge between the machine entry (container `bots-machine`, where the runners connect) and the API process
 * (container `bots-server`, where turns, approvals, key requests, the tool gateway and the browser live). Issue #337.
 *
 * The API owns the only `MachineChannel`: outbox, `seq`, runs, deduplication and `decideTool` (approvals → gateway,
 * which also covers `git.open_pr`). The machine entry keeps everything about the runners themselves: credentials in
 * memory, `hello`, the address check, heartbeat, revocation and the runner's `seq`. Over this bridge it forwards what
 * the socket would have handed to an in-process channel (`ChannelPort`), and the API sends back the frames for each
 * runner connection.
 *
 * - Transport: a Unix socket next to the machine control socket (`<MACHINE_CONTROL_SOCKET>.channel`), on the
 *   `machine-control` volume that only these two containers mount (tmpfs, 0700, uid 1000). No port, no network: the
 *   runners never reach it. The socket is 0600.
 * - Authentication: the API writes a fresh random token at every start to `<socket>.token` (0600, same volume); the
 *   machine entry presents it as the first line. Anything else, or nothing within 5 s, closes the connection.
 * - Framing: one JSON object per line, in order. Every runner/server frame crosses as an object and is decoded again
 *   against the contract on the other side; a message outside this protocol closes the bridge.
 * - Fail closed: while the bridge is down, `attach` and every frame are refused, so the machine entry closes the runner
 *   sockets with "try again" (1013) and they resume from their last ack once the bridge is back. Requests without an
 *   answer in `requestTimeoutMs` break the bridge. The machine entry dials again by itself, with backoff.
 * - Only one bridge at a time: a new authenticated one replaces the previous (whose runner connections are detached).
 *   On connect the machine entry lists the instances it still knows; the API retires the others (their runs end as
 *   `lost`), which covers a restart of the machine entry and retirements missed while the bridge was down.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";

import type { MachineChannel } from "./channel.ts";
import {
  type BrowserRunnerFrame,
  type BrowserServerFrame,
  decodeRunnerFrame,
  decodeServerFrame,
  isBrowserRunnerFrame,
  isBrowserServerFrame,
  isRunnerSessionFrame,
  isServerSessionFrame,
  MAX_MACHINE_FRAME_CHARS,
  type RunnerSessionFrame,
  type ServerSessionFrame,
} from "./contracts.ts";
import type { ChannelPort } from "./socket.ts";
import type { MachineLogger } from "./supervisor.ts";

/** Longest line accepted on the bridge: one frame plus the envelope. */
export const MAX_BRIDGE_LINE_CHARS = 2 * MAX_MACHINE_FRAME_CHARS + 64 * 1024;
export const BRIDGE_AUTH_TIMEOUT_MS = 5_000;
export const BRIDGE_REQUEST_TIMEOUT_MS = 10_000;
const MAX_RETRY_MS = 5_000;
const ID = /^[A-Za-z0-9-]{1,64}$/;

/** Paths of the bridge, derived from the machine control socket both processes already share. */
export function bridgePaths(controlSocket: string): { socketPath: string; tokenPath: string } {
  return { socketPath: `${controlSocket}.channel`, tokenPath: `${controlSocket}.channel.token` };
}

type Json = Record<string, unknown>;

const isId = (value: unknown): value is string => typeof value === "string" && ID.test(value);
const isSeq = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Splits a stream into lines; past the limit, `overflow` runs and nothing more is read. */
function readLines(sock: Socket, onLine: (line: string) => void, overflow: () => void): void {
  let buffer = "";
  sock.setEncoding("utf8");
  sock.on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end < 0) break;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line.length > MAX_BRIDGE_LINE_CHARS) return overflow();
      onLine(line);
      if (sock.destroyed) return;
    }
    if (buffer.length > MAX_BRIDGE_LINE_CHARS) overflow();
  });
}

const parse = (line: string): Json | undefined => {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
  } catch {
    return undefined;
  }
};

const write = (sock: Socket, message: Json) => {
  if (!sock.destroyed) sock.write(`${JSON.stringify(message)}\n`);
};

const runnerSession = (value: unknown): RunnerSessionFrame | undefined => {
  const decoded = decodeRunnerFrame(JSON.stringify(value ?? null));
  return decoded.ok && isRunnerSessionFrame(decoded.frame) ? decoded.frame : undefined;
};

const runnerBrowser = (value: unknown): BrowserRunnerFrame | undefined => {
  const decoded = decodeRunnerFrame(JSON.stringify(value ?? null));
  return decoded.ok && isBrowserRunnerFrame(decoded.frame) ? decoded.frame : undefined;
};

// ----------------------------------------------------------------------------------------------------------------
// API side

export interface ChannelBridgeServerOptions {
  readonly channel: MachineChannel;
  readonly socketPath: string;
  readonly tokenPath: string;
  readonly log?: MachineLogger;
  readonly authTimeoutMs?: number;
}

export interface ChannelBridgeServer {
  /** Whether an authenticated machine entry is connected. */
  connected(): boolean;
  stop(): Promise<void>;
}

/** Listens for the machine entry. The channel is only ever driven by the authenticated bridge of the moment. */
export async function serveChannelBridge(opts: ChannelBridgeServerOptions): Promise<ChannelBridgeServer> {
  const log = opts.log ?? (() => {});
  const token = Buffer.from(randomBytes(32).toString("hex"));
  const temporary = `${opts.tokenPath}.${process.pid}.tmp`;
  rmSync(temporary, { force: true });
  writeFileSync(temporary, token, { mode: 0o600 });
  renameSync(temporary, opts.tokenPath);
  rmSync(opts.socketPath, { force: true });

  let active: Socket | undefined;
  const sockets = new Set<Socket>();

  const server: Server = createServer((sock) => {
    sockets.add(sock);
    let authed = false;
    /** Runner connections of this bridge: conn → its instance and senders. */
    const conns = new Map<string, { instanceId: string; send: (frame: ServerSessionFrame) => void }>();
    /** Instances attached through this bridge: frames are only taken for them. */
    const instances = new Map<string, string>();
    const timer = setTimeout(() => sock.destroy(), opts.authTimeoutMs ?? BRIDGE_AUTH_TIMEOUT_MS);
    const fail = (why: string) => {
      log("warn", "machine bridge closed", { why });
      sock.destroy();
    };
    const reply = (req: unknown, ok: boolean, retry = false) =>
      write(sock, { t: "res", req, ok, ...(retry ? { retry: true } : {}) });

    const handle = (m: Json) => {
      switch (m.t) {
        case "sync": {
          if (!Array.isArray(m.instances) || !m.instances.every(isId)) return fail("sync");
          opts.channel.retireExcept(new Set(m.instances as string[]));
          return;
        }
        case "attach": {
          const { req, conn, botId, instanceId, lastAck } = m;
          if (!isSeq(req) || !isId(conn) || !isId(botId) || !isId(instanceId) || !isSeq(lastAck)) return fail("attach");
          const out = (frame: ServerSessionFrame | BrowserServerFrame) => {
            if (active === sock) write(sock, { t: "send", conn, frame });
          };
          // Known before the call: a later `detach` must clear this sender even if a listener threw meanwhile.
          conns.set(conn, { instanceId, send: out });
          instances.set(instanceId, conn);
          let ok: boolean;
          try {
            ok = opts.channel.attach(botId, instanceId, lastAck, out, out);
          } catch {
            reply(req, false, true);
            return;
          }
          if (!ok) {
            conns.delete(conn);
            if (instances.get(instanceId) === conn) instances.delete(instanceId);
          }
          reply(req, ok);
          return;
        }
        case "frame": {
          const { req, instanceId } = m;
          if (!isSeq(req) || !isId(instanceId)) return fail("frame");
          const frame = runnerSession(m.frame);
          if (!frame || !instances.has(instanceId)) {
            reply(req, false);
            return;
          }
          try {
            opts.channel.runnerFrame(instanceId, frame);
          } catch {
            // A listener failed: the frame is not acknowledged and comes again.
            reply(req, false);
            return;
          }
          reply(req, true);
          return;
        }
        case "ack": {
          const { req, instanceId, seq } = m;
          if (!isSeq(req) || !isId(instanceId) || !isSeq(seq)) return fail("ack");
          reply(req, instances.has(instanceId) ? opts.channel.acknowledge(instanceId, seq) : seq === 0);
          return;
        }
        case "control": {
          const { instanceId } = m;
          const frame = runnerBrowser(m.frame);
          if (!isId(instanceId) || !frame) return fail("control");
          if (instances.has(instanceId)) opts.channel.controlFrame(instanceId, frame);
          return;
        }
        case "detach": {
          const { conn } = m;
          if (!isId(conn)) return fail("detach");
          const entry = conns.get(conn);
          if (!entry) return;
          conns.delete(conn);
          if (instances.get(entry.instanceId) === conn) instances.delete(entry.instanceId);
          opts.channel.detach(entry.instanceId, entry.send);
          return;
        }
        case "retire": {
          const { instanceId } = m;
          if (!isId(instanceId)) return fail("retire");
          instances.delete(instanceId);
          opts.channel.retire(instanceId);
          return;
        }
        default:
          return fail("unknown");
      }
    };

    readLines(
      sock,
      (line) => {
        const m = parse(line);
        if (!m) return fail("json");
        if (!authed) {
          const presented = typeof m.token === "string" ? Buffer.from(m.token) : Buffer.alloc(0);
          if (m.t !== "auth" || presented.length !== token.length || !timingSafeEqual(presented, token))
            return fail("auth");
          authed = true;
          clearTimeout(timer);
          if (active && active !== sock) active.destroy();
          active = sock;
          write(sock, { t: "ready" });
          log("info", "machine bridge connected");
          return;
        }
        if (active !== sock) return fail("replaced");
        handle(m);
      },
      () => fail("line_too_long"),
    );
    sock.on("error", () => sock.destroy());
    sock.on("close", () => {
      clearTimeout(timer);
      sockets.delete(sock);
      if (active === sock) active = undefined;
      // Frames wait in the outbox for the runner to come back through a new bridge.
      for (const { instanceId, send } of conns.values()) opts.channel.detach(instanceId, send);
      conns.clear();
      instances.clear();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  try {
    chmodSync(opts.socketPath, 0o600);
  } catch {
    // Not every platform has modes on sockets (tests on Windows); the volume itself is 0700.
  }
  server.on("error", () => log("warn", "machine bridge listener failed"));

  return {
    connected: () => active !== undefined,
    stop: () =>
      new Promise<void>((resolve) => {
        for (const sock of sockets) sock.destroy();
        server.close(() => resolve());
      }),
  };
}

// ----------------------------------------------------------------------------------------------------------------
// Machine side

export interface ChannelBridgeClientOptions {
  readonly socketPath: string;
  readonly tokenPath: string;
  /** Instances the machine entry still knows (pending or active): the API retires the others on connect. */
  readonly instances: () => readonly string[];
  /** The bridge went down: the runner sockets must be closed with "try again". */
  readonly onDown: () => void;
  readonly log?: MachineLogger;
  readonly requestTimeoutMs?: number;
  readonly retryMs?: number;
}

interface Pending {
  readonly resolve: (message: Json) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface Conn {
  readonly instanceId: string;
  readonly send: (frame: ServerSessionFrame) => void;
  readonly control: ((frame: BrowserServerFrame) => void) | undefined;
}

export class BridgeDownError extends Error {
  constructor() {
    super("machine bridge down");
    this.name = "BridgeDownError";
  }
}

/** The machine entry's `ChannelPort`: every call goes to the API's channel through the bridge. */
export class ChannelBridgeClient implements ChannelPort {
  private sock: Socket | undefined;
  private ready = false;
  private stopped = false;
  private attempt = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private nextReq = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly conns = new Map<string, Conn>();
  private readonly log: MachineLogger;

  constructor(private readonly opts: ChannelBridgeClientOptions) {
    this.log = opts.log ?? (() => {});
  }

  /** Whether the bridge is authenticated and taking calls. */
  get up(): boolean {
    return this.ready;
  }

  start(): void {
    this.stopped = false;
    this.dial();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    this.sock?.destroy();
  }

  attach(
    botId: string,
    instanceId: string,
    lastAck: number,
    send: (frame: ServerSessionFrame) => void,
    control?: (frame: BrowserServerFrame) => void,
  ): Promise<boolean> {
    const conn = crypto.randomUUID();
    const request = this.request({ t: "attach", conn, botId, instanceId, lastAck });
    // Known before the answer: the API may send the frames this instance has not acknowledged before it.
    if (this.ready) this.conns.set(conn, { instanceId, send, control });
    return request.then(
      (res) => {
        if (res.ok !== true) this.conns.delete(conn);
        if (res.retry === true) throw new BridgeDownError();
        return res.ok === true;
      },
      (error: unknown) => {
        this.conns.delete(conn);
        throw error;
      },
    );
  }

  detach(instanceId: string, send?: (frame: ServerSessionFrame) => void): void {
    for (const [conn, entry] of this.conns) {
      if (entry.instanceId !== instanceId || (send !== undefined && entry.send !== send)) continue;
      this.conns.delete(conn);
      if (this.ready && this.sock) write(this.sock, { t: "detach", conn });
    }
  }

  retire(instanceId: string): void {
    for (const [conn, entry] of this.conns) if (entry.instanceId === instanceId) this.conns.delete(conn);
    // While down, the `sync` of the next connection retires it.
    if (this.ready && this.sock) write(this.sock, { t: "retire", instanceId });
  }

  async acknowledge(instanceId: string, seq: number): Promise<boolean> {
    return (await this.request({ t: "ack", instanceId, seq })).ok === true;
  }

  async runnerFrame(instanceId: string, frame: RunnerSessionFrame): Promise<void> {
    const res = await this.request({ t: "frame", instanceId, frame });
    if (res.ok !== true) throw new Error("frame not taken");
  }

  controlFrame(instanceId: string, frame: BrowserRunnerFrame): void {
    if (!this.ready || !this.sock) throw new BridgeDownError();
    write(this.sock, { t: "control", instanceId, frame });
  }

  // --------------------------------------------------------------------------------------------------------------

  private request(message: Json): Promise<Json> {
    const sock = this.sock;
    if (!this.ready || !sock) return Promise.reject(new BridgeDownError());
    const req = this.nextReq++;
    return new Promise<Json>((resolve, reject) => {
      const timer = setTimeout(() => {
        // An API that does not answer is as good as gone: fail closed and dial again.
        this.log("warn", "machine bridge request timed out");
        sock.destroy();
      }, this.opts.requestTimeoutMs ?? BRIDGE_REQUEST_TIMEOUT_MS);
      this.pending.set(req, { resolve, reject, timer });
      write(sock, { ...message, req });
    });
  }

  private dial(): void {
    if (this.stopped) return;
    let token: string;
    try {
      token = readFileSync(this.opts.tokenPath, "utf8").trim();
    } catch {
      this.schedule();
      return;
    }
    const sock = connect(this.opts.socketPath);
    this.sock = sock;
    sock.on("connect", () => {
      write(sock, { t: "auth", token });
    });
    readLines(
      sock,
      (line) => this.receive(sock, line),
      () => {
        this.log("warn", "machine bridge line too long");
        sock.destroy();
      },
    );
    sock.on("error", () => sock.destroy());
    sock.on("close", () => this.down(sock));
  }

  private receive(sock: Socket, line: string): void {
    const m = parse(line);
    if (!m) {
      sock.destroy();
      return;
    }
    switch (m.t) {
      case "ready":
        if (this.ready) return;
        this.ready = true;
        this.attempt = 0;
        write(sock, { t: "sync", instances: [...this.opts.instances()] });
        this.log("info", "machine bridge connected");
        return;
      case "res": {
        const req = typeof m.req === "number" ? m.req : -1;
        const entry = this.pending.get(req);
        if (!entry) return;
        this.pending.delete(req);
        clearTimeout(entry.timer);
        entry.resolve(m);
        return;
      }
      case "send": {
        const entry = typeof m.conn === "string" ? this.conns.get(m.conn) : undefined;
        if (!entry) return;
        const decoded = decodeServerFrame(JSON.stringify(m.frame ?? null));
        if (!decoded.ok) return;
        if (isServerSessionFrame(decoded.frame)) entry.send(decoded.frame);
        else if (isBrowserServerFrame(decoded.frame)) entry.control?.(decoded.frame);
        return;
      }
      default:
        sock.destroy();
    }
  }

  private down(sock: Socket): void {
    if (this.sock !== sock) return;
    const wasReady = this.ready;
    this.sock = undefined;
    this.ready = false;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new BridgeDownError());
    }
    this.pending.clear();
    this.conns.clear();
    if (wasReady) this.log("warn", "machine bridge down");
    try {
      this.opts.onDown();
    } catch {
      // The runner sockets close on their own heartbeat.
    }
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped) return;
    const base = this.opts.retryMs ?? 250;
    const delay = Math.min(MAX_RETRY_MS, base * 2 ** Math.min(this.attempt, 6));
    this.attempt++;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.dial(), delay);
  }
}
