// Reserva de cérebro (#165): só configurada E autorizada, só antes de qualquer saída, nunca implícita.
import { describe, expect, test } from "bun:test";

import type { FallbackBrain } from "@disruptive/contracts/machine";
import { decodeServerFrame, isServerSessionFrame } from "@disruptive/contracts/machine";

import { type BrainDriver, type RunInfo, type RunIO, SessionHost } from "../sessions.ts";
import { anthropicText, brainRun, FakeProvider, MSG_1, MSG_2, syntheticCredentials, until } from "../testing/brains.ts";
import { recordingIo } from "../testing/claude.ts";
import { PROJECT_ID, RUN_ID, SESSION_ID } from "../testing/fakes.ts";
import { ApiBrainDriver } from "./api/driver.ts";
import { vaultPendingCredentials } from "./credentials.ts";
import { isActionRequired } from "./failures.ts";
import { BrainRouter } from "./router.ts";
import { BrainStore } from "./store.ts";

/** A driver the test drives by hand. */
class ManualDriver implements BrainDriver {
  readonly started: RunInfo[] = [];
  readonly messages: { runId: string; messageId: string; text: string }[] = [];
  io: RunIO | undefined;
  closed = false;

  start(run: RunInfo, io: RunIO): void {
    this.started.push(run);
    this.io = io;
  }

  message(runId: string, messageId: string, text: string): void {
    this.messages.push({ runId, messageId, text });
  }

  close(): void {
    this.closed = true;
  }
}

const CLAUDE = { kind: "claude", model: "claude-sonnet-5-5" } as const;
const RESERVE: FallbackBrain = { kind: "api", model: "anthropic/claude-haiku-5-5", authorized: true };

function setup() {
  const claude = new ManualDriver();
  const api = new ManualDriver();
  const acp = new ManualDriver();
  const router = new BrainRouter({ claude, api, acp });
  return { claude, api, acp, router };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("sem reserva", () => {
  test("a falha do cérebro principal termina o turno com o código dele (ação necessária)", async () => {
    const { router, claude, api } = setup();
    const { io, events } = recordingIo();
    const run = brainRun({ brain: CLAUDE });
    router.start(run, io);
    router.message(run.runId, MSG_1, "oi");
    claude.io?.failed("plan_limit");
    await tick();
    expect(events).toEqual([{ type: "failed", code: "plan_limit" }]);
    expect(isActionRequired("plan_limit")).toBe(true);
    expect(api.started).toHaveLength(0);
  });

  test("tipo sem driver falha com brain_unavailable", () => {
    const router = new BrainRouter({});
    const { io, events } = recordingIo();
    router.start(brainRun({ brain: CLAUDE }), io);
    expect(events).toEqual([{ type: "failed", code: "brain_unavailable" }]);
  });
});

describe("reserva não autorizada", () => {
  test("é recusada: reserve_unauthorized, e a reserva nunca sobe", async () => {
    const { router, claude, api } = setup();
    const { io, events } = recordingIo();
    const run = brainRun({ brain: CLAUDE, fallback: { ...RESERVE, authorized: false } });
    router.start(run, io);
    router.message(run.runId, MSG_1, "oi");
    claude.io?.failed("plan_limit");
    await tick();
    expect(events).toEqual([{ type: "failed", code: "reserve_unauthorized" }]);
    expect(isActionRequired("reserve_unauthorized")).toBe(true);
    expect(api.started).toHaveLength(0);
  });

  test("com o driver de API real: nenhuma chamada paga sai", async () => {
    const provider = new FakeProvider();
    const claude = new ManualDriver();
    const api = new ApiBrainDriver({
      credentials: syntheticCredentials(),
      store: BrainStore.inMemory(),
      fetch: provider.fetch,
    });
    const router = new BrainRouter({ claude, api });
    const { io, events } = recordingIo();
    const run = brainRun({ brain: CLAUDE, fallback: { ...RESERVE, authorized: false } });
    router.start(run, io);
    router.message(run.runId, MSG_1, "oi");
    claude.io?.failed("login_required");
    await tick();
    expect(events).toEqual([{ type: "failed", code: "reserve_unauthorized" }]);
    expect(provider.requests).toHaveLength(0);
  });
});

describe("reserva autorizada", () => {
  test("assume quando o principal falha antes de qualquer saída, com as mensagens do turno", async () => {
    const { router, claude, api } = setup();
    const { io, events } = recordingIo();
    const run = brainRun({ brain: CLAUDE, fallback: RESERVE, resumeId: "sessao-do-claude" });
    router.start(run, io);
    router.message(run.runId, MSG_1, "um");
    router.message(run.runId, MSG_2, "dois");
    claude.io?.failed("plan_limit");
    await tick();
    expect(api.started).toHaveLength(1);
    // Sem o resumeId do principal e sem reserva encadeada.
    expect(api.started[0]?.brain).toEqual({ kind: "api", model: "anthropic/claude-haiku-5-5" });
    expect(api.started[0]?.resumeId).toBeUndefined();
    expect(api.started[0]?.fallback).toBeUndefined();
    expect(api.messages.map((m) => m.text)).toEqual(["um", "dois"]);
    api.io?.delta("resposta da reserva");
    api.io?.usage("claude-haiku-5-5", 5, 3);
    api.io?.done("historico-da-reserva");
    expect(events).toEqual([
      { type: "delta", text: "resposta da reserva" },
      { type: "usage", model: "claude-haiku-5-5", inputTokens: 5, outputTokens: 3 },
      // O resumeId da sessão continua sendo o do cérebro principal.
      { type: "done" },
    ]);
    // Chamadas tardias do principal são ignoradas.
    claude.io?.delta("atrasado");
    expect(events).toHaveLength(3);
  });

  test("com o driver de API real e o Vault ainda vazio: a reserva falha fechado com credential_missing", async () => {
    const provider = new FakeProvider();
    const claude = new ManualDriver();
    const api = new ApiBrainDriver({
      credentials: vaultPendingCredentials,
      store: BrainStore.inMemory(),
      fetch: provider.fetch,
    });
    const router = new BrainRouter({ claude, api });
    const { io, events } = recordingIo();
    const run = brainRun({ brain: CLAUDE, fallback: RESERVE });
    router.start(run, io);
    router.message(run.runId, MSG_1, "oi");
    claude.io?.failed("plan_limit");
    await until(() => events.length > 0);
    expect(events).toEqual([{ type: "failed", code: "credential_missing" }]);
    expect(provider.requests).toHaveLength(0);
  });

  test("com o driver de API real e chave sintética: responde pela reserva", async () => {
    const provider = new FakeProvider().reply(() =>
      anthropicText(["pela reserva"], { input: 4, output: 2 }, "claude-haiku-5-5"),
    );
    const claude = new ManualDriver();
    const api = new ApiBrainDriver({
      credentials: syntheticCredentials(),
      store: BrainStore.inMemory(),
      fetch: provider.fetch,
    });
    const router = new BrainRouter({ claude, api });
    const { io, events } = recordingIo();
    const run = brainRun({ brain: CLAUDE, fallback: RESERVE });
    router.start(run, io);
    router.message(run.runId, MSG_1, "oi");
    claude.io?.failed("model_unavailable");
    await until(() => events.some((e) => e.type === "done" || e.type === "failed"));
    expect(events).toEqual([
      { type: "delta", text: "pela reserva" },
      { type: "usage", model: "claude-haiku-5-5", inputTokens: 4, outputTokens: 2 },
      { type: "done" },
    ]);
  });

  test("não assume depois de saída do principal, em falha fora da lista, nem após interrupção", async () => {
    for (const scenario of ["produced", "tool", "ineligible", "aborted"] as const) {
      const { router, claude, api } = setup();
      const { io, events } = recordingIo();
      const run = brainRun({ brain: CLAUDE, fallback: RESERVE });
      router.start(run, io);
      router.message(run.runId, MSG_1, "oi");
      let code = "provider_unavailable";
      if (scenario === "produced") claude.io?.delta("parcial");
      if (scenario === "tool") void claude.io?.requestTool("leitura", {});
      if (scenario === "ineligible") code = "tool_blocked";
      if (scenario === "aborted") run.controller.abort();
      claude.io?.failed(code);
      await tick();
      expect(api.started).toHaveLength(0);
      if (scenario !== "aborted") expect(events.at(-1)).toEqual({ type: "failed", code });
    }
  });

  test("reserva igual ao principal não troca nada; reserva que falha encerra com o código dela", async () => {
    const same = setup();
    const a = recordingIo();
    const r1 = brainRun({ brain: { kind: "api", model: RESERVE.model }, fallback: RESERVE });
    same.router.start(r1, a.io);
    same.api.io?.failed("plan_limit");
    await tick();
    expect(a.events).toEqual([{ type: "failed", code: "plan_limit" }]);
    expect(same.api.started).toHaveLength(1);

    const chain = setup();
    const b = recordingIo();
    const r2 = brainRun({ brain: CLAUDE, fallback: RESERVE });
    chain.router.start(r2, b.io);
    chain.router.message(r2.runId, MSG_1, "oi");
    chain.claude.io?.failed("plan_limit");
    await tick();
    chain.api.io?.failed("plan_limit");
    expect(b.events).toEqual([{ type: "failed", code: "plan_limit" }]);
    expect(chain.claude.started).toHaveLength(1);
  });

  test("close fecha cada driver uma vez", () => {
    const { router, claude, api, acp } = setup();
    router.close();
    expect([claude.closed, api.closed, acp.closed]).toEqual([true, true, true]);
  });
});

describe("SessionHost", () => {
  test("a reserva do session.start chega ao run", () => {
    const driver = new ManualDriver();
    const host = new SessionHost({ drivers: { claude: driver } });
    host.attach({ send: () => {} });
    const decoded = decodeServerFrame(
      JSON.stringify({
        v: 1,
        id: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
        seq: 1,
        type: "session.start",
        runId: RUN_ID,
        sessionId: SESSION_ID,
        payload: { projectId: PROJECT_ID, instructions: "", brain: CLAUDE, fallback: RESERVE },
      }),
    );
    if (!decoded.ok || !isServerSessionFrame(decoded.frame)) throw new Error("fixture does not decode");
    host.handle(decoded.frame);
    expect(driver.started[0]?.fallback).toEqual(RESERVE);
  });
});
