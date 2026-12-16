// Canal tipado servidor → runner (#164): outbox com ack, reenvio após reconexão, deduplicação e perda de instância.
import { describe, expect, test } from "bun:test";

import { type ChannelEvent, MachineChannel } from "./channel.ts";
import type { RunnerSessionFrame, ServerSessionFrame } from "./contracts.ts";

const BOT = "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9";
const INSTANCE = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const NEW_INSTANCE = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const RUN = "7d3f2a50-6a1e-4c1b-9f0e-2b6f4c1d8a11";
const RUN_2 = "8e4a3b61-7b2f-4d2c-8a1f-3c7a5d2e9b22";
const SESSION = "0c9e8b7a-1d2e-4f30-8a4b-5c6d7e8f9a0b";
const PROJECT = "3b1f5e2d-4c6a-4d8e-9f0a-1b2c3d4e5f60";
const MSG = "c1000000-0000-4000-8000-000000000001";

const start = (runId = RUN) => ({
  runId,
  sessionId: SESSION,
  projectId: PROJECT,
  instructions: "prefixo",
  brain: { kind: "claude" as const, model: "claude-sonnet-5-5" },
});

function setup() {
  let ids = 0;
  const channel = new MachineChannel({
    newId: () => `00000000-0000-4000-8000-${(++ids).toString(16).padStart(12, "0")}`,
    maxUnacked: 5,
  });
  const events: ChannelEvent[] = [];
  channel.subscribe((e) => void events.push(e));
  const sent: ServerSessionFrame[] = [];
  return { channel, events, sent, send: (f: ServerSessionFrame) => void sent.push(f) };
}

let seq = 0;
const runner = (type: RunnerSessionFrame["type"], payload: unknown, runId = RUN): RunnerSessionFrame =>
  ({
    v: 1,
    id: `f0000000-0000-4000-8000-${(++seq).toString(16).padStart(12, "0")}`,
    seq,
    type,
    runId,
    sessionId: SESSION,
    payload,
  }) as RunnerSessionFrame;

describe("comandos", () => {
  test("bot sem runner conectado: offline, nada fica pendente", () => {
    const { channel } = setup();
    expect(channel.startRun(BOT, start())).toEqual({ ok: false, reason: "offline" });
  });

  test("session.start e message saem com seq crescente; repetidos não saem de novo", () => {
    const { channel, sent, send } = setup();
    expect(channel.attach(BOT, INSTANCE, 0, send)).toBe(true);
    expect(channel.startRun(BOT, start())).toEqual({ ok: true, duplicate: false });
    expect(channel.startRun(BOT, start())).toEqual({ ok: true, duplicate: true });
    expect(channel.message(BOT, RUN, SESSION, MSG, "oi")).toEqual({ ok: true, duplicate: false });
    expect(channel.message(BOT, RUN, SESSION, MSG, "oi")).toEqual({ ok: true, duplicate: true });
    expect(channel.interrupt(BOT, RUN, SESSION)).toEqual({ ok: true, duplicate: false });
    expect(channel.interrupt(BOT, RUN, SESSION)).toEqual({ ok: true, duplicate: true });
    expect(sent.map((f) => [f.seq, f.type])).toEqual([
      [1, "session.start"],
      [2, "message"],
      [3, "interrupt"],
    ]);
    // Sessão diferente para o mesmo run, ou run desconhecido, é recusado.
    expect(channel.message(BOT, RUN, PROJECT, MSG, "x")).toEqual({ ok: false, reason: "session_mismatch" });
    expect(channel.message(BOT, RUN_2, SESSION, MSG, "x")).toEqual({ ok: false, reason: "unknown_run" });
  });

  test("quadro fora do contrato nunca entra na outbox", () => {
    const { channel, sent, send } = setup();
    channel.attach(BOT, INSTANCE, 0, send);
    expect(channel.startRun(BOT, { ...start(), brain: { kind: "claude", model: "" } })).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(sent).toHaveLength(0);
  });

  test("outbox cheia recusa com backlog_full até o ack", () => {
    const { channel, send } = setup();
    channel.attach(BOT, INSTANCE, 0, send);
    channel.startRun(BOT, start());
    for (let i = 0; i < 4; i++) channel.message(BOT, RUN, SESSION, `e100000${i}-0000-4000-8000-000000000001`, "m");
    expect(channel.message(BOT, RUN, SESSION, MSG, "m")).toEqual({ ok: false, reason: "backlog_full" });
    expect(channel.acknowledge(INSTANCE, 5)).toBe(true);
    expect(channel.message(BOT, RUN, SESSION, MSG, "m")).toEqual({ ok: true, duplicate: false });
  });
});

describe("reconexão e ack", () => {
  test("mesma instância reconecta: reenvia só o que passou do lastAck", () => {
    const { channel, sent, send } = setup();
    channel.attach(BOT, INSTANCE, 0, send);
    channel.startRun(BOT, start());
    channel.message(BOT, RUN, SESSION, MSG, "oi");
    channel.detach(INSTANCE, send);
    channel.interrupt(BOT, RUN, SESSION); // fica na outbox enquanto o socket está fora
    expect(sent).toHaveLength(2);
    const again: ServerSessionFrame[] = [];
    expect(channel.attach(BOT, INSTANCE, 1, (f) => void again.push(f))).toBe(true);
    expect(again.map((f) => f.seq)).toEqual([2, 3]);
  });

  test("ack ou lastAck além do que foi enviado é erro de protocolo", () => {
    const { channel, send } = setup();
    channel.attach(BOT, INSTANCE, 0, send);
    channel.startRun(BOT, start());
    expect(channel.acknowledge(INSTANCE, 2)).toBe(false);
    expect(channel.attach(BOT, INSTANCE, 9, send)).toBe(false);
  });

  test("instância que o servidor não conhece continua a numeração depois do lastAck dela", () => {
    const { channel } = setup();
    const sent: ServerSessionFrame[] = [];
    expect(channel.attach(BOT, NEW_INSTANCE, 3, (f) => void sent.push(f))).toBe(true);
    channel.startRun(BOT, start());
    expect(sent.map((f) => f.seq)).toEqual([4]);
    expect(channel.acknowledge(NEW_INSTANCE, 4)).toBe(true);
  });

  test("instância nova não recebe quadros da anterior: os runs viram lost", () => {
    const { channel, events, send } = setup();
    channel.attach(BOT, INSTANCE, 0, send);
    channel.startRun(BOT, start());
    channel.message(BOT, RUN, SESSION, MSG, "oi");
    const fresh: ServerSessionFrame[] = [];
    expect(channel.attach(BOT, NEW_INSTANCE, 0, (f) => void fresh.push(f))).toBe(true);
    expect(fresh).toHaveLength(0);
    expect(events).toEqual([{ type: "lost", botId: BOT, runId: RUN, sessionId: SESSION }]);
    // Quadro atrasado da instância velha é ignorado.
    channel.runnerFrame(INSTANCE, runner("done", {}));
    expect(events).toHaveLength(1);
    // Um run novo recomeça o seq em 1 para a instância nova.
    channel.startRun(BOT, start(RUN_2));
    expect(fresh.map((f) => f.seq)).toEqual([1]);
  });

  test("instância aposentada (parada ou revogada) perde os runs", () => {
    const { channel, events, send } = setup();
    channel.attach(BOT, INSTANCE, 0, send);
    channel.startRun(BOT, start());
    channel.retire(INSTANCE);
    expect(events).toEqual([{ type: "lost", botId: BOT, runId: RUN, sessionId: SESSION }]);
    expect(channel.available(BOT)).toBe(false);
  });
});

describe("quadros do runner", () => {
  test("deltas em ordem por offset, uso, done uma vez; tardios são descartados", () => {
    const { channel, events, send } = setup();
    channel.attach(BOT, INSTANCE, 0, send);
    channel.startRun(BOT, start());
    channel.runnerFrame(INSTANCE, runner("delta", { offset: 0, text: "olá " }));
    channel.runnerFrame(INSTANCE, runner("delta", { offset: 0, text: "olá " }));
    channel.runnerFrame(INSTANCE, runner("delta", { offset: 99, text: "x" }));
    channel.runnerFrame(INSTANCE, runner("delta", { offset: 5, text: "mundo" }));
    channel.runnerFrame(INSTANCE, runner("usage", { model: "m", inputTokens: 3, outputTokens: 2 }));
    channel.runnerFrame(INSTANCE, runner("done", { resumeId: "cli-1" }));
    channel.runnerFrame(INSTANCE, runner("failed", { code: "x" }));
    expect(events.map((e) => e.type)).toEqual(["delta", "delta", "usage", "done"]);
    expect(events[1]).toMatchObject({ offset: 5, text: "mundo" });
    expect(channel.startRun(BOT, start())).toEqual({ ok: false, reason: "finished" });
  });

  test("tool.request é negado enquanto a política M2-07 não existe, uma vez por callId", () => {
    const { channel, sent, send } = setup();
    channel.attach(BOT, INSTANCE, 0, send);
    channel.startRun(BOT, start());
    channel.runnerFrame(INSTANCE, runner("tool.request", { callId: "call-1", name: "web.fetch", args: {} }));
    channel.runnerFrame(INSTANCE, runner("tool.request", { callId: "call-1", name: "web.fetch", args: {} }));
    const results = sent.filter((f) => f.type === "tool.result");
    expect(results).toHaveLength(1);
    expect(results[0]?.payload).toEqual({ callId: "call-1", outcome: "denied" });
  });

  test("decideTool assíncrono: undefined retém a chamada até toolResult; rejeição falha fechada com denied", async () => {
    const sent: ServerSessionFrame[] = [];
    const channel = new MachineChannel({
      decideTool: async (call) => {
        if (call.callId === "call-pending") return undefined;
        if (call.callId === "call-boom") throw new Error("db_down");
        return { outcome: "allowed", result: { ok: true } };
      },
    });
    channel.attach(BOT, INSTANCE, 0, (f) => void sent.push(f));
    channel.startRun(BOT, start());
    channel.runnerFrame(INSTANCE, runner("tool.request", { callId: "call-pending", name: "billing.charge", args: {} }));
    channel.runnerFrame(INSTANCE, runner("tool.request", { callId: "call-boom", name: "memory.search", args: {} }));
    await Bun.sleep(10);
    expect(sent.filter((f) => f.type === "tool.result").map((f) => f.payload)).toEqual([
      { callId: "call-boom", outcome: "denied" },
    ]);
    expect(channel.toolResult(BOT, RUN, SESSION, "call-pending", "denied")).toEqual({ ok: true, duplicate: false });
    expect(sent.filter((f) => f.type === "tool.result").map((f) => f.payload)).toEqual([
      { callId: "call-boom", outcome: "denied" },
      { callId: "call-pending", outcome: "denied" },
    ]);
  });

  test("quadro de run que o servidor não iniciou nunca é repassado", () => {
    const { channel, events, send } = setup();
    channel.attach(BOT, INSTANCE, 0, send);
    channel.runnerFrame(INSTANCE, runner("delta", { offset: 0, text: "injetado" }, RUN_2));
    expect(events).toHaveLength(0);
  });

  test("listener que lança não muda o estado: o quadro reenviado é processado", () => {
    const { channel, send } = setup();
    channel.attach(BOT, INSTANCE, 0, send);
    channel.startRun(BOT, start());
    let fail = true;
    const seen: string[] = [];
    channel.subscribe((e) => {
      if (fail) throw new Error("db fora");
      seen.push(e.type);
    });
    const done = runner("done", { resumeId: "cli-1" });
    expect(() => channel.runnerFrame(INSTANCE, done)).toThrow();
    fail = false;
    channel.runnerFrame(INSTANCE, done);
    expect(seen).toEqual(["done"]);
  });
});
