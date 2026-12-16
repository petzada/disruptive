import { describe, expect, test } from "bun:test";

import {
  decodeRunnerFrame,
  decodeServerFrame,
  FINAL_CLOSE_CODES,
  isServerSessionFrame,
  MACHINE_PROTOCOL_VERSION,
  MAX_MACHINE_FRAME_CHARS,
  MAX_SESSION_TOOLS,
  MAX_SESSION_TOOLS_JSON_CHARS,
  MAX_TEXT_CHARS,
  MAX_TEXT_JSON_CHARS,
  MachineCloseCode,
  splitText,
} from "../src/machine/index.ts";

const RUN = "7d3f2a50-6a1e-4c1b-9f0e-2b6f4c1d8a11";
const SESSION = "0c9e8b7a-1d2e-4f30-8a4b-5c6d7e8f9a0b";
const PROJECT = "3b1f5e2d-4c6a-4d8e-9f0a-1b2c3d4e5f60";
const FRAME = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const BOT = "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9";

const session = (type: string, payload: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ v: 1, id: FRAME, seq: 1, type, runId: RUN, sessionId: SESSION, payload, ...extra });

describe("server frames the runner accepts", () => {
  test("ready, ack, ping and the four session commands", () => {
    const frames = [
      JSON.stringify({ v: 1, type: "ready", botId: BOT, heartbeatMs: 25_000 }),
      JSON.stringify({ v: 1, type: "ack", seq: 0 }),
      JSON.stringify({ v: 1, type: "ping", at: 1 }),
      session("session.start", { projectId: PROJECT, instructions: "oi", brain: { kind: "claude", model: "x" } }),
      session("session.start", {
        projectId: PROJECT,
        instructions: "",
        brain: { kind: "acp", model: "gemini" },
        resumeId: "abc-123",
      }),
      session("message", { messageId: FRAME, text: "olá" }),
      session("interrupt", {}),
      session("tool.result", { callId: "toolu_01", outcome: "allowed", result: { ok: true } }),
      session("tool.result", { callId: "toolu_01", outcome: "denied" }),
    ];
    for (const raw of frames) expect(decodeServerFrame(raw).ok).toBe(true);
  });
});

describe("version", () => {
  test("any v other than 1 is a version mismatch, before the rest is read", () => {
    for (const v of [0, 2, "1", null]) {
      const result = decodeServerFrame(JSON.stringify({ v, type: "ready", botId: BOT, heartbeatMs: 25_000 }));
      expect(result).toEqual({ ok: false, reason: "version_mismatch" });
    }
    expect(decodeRunnerFrame(JSON.stringify({ type: "pong", at: 1 }))).toEqual({
      ok: false,
      reason: "version_mismatch",
    });
    expect(MACHINE_PROTOCOL_VERSION).toBe(1);
  });
});

describe("commands outside the contract", () => {
  test("generic host commands, installers and desktop frames do not decode", () => {
    for (const type of [
      "exec",
      "shell",
      "command",
      "install",
      "update",
      "vnc.start",
      "desktop",
      "request",
      "welcome",
    ]) {
      expect(decodeServerFrame(session(type, { command: "id" }))).toEqual({ ok: false, reason: "invalid_frame" });
    }
  });

  test("a runner cannot send server commands, nor the server runner frames", () => {
    expect(
      decodeRunnerFrame(
        session("session.start", { projectId: PROJECT, instructions: "", brain: { kind: "api", model: "m" } }),
      ).ok,
    ).toBe(false);
    expect(decodeServerFrame(session("delta", { offset: 0, text: "x" })).ok).toBe(false);
  });

  test("unknown keys are refused, not stripped", () => {
    expect(decodeServerFrame(session("interrupt", {}, { command: "rm -rf /" })).ok).toBe(false);
    expect(decodeServerFrame(session("message", { messageId: FRAME, text: "x", exec: "id" })).ok).toBe(false);
    expect(
      decodeServerFrame(JSON.stringify({ v: 1, type: "ready", botId: BOT, heartbeatMs: 25_000, vnc: true })).ok,
    ).toBe(false);
  });

  test("unknown brain kinds and tool outcomes are refused", () => {
    expect(
      decodeServerFrame(
        session("session.start", { projectId: PROJECT, instructions: "", brain: { kind: "shell", model: "x" } }),
      ).ok,
    ).toBe(false);
    expect(decodeServerFrame(session("tool.result", { callId: "c1", outcome: "maybe" })).ok).toBe(false);
  });

  test("a reserve brain is optional, typed and always says whether the owner authorized it", () => {
    const start = (fallback: unknown) =>
      decodeServerFrame(
        session("session.start", {
          projectId: PROJECT,
          instructions: "",
          brain: { kind: "claude", model: "claude-sonnet-5-5" },
          fallback,
        }),
      ).ok;
    expect(start({ kind: "api", model: "anthropic/claude-haiku-5-5", authorized: true })).toBe(true);
    expect(start({ kind: "api", model: "anthropic/claude-haiku-5-5", authorized: false })).toBe(true);
    expect(start({ kind: "api", model: "anthropic/claude-haiku-5-5" })).toBe(false);
    expect(start({ kind: "shell", model: "x", authorized: true })).toBe(false);
    expect(start({ kind: "api", model: "m", authorized: true, apiKey: "sk-x" })).toBe(false);
  });
});

describe("identity and envelope", () => {
  test("hello needs a UUID instance, a credential and a cumulative ack", () => {
    const hello = { v: 1, type: "hello", instanceId: FRAME, credential: "x".repeat(32), lastAck: 0 };
    expect(decodeRunnerFrame(JSON.stringify(hello)).ok).toBe(true);
    expect(decodeRunnerFrame(JSON.stringify({ ...hello, instanceId: "bot-1" })).ok).toBe(false);
    expect(decodeRunnerFrame(JSON.stringify({ ...hello, credential: "short" })).ok).toBe(false);
    expect(decodeRunnerFrame(JSON.stringify({ ...hello, lastAck: -1 })).ok).toBe(false);
    expect(decodeRunnerFrame(JSON.stringify({ ...hello, lastAck: 1.5 })).ok).toBe(false);
  });

  test("ready needs a UUID bot and a sane heartbeat", () => {
    const ready = { v: 1, type: "ready", botId: BOT, heartbeatMs: 25_000 };
    expect(decodeServerFrame(JSON.stringify({ ...ready, botId: "outro-bot" })).ok).toBe(false);
    expect(decodeServerFrame(JSON.stringify({ ...ready, heartbeatMs: 10 })).ok).toBe(false);
  });

  test("session frames need UUID ids and a positive integer seq", () => {
    expect(decodeServerFrame(session("interrupt", {}, { runId: "r1" })).ok).toBe(false);
    expect(decodeServerFrame(session("interrupt", {}, { seq: 0 })).ok).toBe(false);
    expect(decodeServerFrame(session("interrupt", {}, { seq: 2 ** 53 })).ok).toBe(false);
  });

  test("tool requests carry a plain name and object arguments", () => {
    expect(decodeRunnerFrame(session("tool.request", { callId: "c1", name: "web.fetch", args: { url: "x" } })).ok).toBe(
      true,
    );
    expect(decodeRunnerFrame(session("tool.request", { callId: "c1", name: "Rm -rf", args: {} })).ok).toBe(false);
    expect(decodeRunnerFrame(session("tool.request", { callId: "c1", name: "x", args: ["a"] })).ok).toBe(false);
    expect(decodeRunnerFrame(session("failed", { code: "Provider said: secret" })).ok).toBe(false);
  });
});

describe("raw input", () => {
  test("invalid JSON, non-objects and oversized frames", () => {
    expect(decodeServerFrame("{")).toEqual({ ok: false, reason: "invalid_json" });
    expect(decodeServerFrame("[]")).toEqual({ ok: false, reason: "invalid_frame" });
    expect(decodeServerFrame("null")).toEqual({ ok: false, reason: "invalid_frame" });
    expect(decodeServerFrame(" ".repeat(MAX_MACHINE_FRAME_CHARS + 1))).toEqual({ ok: false, reason: "too_large" });
  });

  test("final close codes", () => {
    expect(FINAL_CLOSE_CODES.has(MachineCloseCode.unauthenticated)).toBe(true);
    expect(FINAL_CLOSE_CODES.has(MachineCloseCode.versionMismatch)).toBe(true);
    expect(FINAL_CLOSE_CODES.has(MachineCloseCode.identityMismatch)).toBe(true);
    expect(FINAL_CLOSE_CODES.has(MachineCloseCode.protocolError)).toBe(false);
  });
});

describe("session frames", () => {
  test("an ack carries seq but is not a session frame", () => {
    const ack = decodeServerFrame(JSON.stringify({ v: 1, type: "ack", seq: 3 }));
    const interrupt = decodeServerFrame(session("interrupt", {}));
    if (!ack.ok || !interrupt.ok) throw new Error("fixtures must decode");
    expect(isServerSessionFrame(ack.frame)).toBe(false);
    expect(isServerSessionFrame(interrupt.frame)).toBe(true);
  });
});

describe("splitText", () => {
  const escaped = (text: string) => JSON.stringify(text).length - 2;

  test("control characters are split by their escaped size, so every delta frame decodes", () => {
    const text = "\u0001".repeat(MAX_TEXT_CHARS);
    const pieces = splitText(text);
    expect(pieces.join("")).toBe(text);
    for (const piece of pieces) {
      expect(escaped(piece)).toBeLessThanOrEqual(MAX_TEXT_JSON_CHARS);
      expect(piece.length).toBeLessThanOrEqual(MAX_TEXT_CHARS);
      expect(decodeRunnerFrame(session("delta", { offset: 0, text: piece })).ok).toBe(true);
    }
  });

  test("never cuts a surrogate pair, and counts lone surrogates escaped", () => {
    const text = "a😀".repeat(10);
    const pieces = splitText(text, 4, 100);
    expect(pieces.join("")).toBe(text);
    for (const piece of pieces) {
      const last = piece.charCodeAt(piece.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
      expect(piece.length).toBeLessThanOrEqual(4);
    }
    expect(splitText("\ud800\ud800", 10, 6)).toEqual(["\ud800", "\ud800"]);
    expect(splitText('""""', 10, 6)).toEqual(['"""', '"']);
    expect(splitText("")).toEqual([]);
  });

  test("plain text within limits stays whole", () => {
    expect(splitText("olá, mundo")).toEqual(["olá, mundo"]);
  });
});

describe("M4 · base de ferramentas (aditivo)", () => {
  const brain = { kind: "claude", model: "x" };
  const spec = (name: string) => ({ name, description: "d", inputSchema: { type: "object" } });

  test("session.start aceita tools e tool.result aceita untrusted, source e executeLocally", () => {
    const frames = [
      session("session.start", { projectId: PROJECT, instructions: "", brain, tools: [spec("git.open_pr")] }),
      session("session.start", { projectId: PROJECT, instructions: "", brain, tools: [] }),
      session("tool.result", {
        callId: "c1",
        outcome: "allowed",
        result: { text: "x" },
        untrusted: true,
        source: "mcp:linear",
      }),
      session("tool.result", { callId: "c2", outcome: "allowed", executeLocally: true }),
    ];
    for (const raw of frames) expect(decodeServerFrame(raw).ok).toBe(true);
  });

  test("lista de ferramentas fora do contrato é recusada", () => {
    const tooMany = Array.from({ length: MAX_SESSION_TOOLS + 1 }, (_, i) => spec(`t${i}.x`));
    const tooBig = [{ ...spec("a.b"), description: "x".repeat(4001) }];
    const huge = Array.from({ length: 100 }, (_, i) => ({
      ...spec(`t${i}.x`),
      inputSchema: { type: "object", blob: "x".repeat(3000) },
    }));
    expect(JSON.stringify(huge).length).toBeGreaterThan(MAX_SESSION_TOOLS_JSON_CHARS);
    for (const tools of [tooMany, tooBig, huge, [spec("a.b"), spec("a.b")], [spec("Bash")], [spec("rm -rf")]])
      expect(
        decodeServerFrame(session("session.start", { projectId: PROJECT, instructions: "", brain, tools })).ok,
      ).toBe(false);
    for (const extra of [{ untrusted: false }, { source: "Web Page" }, { executeLocally: false }])
      expect(decodeServerFrame(session("tool.result", { callId: "c1", outcome: "allowed", ...extra })).ok).toBe(false);
  });
});
