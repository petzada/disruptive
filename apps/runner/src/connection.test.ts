import { describe, expect, test } from "bun:test";

import { MachineCloseCode, READY_TIMEOUT_MS, type ServerSessionFrame } from "@disruptive/contracts/machine";

import {
  type ConnectionOutcome,
  HEALTHY_SESSION_MS,
  RECONNECT_MAX_MS,
  RECONNECT_MIN_MS,
  RunnerConnection,
  reconnectDelay,
} from "./connection.ts";
import {
  BOT_ID,
  CREDENTIAL,
  FakeDialer,
  FakeScheduler,
  flush,
  INSTANCE_ID,
  OTHER_BOT_ID,
  RUN_ID,
  ready,
  SESSION_ID,
  serverFrame,
  sessionStart,
} from "./testing/fakes.ts";

function setup(extra: { maxUnacked?: number } = {}) {
  return setupWith(undefined, extra);
}

function setupWith(onFrame: ((frame: ServerSessionFrame) => void) | undefined, extra: { maxUnacked?: number } = {}) {
  const dialer = new FakeDialer();
  const scheduler = new FakeScheduler();
  const received: ServerSessionFrame[] = [];
  let counter = 0;
  const connection = new RunnerConnection({
    url: "ws://bots-server/api/machines/connect",
    instanceId: INSTANCE_ID,
    botId: BOT_ID,
    credential: CREDENTIAL,
    onSessionFrame: (frame) => {
      received.push(frame);
      onFrame?.(frame);
    },
    dial: dialer.dial,
    scheduler,
    random: () => 0.5,
    newId: () => `00000000-0000-4000-9000-${(++counter).toString(16).padStart(12, "0")}`,
    ...extra,
  });
  let outcome: ConnectionOutcome | undefined;
  const done = connection.run().then((value) => {
    outcome = value;
    return value;
  });
  return { dialer, scheduler, connection, received, done, outcome: () => outcome };
}

async function connected(ctx: ReturnType<typeof setup>) {
  await flush();
  ctx.dialer.last.receive(ready());
  await flush();
}

describe("handshake", () => {
  test("hello goes first with the instance, the credential and the last ack; nothing else before ready", async () => {
    const ctx = setup();
    ctx.connection.send("delta", RUN_ID, SESSION_ID, { offset: 0, text: "cedo" });
    await flush();
    const socket = ctx.dialer.last;
    expect(socket.sent).toEqual([{ v: 1, type: "hello", instanceId: INSTANCE_ID, credential: CREDENTIAL, lastAck: 0 }]);
    socket.receive(ready());
    await flush();
    expect(socket.ofType("delta")).toHaveLength(1);
    ctx.connection.stop();
    expect((await ctx.done).reason).toBe("stopped");
    expect(socket.closedWith).toBe(MachineCloseCode.stopped);
  });

  test("a ready for another bot stops the runner for good", async () => {
    const ctx = setup();
    await flush();
    ctx.dialer.last.receive(ready(OTHER_BOT_ID));
    const outcome = await ctx.done;
    expect(outcome).toEqual({ reason: "identity_mismatch", exitCode: 4 });
    expect(ctx.dialer.last.closedWith).toBe(MachineCloseCode.identityMismatch);
    await ctx.scheduler.advance(RECONNECT_MAX_MS * 2);
    expect(ctx.dialer.sockets).toHaveLength(1);
  });

  test("identity is checked again on every reconnect", async () => {
    const ctx = setup();
    await connected(ctx);
    ctx.dialer.last.serverClose(1006);
    await flush();
    await ctx.scheduler.advance(RECONNECT_MIN_MS);
    expect(ctx.dialer.sockets).toHaveLength(2);
    ctx.dialer.last.receive(ready(OTHER_BOT_ID));
    expect((await ctx.done).reason).toBe("identity_mismatch");
  });

  test("another protocol version stops the runner", async () => {
    const ctx = setup();
    await flush();
    ctx.dialer.last.receive({ v: 2, type: "ready", botId: BOT_ID, heartbeatMs: 10_000 });
    expect(await ctx.done).toEqual({ reason: "version_mismatch", exitCode: 3 });
    expect(ctx.dialer.last.closedWith).toBe(MachineCloseCode.versionMismatch);
  });

  test.each([
    [MachineCloseCode.unauthenticated, "unauthenticated", 2],
    [MachineCloseCode.versionMismatch, "version_mismatch", 3],
    [MachineCloseCode.identityMismatch, "identity_mismatch", 4],
    [MachineCloseCode.replaced, "replaced", 0],
  ] as const)("server close %i ends the runner (%s)", async (code, reason, exitCode) => {
    const ctx = setup();
    await flush();
    ctx.dialer.last.serverClose(code);
    expect(await ctx.done).toEqual({ reason, exitCode });
    await ctx.scheduler.advance(RECONNECT_MAX_MS * 2);
    expect(ctx.dialer.sockets).toHaveLength(1);
  });

  test("a session frame before ready is a protocol violation and the runner dials again", async () => {
    const ctx = setup();
    await flush();
    ctx.dialer.last.receive(sessionStart(1));
    await flush();
    expect(ctx.dialer.last.closedWith).toBe(MachineCloseCode.protocolError);
    expect(ctx.received).toHaveLength(0);
    await ctx.scheduler.advance(RECONNECT_MIN_MS);
    expect(ctx.dialer.sockets).toHaveLength(2);
    ctx.connection.stop();
  });

  test("an invalid command after ready drops the socket without running anything", async () => {
    const ctx = setup();
    await connected(ctx);
    ctx.dialer.last.receive(serverFrame(1, "exec", { command: "id" }));
    await flush();
    expect(ctx.dialer.last.closedWith).toBe(MachineCloseCode.protocolError);
    expect(ctx.received).toHaveLength(0);
    expect(ctx.connection.lastProcessed).toBe(0);
    ctx.connection.stop();
  });

  test("no ready in time: drop and dial again", async () => {
    const ctx = setup();
    await flush();
    await ctx.scheduler.advance(READY_TIMEOUT_MS);
    expect(ctx.dialer.sockets[0]?.closed).toBe(true);
    await ctx.scheduler.advance(RECONNECT_MIN_MS);
    expect(ctx.dialer.sockets).toHaveLength(2);
    ctx.connection.stop();
  });
});

describe("acks and resume", () => {
  test("inbound frames are processed once, in order, and acknowledged cumulatively", async () => {
    const ctx = setup();
    await connected(ctx);
    const socket = ctx.dialer.last;
    socket.receive(sessionStart(1));
    socket.receive(serverFrame(2, "message", { messageId: SESSION_ID, text: "oi" }));
    socket.receive(sessionStart(1)); // repeated
    await flush();
    expect(ctx.received.map((frame) => frame.seq)).toEqual([1, 2]);
    expect(socket.ofType("ack").at(-1)).toEqual({ v: 1, type: "ack", seq: 2 });
    ctx.connection.stop();
  });

  test("a gap drops the socket; the next hello asks from the last processed seq", async () => {
    const ctx = setup();
    await connected(ctx);
    ctx.dialer.last.receive(sessionStart(1));
    ctx.dialer.last.receive(serverFrame(3, "interrupt", {}));
    await flush();
    expect(ctx.dialer.last.closedWith).toBe(MachineCloseCode.protocolError);
    expect(ctx.received.map((frame) => frame.seq)).toEqual([1]);
    await ctx.scheduler.advance(RECONNECT_MIN_MS);
    expect(ctx.dialer.sockets).toHaveLength(2);
    expect(ctx.dialer.last.sent[0]).toMatchObject({ type: "hello", lastAck: 1 });
    ctx.connection.stop();
  });

  test("unacknowledged frames go again after a reconnect, acknowledged ones do not", async () => {
    const ctx = setup();
    await connected(ctx);
    for (const text of ["a", "b", "c"]) ctx.connection.send("delta", RUN_ID, SESSION_ID, { offset: 0, text });
    const first = ctx.dialer.last;
    expect(first.ofType("delta").map((frame) => frame.seq)).toEqual([1, 2, 3]);
    first.receive({ v: 1, type: "ack", seq: 2 });
    expect(ctx.connection.unacked).toBe(1);
    first.serverClose(1006);
    await flush();
    ctx.connection.send("usage", RUN_ID, SESSION_ID, { model: "m", inputTokens: 1, outputTokens: 2 });
    await ctx.scheduler.advance(RECONNECT_MIN_MS);
    const second = ctx.dialer.last;
    expect(second).not.toBe(first);
    expect(second.sent).toHaveLength(1); // hello only, until ready
    second.receive(ready());
    await flush();
    expect(second.sent.slice(1).map((frame) => [frame.type, frame.seq])).toEqual([
      ["delta", 3],
      ["usage", 4],
    ]);
    ctx.connection.stop();
  });

  test("an ack beyond what was sent is a protocol violation", async () => {
    const ctx = setup();
    await connected(ctx);
    ctx.dialer.last.receive({ v: 1, type: "ack", seq: 5 });
    await flush();
    expect(ctx.dialer.last.closedWith).toBe(MachineCloseCode.protocolError);
    ctx.connection.stop();
  });

  test("a full backlog refuses new frames", async () => {
    const ctx = setup({ maxUnacked: 2 });
    ctx.connection.send("delta", RUN_ID, SESSION_ID, { offset: 0, text: "a" });
    ctx.connection.send("delta", RUN_ID, SESSION_ID, { offset: 1, text: "b" });
    expect(() => ctx.connection.send("delta", RUN_ID, SESSION_ID, { offset: 2, text: "c" })).toThrow();
    ctx.connection.stop();
  });
});

describe("heartbeat and backoff", () => {
  test("ping gets pong; two silent heartbeats drop the socket", async () => {
    const ctx = setup();
    await connected(ctx);
    const socket = ctx.dialer.last;
    socket.receive({ v: 1, type: "ping", at: 42 });
    expect(socket.ofType("pong")).toEqual([{ v: 1, type: "pong", at: 42 }]);
    await ctx.scheduler.advance(19_999);
    expect(socket.closed).toBe(false);
    await ctx.scheduler.advance(1);
    expect(socket.closed).toBe(true);
    ctx.connection.stop();
  });

  test("waits grow from 1 s to 30 s with jitter and reset after a healthy session", async () => {
    expect(reconnectDelay(0, () => 0.5)).toBe(1_000);
    expect(reconnectDelay(1, () => 0.5)).toBe(2_000);
    expect(reconnectDelay(10, () => 0.5)).toBe(30_000);
    expect(reconnectDelay(10, () => 1)).toBe(RECONNECT_MAX_MS);
    expect(reconnectDelay(0, () => 0)).toBe(RECONNECT_MIN_MS);

    const ctx = setup();
    await flush();
    ctx.dialer.last.serverClose(1006); // attempt 0: 1 s
    await flush();
    await ctx.scheduler.advance(999);
    expect(ctx.dialer.sockets).toHaveLength(1);
    await ctx.scheduler.advance(1);
    expect(ctx.dialer.sockets).toHaveLength(2);
    ctx.dialer.last.serverClose(1006); // attempt 1: 2 s
    await flush();
    await ctx.scheduler.advance(1_999);
    expect(ctx.dialer.sockets).toHaveLength(2);
    await ctx.scheduler.advance(1);
    expect(ctx.dialer.sockets).toHaveLength(3);

    ctx.dialer.last.receive(ready(BOT_ID, 60_000));
    await flush();
    await ctx.scheduler.advance(HEALTHY_SESSION_MS);
    ctx.dialer.last.serverClose(1006); // healthy: back to 1 s
    await flush();
    await ctx.scheduler.advance(1_000);
    expect(ctx.dialer.sockets).toHaveLength(4);
    ctx.connection.stop();
  });

  test("stop while waiting to reconnect ends run() at once", async () => {
    const ctx = setup();
    await flush();
    ctx.dialer.last.serverClose(1006);
    await flush();
    ctx.connection.stop();
    expect((await ctx.done).reason).toBe("stopped");
  });
});

describe("connection and session host together", () => {
  test("a session for a brain without driver fails through the reliable channel", async () => {
    const { SessionHost } = await import("./sessions.ts");
    const host = new SessionHost();
    const ctx = setupWith((frame) => host.handle(frame));
    host.attach(ctx.connection);
    await flush();
    ctx.dialer.last.receive(ready());
    ctx.dialer.last.receive(sessionStart(1, "api"));
    await flush();
    expect(ctx.dialer.last.ofType("failed")).toEqual([
      expect.objectContaining({ seq: 1, runId: RUN_ID, sessionId: SESSION_ID, payload: { code: "brain_unavailable" } }),
    ]);
    expect(ctx.dialer.last.ofType("ack").at(-1)).toEqual({ v: 1, type: "ack", seq: 1 });
    ctx.connection.stop();
  });
});
