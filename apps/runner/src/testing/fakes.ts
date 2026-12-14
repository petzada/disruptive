/** Test doubles for the machine channel: a fake clock and a scripted server socket. */
import type { Dial, Socket, SocketHandlers } from "../connection.ts";
import type { Scheduler } from "../scheduler.ts";

export const BOT_ID = "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9";
export const OTHER_BOT_ID = "6f7a8b9c-0d1e-4f2a-b3c4-d5e6f7a8b9c0";
export const INSTANCE_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
export const RUN_ID = "7d3f2a50-6a1e-4c1b-9f0e-2b6f4c1d8a11";
export const SESSION_ID = "0c9e8b7a-1d2e-4f30-8a4b-5c6d7e8f9a0b";
export const PROJECT_ID = "3b1f5e2d-4c6a-4d8e-9f0a-1b2c3d4e5f60";
export const CREDENTIAL = "synthetic-credential-0123456789abcdef";

export class FakeScheduler implements Scheduler {
  private time = 0;
  private nextHandle = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  now(): number {
    return this.time;
  }

  set(fn: () => void, ms: number): unknown {
    const handle = this.nextHandle++;
    this.timers.set(handle, { at: this.time + ms, fn });
    return handle;
  }

  clear(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  get pending(): number {
    return this.timers.size;
  }

  /** Moves the clock, firing due timers in order. */
  async advance(ms: number): Promise<void> {
    const target = this.time + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const entry of this.timers) if (entry[1].at <= target && (!next || entry[1].at < next[1].at)) next = entry;
      if (!next) break;
      this.timers.delete(next[0]);
      this.time = next[1].at;
      next[1].fn();
      await flush();
    }
    this.time = target;
    await flush();
  }
}

/** Lets queued microtasks and promise continuations run. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

export class FakeSocket implements Socket {
  readonly sent: Record<string, unknown>[] = [];
  closedWith: number | undefined | null = null;

  constructor(readonly handlers: SocketHandlers) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code?: number): void {
    if (this.closedWith !== null) return;
    this.closedWith = code;
  }

  get closed(): boolean {
    return this.closedWith !== null;
  }

  /** The server sends a frame. */
  receive(frame: unknown): void {
    this.handlers.onMessage(typeof frame === "string" ? frame : JSON.stringify(frame));
  }

  /** The server closes the socket. */
  serverClose(code: number): void {
    this.closedWith ??= code;
    this.handlers.onClose(code);
  }

  ofType(type: string): Record<string, unknown>[] {
    return this.sent.filter((frame) => frame.type === type);
  }
}

/** Opens fake sockets; each dial is kept, in order, and opens at once. */
export class FakeDialer {
  readonly sockets: FakeSocket[] = [];

  readonly dial: Dial = (_url, handlers) => {
    const socket = new FakeSocket(handlers);
    this.sockets.push(socket);
    queueMicrotask(() => handlers.onOpen());
    return socket;
  };

  get last(): FakeSocket {
    const socket = this.sockets.at(-1);
    if (!socket) throw new Error("no socket dialed");
    return socket;
  }
}

export const ready = (botId = BOT_ID, heartbeatMs = 10_000) => ({ v: 1, type: "ready", botId, heartbeatMs });

let frameCounter = 0;
export function frameId(): string {
  frameCounter++;
  return `00000000-0000-4000-8000-${frameCounter.toString(16).padStart(12, "0")}`;
}

export const serverFrame = (seq: number, type: string, payload: unknown, runId = RUN_ID, sessionId = SESSION_ID) => ({
  v: 1,
  id: frameId(),
  seq,
  type,
  runId,
  sessionId,
  payload,
});

export const sessionStart = (seq: number, kind = "claude", runId = RUN_ID) =>
  serverFrame(
    seq,
    "session.start",
    { projectId: PROJECT_ID, instructions: "seja breve", brain: { kind, model: "m" } },
    runId,
  );
