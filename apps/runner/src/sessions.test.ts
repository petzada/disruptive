import { describe, expect, test } from "bun:test";

import { decodeServerFrame, isServerSessionFrame, type ServerSessionFrame } from "@disruptive/contracts/machine";

import { BacklogFullError } from "./connection.ts";
import { createToolPolicy } from "./policy.ts";
import { type BrainDriver, type RunInfo, type RunIO, SessionHost, type ToolSettlement } from "./sessions.ts";
import { PROJECT_ID, RUN_ID, SESSION_ID, serverFrame, sessionStart } from "./testing/fakes.ts";

const OTHER_RUN = "8e4a3b61-7b2f-4d2c-8a1f-3c7a5d2e9b22";

function frame(raw: unknown): ServerSessionFrame {
  const decoded = decodeServerFrame(JSON.stringify(raw));
  if (!decoded.ok || !isServerSessionFrame(decoded.frame)) throw new Error("fixture does not decode");
  return decoded.frame;
}

class RecordingDriver implements BrainDriver {
  readonly started: RunInfo[] = [];
  readonly messages: string[] = [];
  io: RunIO | undefined;

  start(run: RunInfo, io: RunIO): void {
    this.started.push(run);
    this.io = io;
  }

  message(_runId: string, _messageId: string, text: string): void {
    this.messages.push(text);
  }
}

function setup(policy = createToolPolicy({})) {
  const sent: { type: string; runId: string; sessionId: string; payload: unknown }[] = [];
  const driver = new RecordingDriver();
  let calls = 0;
  const host = new SessionHost({ drivers: { claude: driver }, policy, newCallId: () => `call-${++calls}` });
  host.attach({ send: (type, runId, sessionId, payload) => void sent.push({ type, runId, sessionId, payload }) });
  return { host, sent, driver };
}

describe("session commands", () => {
  test("vincula o cliente git ao turno e cancela no fim da sessão", async () => {
    const driver = new RecordingDriver();
    const host = new SessionHost({
      drivers: { claude: driver },
      git: (run) => {
        expect(run).toMatchObject({ runId: RUN_ID, sessionId: SESSION_ID, projectId: PROJECT_ID });
        return async () => ({ ok: !run.signal.aborted, stderr: "" });
      },
    });
    host.attach({ send: () => {} });
    host.handle(frame(sessionStart(1)));
    const git = driver.started[0]?.git;
    expect((await git?.({ action: "fetch", repo: "a/b" }))?.ok).toBe(true);
    host.abortAll();
    expect((await git?.({ action: "fetch", repo: "a/b" }))?.ok).toBe(false);
  });
  test("session.start runs once per runId, even when repeated after it finished", () => {
    const { host, driver, sent } = setup();
    host.handle(frame(sessionStart(1)));
    host.handle(frame(sessionStart(2)));
    expect(driver.started).toHaveLength(1);
    expect(driver.started[0]).toMatchObject({ runId: RUN_ID, sessionId: SESSION_ID, projectId: PROJECT_ID });
    driver.io?.done("resume-1");
    host.handle(frame(sessionStart(3)));
    expect(driver.started).toHaveLength(1);
    expect(sent).toEqual([{ type: "done", runId: RUN_ID, sessionId: SESSION_ID, payload: { resumeId: "resume-1" } }]);
  });

  test("a brain without a driver fails at once and runs nothing", () => {
    const { host, sent } = setup();
    host.handle(frame(sessionStart(1, "acp")));
    expect(sent).toEqual([
      { type: "failed", runId: RUN_ID, sessionId: SESSION_ID, payload: { code: "brain_unavailable" } },
    ]);
    expect(host.runs).toBe(0);
  });

  test("messages reach the running session only", () => {
    const { host, driver, sent } = setup();
    host.handle(frame(sessionStart(1)));
    host.handle(frame(serverFrame(2, "message", { messageId: PROJECT_ID, text: "oi" })));
    host.handle(frame(serverFrame(3, "message", { messageId: PROJECT_ID, text: "x" }, OTHER_RUN)));
    host.handle(frame(serverFrame(4, "message", { messageId: PROJECT_ID, text: "y" }, RUN_ID, PROJECT_ID)));
    expect(driver.messages).toEqual(["oi"]);
    expect(sent.map((s) => (s.payload as { code: string }).code)).toEqual(["unknown_run", "session_mismatch"]);
  });

  test("interrupt aborts the run once and later output is dropped", () => {
    const { host, driver, sent } = setup();
    host.handle(frame(sessionStart(1)));
    const run = driver.started[0];
    host.handle(frame(serverFrame(2, "interrupt", {})));
    host.handle(frame(serverFrame(3, "interrupt", {})));
    expect(run?.signal.aborted).toBe(true);
    driver.io?.delta("tarde demais");
    driver.io?.done();
    expect(sent).toEqual([{ type: "failed", runId: RUN_ID, sessionId: SESSION_ID, payload: { code: "interrupted" } }]);
  });

  test("delta offsets count UTF-8 bytes", () => {
    const { host, driver, sent } = setup();
    host.handle(frame(sessionStart(1)));
    driver.io?.delta("olá");
    driver.io?.delta("!");
    expect(sent.map((s) => s.payload)).toEqual([
      { offset: 0, text: "olá" },
      { offset: 4, text: "!" },
    ]);
  });

  test("a driver's failure code is kept short and never free text", () => {
    const { host, driver, sent } = setup();
    host.handle(frame(sessionStart(1)));
    driver.io?.failed("Error: token sk-123 rejected");
    expect(sent.at(-1)?.payload).toEqual({ code: "brain_error" });
  });
});

describe("tools", () => {
  test("without a policy nothing is sent to the server", async () => {
    const { host, driver, sent } = setup();
    host.handle(frame(sessionStart(1)));
    const settlement = await driver.io?.requestTool("web.fetch", { url: "https://example.com" });
    expect(settlement).toEqual({ outcome: "blocked", reason: "not_in_policy" });
    expect(sent).toHaveLength(0);
  });

  test("host commands are blocked before the server is asked", async () => {
    const { host, driver, sent } = setup(createToolPolicy({ "web.fetch": {} }));
    host.handle(frame(sessionStart(1)));
    expect(await driver.io?.requestTool("bash", { command: "id" })).toEqual({
      outcome: "blocked",
      reason: "host_command",
    });
    expect(sent).toHaveLength(0);
  });

  test("an allowed tool waits for tool.result, matched by callId, settled once", async () => {
    const { host, driver, sent } = setup(createToolPolicy({ "web.fetch": {} }));
    host.handle(frame(sessionStart(1)));
    let settled: ToolSettlement | undefined;
    void driver.io?.requestTool("web.fetch", { url: "https://example.com" }).then((s) => {
      settled = s;
    });
    expect(sent).toEqual([
      {
        type: "tool.request",
        runId: RUN_ID,
        sessionId: SESSION_ID,
        payload: { callId: "call-1", name: "web.fetch", args: { url: "https://example.com" } },
      },
    ]);
    host.handle(frame(serverFrame(2, "tool.result", { callId: "other", outcome: "allowed", result: 1 })));
    await Promise.resolve();
    expect(settled).toBeUndefined();
    host.handle(
      frame(serverFrame(3, "tool.result", { callId: "call-1", outcome: "allowed", result: { status: 200 } })),
    );
    host.handle(frame(serverFrame(4, "tool.result", { callId: "call-1", outcome: "denied" })));
    await Promise.resolve();
    expect(settled).toEqual({ outcome: "allowed", result: { status: 200 } });
  });

  test("pending calls expire when the run is interrupted", async () => {
    const { host, driver } = setup(createToolPolicy({ "web.fetch": {} }));
    host.handle(frame(sessionStart(1)));
    const pending = driver.io?.requestTool("web.fetch", {});
    host.handle(frame(serverFrame(2, "interrupt", {})));
    expect(await pending).toEqual({ outcome: "expired" });
  });

  test("a full backlog fails the run locally", () => {
    const driver = new RecordingDriver();
    const host = new SessionHost({ drivers: { claude: driver } });
    host.attach({
      send: () => {
        throw new Error("backlog full");
      },
    });
    host.handle(frame(sessionStart(1)));
    driver.io?.delta("x");
    expect(driver.started[0]?.signal.aborted).toBe(true);
    expect(host.runs).toBe(0);
  });
});

describe("replays and full backlog", () => {
  test("a reply that cannot be queued changes nothing, so the replayed frame replies once", () => {
    const sent: string[] = [];
    let refuse = true;
    const host = new SessionHost();
    host.attach({
      send: (type) => {
        if (refuse) throw new Error("not queued");
        sent.push(type);
      },
    });
    expect(() => host.handle(frame(sessionStart(1, "acp")))).toThrow();
    refuse = false;
    host.handle(frame(sessionStart(1, "acp")));
    host.handle(frame(sessionStart(1, "acp")));
    expect(sent).toEqual(["failed"]);
  });

  test("a replayed message reaches the driver once", () => {
    const { host, driver } = setup();
    host.handle(frame(sessionStart(1)));
    const message = serverFrame(2, "message", { messageId: PROJECT_ID, text: "oi" });
    host.handle(frame(message));
    host.handle(frame(message));
    expect(driver.messages).toEqual(["oi"]);
  });

  test("output that does not fit the backlog ends the run with backlog_full, and that result is queued", () => {
    const sent: { type: string; payload: unknown }[] = [];
    const driver = new RecordingDriver();
    const host = new SessionHost({ drivers: { claude: driver } });
    host.attach({
      send: (type, _runId, _sessionId, payload) => {
        if (type === "delta") throw new BacklogFullError();
        sent.push({ type, payload });
      },
    });
    host.handle(frame(sessionStart(1)));
    driver.io?.delta("x");
    expect(sent).toEqual([{ type: "failed", payload: { code: "backlog_full" } }]);
    expect(driver.started[0]?.signal.aborted).toBe(true);
    expect(host.runs).toBe(0);
  });

  test("an output frame outside the contract ends the run with invalid_output", () => {
    const sent: { type: string; payload: unknown }[] = [];
    const driver = new RecordingDriver();
    const host = new SessionHost({ drivers: { claude: driver } });
    host.attach({
      send: (type, _runId, _sessionId, payload) => {
        if (type === "usage") throw new Error("invalid frame");
        sent.push({ type, payload });
      },
    });
    host.handle(frame(sessionStart(1)));
    driver.io?.usage("m", 1, 1);
    expect(sent).toEqual([{ type: "failed", payload: { code: "invalid_output" } }]);
  });

  test("a poison frame fails its run once with runner_error", () => {
    const { host, sent, driver } = setup();
    host.handle(frame(sessionStart(1)));
    const message = frame(serverFrame(2, "message", { messageId: PROJECT_ID, text: "oi" }));
    host.poison(message);
    host.poison(message);
    expect(driver.started[0]?.signal.aborted).toBe(true);
    expect(sent).toEqual([{ type: "failed", runId: RUN_ID, sessionId: SESSION_ID, payload: { code: "runner_error" } }]);
    host.poison(frame(sessionStart(3, "claude", OTHER_RUN)));
    expect(sent.at(-1)).toEqual({
      type: "failed",
      runId: OTHER_RUN,
      sessionId: SESSION_ID,
      payload: { code: "runner_error" },
    });
    host.handle(frame(sessionStart(4, "claude", OTHER_RUN)));
    expect(driver.started).toHaveLength(1);
  });

  test("an invalid resume id from the driver is dropped, not sent", () => {
    const { host, driver, sent } = setup();
    host.handle(frame(sessionStart(1)));
    driver.io?.done("não é um id válido");
    expect(sent).toEqual([{ type: "done", runId: RUN_ID, sessionId: SESSION_ID, payload: {} }]);
  });
});

describe("tool call escrita como texto (issue #347)", () => {
  const LT = "<";
  test("não chega crua à DM: sai do delta, o resto segue com offsets certos e o log só conta", () => {
    const sent: { type: string; payload: unknown }[] = [];
    const logs: { msg: string; fields?: Record<string, unknown> }[] = [];
    const driver = new RecordingDriver();
    const host = new SessionHost({
      drivers: { claude: driver },
      log: (_level, msg, fields) => void logs.push(fields ? { msg, fields } : { msg }),
    });
    host.attach({ send: (type, _runId, _sessionId, payload) => void sent.push({ type, payload }) });
    host.handle(frame(sessionStart(1)));
    const io = driver.io;
    io?.delta("Vou salvar. ");
    io?.delta(`${LT}function_calls>${LT}invoke name="Write">`);
    io?.delta(`segredo${LT}/invoke>${LT}/function_calls>`);
    io?.delta("Pronto, veja ");
    io?.delta(`${LT}b`);
    io?.done("resume-1");
    expect(sent).toEqual([
      { type: "delta", payload: { offset: 0, text: "Vou salvar. " } },
      { type: "delta", payload: { offset: 12, text: "Pronto, veja " } },
      { type: "delta", payload: { offset: 25, text: `${LT}b` } },
      { type: "done", payload: { resumeId: "resume-1" } },
    ]);
    const entry = logs.find((l) => l.msg === "tool-call markup removed from the answer");
    expect(entry?.fields).toEqual({ runId: RUN_ID, blocks: 1 });
    expect(JSON.stringify(logs)).not.toContain("segredo");
  });
});
