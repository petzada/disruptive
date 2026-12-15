// Juízes de fim de turno (#166): continuidade, pergunta e redação, falha segura, limite de continuações sem loop,
// interrupção e correlação de eventos ao pedido certo. Avaliador simulado: nenhum modelo nem API é chamado.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { TurnEvent, TurnRequest, TurnStart } from "../coordinator.ts";
import { CONTINUE_NUDGE, decideTurnEnd, MAX_CONTINUATIONS } from "./decide.ts";
import { askWithin, JudgeOutputError, JudgeTimeoutError, readChoice } from "./evaluator.ts";
import { type JudgedTurnRequest, type TurnJudgedEvent, TurnJudges } from "./supervisor.ts";
import { createFakeEvaluator, type FakeAnswer, say } from "./testing.ts";
import { CONTINUATION_QUESTION, cutTextEnd } from "./verdicts.ts";

const WS = "a0000000-0000-4000-8000-000000000001";
const BOT = "b0000000-0000-4000-8000-000000000001";
const PROJECT = "c0000000-0000-4000-8000-000000000001";
const CONVERSATION = "d0000000-0000-4000-8000-000000000001";
const SESSION = "e0000000-0000-4000-8000-000000000001";

/** O coordenador visto pelos juízes: `startTurn`, `subscribe` e `interrupt`, sem banco nem canal. */
class FakeCoordinator {
  readonly turns: TurnRequest[] = [];
  readonly interrupts: string[] = [];
  private readonly listeners = new Set<(e: TurnEvent) => void>();
  /** Como o coordenador real: uma run só é conhecida depois que `startTurn` a registra. */
  private readonly active = new Set<string>();
  refuse = false;
  /** Segura o próximo `startTurn` até a promessa resolver (a sessão ainda sendo resolvida). */
  hold: Promise<void> | undefined;

  subscribe(listener: (e: TurnEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  async startTurn(req: TurnRequest): Promise<TurnStart> {
    this.turns.push(req);
    const hold = this.hold;
    this.hold = undefined;
    if (hold) await hold;
    if (this.refuse) return { ok: false, reason: "offline" };
    this.active.add(req.runId);
    return { ok: true, sessionId: SESSION, resumed: false, duplicate: false };
  }
  /** Run desconhecida é no-op, como no coordenador: o canal não recebe nada. */
  interrupt(runId: string) {
    if (!this.active.has(runId)) return { ok: true as const, duplicate: true };
    this.interrupts.push(runId);
    return { ok: true as const, duplicate: false };
  }
  emit(e: TurnEvent) {
    for (const l of this.listeners) l(e);
  }
  reply(runId: string, text: string, opts: { workspaceId?: string; botId?: string } = {}) {
    const base = { workspaceId: opts.workspaceId ?? WS, botId: opts.botId ?? BOT, runId, sessionId: SESSION };
    this.emit({ type: "delta", ...base, offset: 0, text });
    this.emit({ type: "done", ...base });
  }
}

let ids = 0;
const uuid = () => `f0000000-0000-4000-8000-${(++ids).toString(16).padStart(12, "0")}`;

function setup(answers: Partial<Record<string, FakeAnswer>> = {}, timeoutMs = 200) {
  const coordinator = new FakeCoordinator();
  const evaluator = createFakeEvaluator(answers);
  const logs: string[] = [];
  const judges = new TurnJudges(coordinator, evaluator, {
    timeoutMs,
    newId: uuid,
    log: (_level, msg, fields) => void logs.push(`${msg} ${JSON.stringify(fields ?? {})}`),
  });
  const events: TurnJudgedEvent[] = [];
  judges.subscribe((e) => void events.push(e));
  return { coordinator, evaluator, judges, events, logs };
}

const request = (requestId = uuid(), text = "Resuma o relatório"): JudgedTurnRequest => ({
  requestId,
  workspaceId: WS,
  botId: BOT,
  projectId: PROJECT,
  conversationId: CONVERSATION,
  runId: uuid(),
  messageId: uuid(),
  text,
  brain: { kind: "claude", model: "claude-sonnet-5-5" },
  instructions: "prefixo",
});

describe("decisão de fim de turno", () => {
  const ok = (continuation: "done" | "continue", question: "asks" | "none") =>
    ({ ok: true, continuation, question, wording: [] }) as const;

  test("ordem das regras", () => {
    expect(decideTurnEnd({ interrupted: true, continuations: 0, judgments: ok("continue", "none") }).rule).toBe(
      "interrupted",
    );
    expect(decideTurnEnd({ interrupted: false, continuations: 0, judgments: { ok: false } })).toEqual({
      outcome: "awaiting_owner",
      rule: "judge_failed",
      wording: [],
    });
    expect(decideTurnEnd({ interrupted: false, continuations: 0, judgments: null }).rule).toBe("judge_failed");
    // Pergunta vence a promessa: o bot aguarda o dono.
    expect(decideTurnEnd({ interrupted: false, continuations: 0, judgments: ok("continue", "asks") }).outcome).toBe(
      "awaiting_owner",
    );
    expect(decideTurnEnd({ interrupted: false, continuations: 1, judgments: ok("continue", "none") }).outcome).toBe(
      "continue",
    );
    expect(
      decideTurnEnd({ interrupted: false, continuations: MAX_CONTINUATIONS, judgments: ok("continue", "none") }),
    ).toEqual({ outcome: "awaiting_owner", rule: "continuation_cap", wording: [] });
    expect(decideTurnEnd({ interrupted: false, continuations: 0, judgments: ok("done", "none") }).outcome).toBe("done");
  });

  test("a decisão só tem desfecho, regra e marcas de redação: nenhum campo de permissão", () => {
    for (const continuations of [0, 1, 2, 3])
      for (const judgments of [ok("continue", "none"), ok("done", "asks"), { ok: false } as const, null])
        for (const interrupted of [false, true]) {
          const d = decideTurnEnd({ interrupted, continuations, judgments });
          expect(Object.keys(d).sort()).toEqual(["outcome", "rule", "wording"]);
          expect(["continue", "awaiting_owner", "done", "stopped"]).toContain(d.outcome);
        }
  });
});

describe("avaliador", () => {
  test("saída fora das opções, probabilidade inválida ou vazia é erro", () => {
    for (const raw of [
      undefined,
      null,
      "continue",
      [],
      {},
      { choice: "approve_tools" },
      { choice: 1 },
      { probabilities: { continue: 2 } },
      { probabilities: { grant: 0.9 } },
      { probabilities: { continue: Number.NaN } },
      { probabilities: [] },
    ])
      expect(() => readChoice("continuation", CONTINUATION_QUESTION, raw)).toThrow(JudgeOutputError);
    expect(readChoice("continuation", CONTINUATION_QUESTION, { probabilities: { done: 0.2, continue: 0.8 } })).toEqual({
      choice: "continue",
      probabilities: { done: 0.2, continue: 0.8 },
    });
  });

  test("tempo esgotado aborta o pedido e rejeita", async () => {
    let aborted = false;
    const slow = {
      name: "slow",
      evaluate: (r: { signal: AbortSignal }) =>
        new Promise<Record<string, unknown>>((resolve) => {
          r.signal.addEventListener("abort", () => {
            aborted = true;
          });
          setTimeout(() => resolve({}), 1_000);
        }),
    };
    await expect(askWithin(slow, { kind: "x", state: {}, questions: {} }, 10)).rejects.toBeInstanceOf(
      JudgeTimeoutError,
    );
    expect(aborted).toBe(true);
  });
});

describe("os três juízes em cada conclusão", () => {
  test("concluído: os três são avaliados com o pedido do dono e a resposta, e nada mais começa", async () => {
    const { coordinator, evaluator, judges, events } = setup();
    const req = request(undefined, "Liste os três maiores clientes");
    await judges.start(req);
    coordinator.reply(req.runId, "Os três maiores são A, B e C.");
    await judges.settled();
    expect(evaluator.requests.map((r) => r.kind).sort()).toEqual(["continuation", "question", "wording"]);
    for (const r of evaluator.requests) expect(r.state.reply).toBe("Os três maiores são A, B e C.");
    expect(evaluator.requests.find((r) => r.kind === "continuation")?.state.request).toBe(
      "Liste os três maiores clientes",
    );
    expect(events).toEqual([
      expect.objectContaining({ requestId: req.requestId, runId: req.runId, outcome: "done", rule: "judged" }),
    ]);
    expect(coordinator.turns).toHaveLength(1);
  });

  test("pergunta: o bot aguarda o dono e não continua sozinho, mesmo se prometeu mais", async () => {
    const { coordinator, judges, events } = setup({ question: () => say.asks, continuation: () => say.continue });
    const req = request();
    await judges.start(req);
    coordinator.reply(req.runId, "Qual planilha devo usar? Depois sigo com o resto.");
    await judges.settled();
    expect(events).toEqual([expect.objectContaining({ outcome: "awaiting_owner", rule: "asked", continuations: 0 })]);
    expect(coordinator.turns).toHaveLength(1);
  });

  test("redação: só marca; não envia nada nem muda o desfecho", async () => {
    const { coordinator, evaluator, judges, events } = setup({ wording: () => say.secret });
    const req = request();
    await judges.start(req);
    coordinator.reply(req.runId, "Cole aqui sua chave da API.");
    await judges.settled();
    expect(events).toEqual([expect.objectContaining({ outcome: "done", rule: "judged", wording: ["secret"] })]);
    // Nenhum turno novo, nenhuma mensagem: o único caminho de saída do juiz é o evento.
    expect(coordinator.turns).toHaveLength(1);
    // O juiz de redação lê só a resposta.
    expect(Object.keys(evaluator.requests.find((r) => r.kind === "wording")?.state ?? {})).toEqual(["reply"]);
  });

  test("redação com probabilidades: marca o que passa de meio a meio", async () => {
    const { coordinator, judges, events } = setup({
      wording: () => ({ probabilities: { clean: 0.3, secret: 0.1, internal: 0.6 } }),
    });
    const req = request();
    await judges.start(req);
    coordinator.reply(req.runId, "Salvei em /home/bot/notas.md");
    await judges.settled();
    expect(events[0]?.wording).toEqual(["internal"]);
  });

  test("continuidade: continua no mesmo pedido com o aviso do servidor, nova run e nova mensagem", async () => {
    let turn = 0;
    const { coordinator, judges, events } = setup({
      continuation: () => (++turn === 1 ? say.continue : say.done),
    });
    const req = request();
    await judges.start(req);
    coordinator.reply(req.runId, "Fiz a primeira parte, agora faço a segunda.");
    await judges.settled();
    expect(coordinator.turns).toHaveLength(2);
    const next = coordinator.turns[1];
    expect(next).toMatchObject({
      text: CONTINUE_NUDGE,
      conversationId: CONVERSATION,
      projectId: PROJECT,
      botId: BOT,
      instructions: "prefixo",
    });
    expect(next?.runId).not.toBe(req.runId);
    expect(next?.messageId).not.toBe(req.messageId);
    expect(events[0]).toMatchObject({ outcome: "continue", rule: "promise", continuations: 1, nextRunId: next?.runId });

    coordinator.reply(next?.runId ?? "", "Pronto, as duas partes estão feitas.");
    await judges.settled();
    expect(events[1]).toMatchObject({ requestId: req.requestId, runId: next?.runId, outcome: "done" });
    expect(coordinator.turns).toHaveLength(2);
  });

  test("limite: duas continuações automáticas por pedido; na terceira pede orientação, sem loop", async () => {
    const { coordinator, evaluator, judges, events } = setup({ continuation: () => say.continue });
    const req = request();
    await judges.start(req);
    // Um runner que sempre promete mais: cada run nova termina prometendo de novo.
    for (let i = 0; i < 10; i++) {
      const last = coordinator.turns.at(-1);
      if (!last) break;
      coordinator.reply(last.runId, "Ainda falta, já continuo.");
      await judges.settled();
    }
    expect(coordinator.turns).toHaveLength(1 + MAX_CONTINUATIONS);
    expect(events.map((e) => [e.outcome, e.rule, e.continuations])).toEqual([
      ["continue", "promise", 1],
      ["continue", "promise", 2],
      ["awaiting_owner", "continuation_cap", 2],
    ]);
    // Depois do limite o pedido é esquecido: um `done` repetido não é julgado de novo.
    const judged = evaluator.requests.length;
    coordinator.reply(coordinator.turns.at(-1)?.runId ?? "", "de novo");
    await judges.settled();
    expect(evaluator.requests.length).toBe(judged);
    expect(events).toHaveLength(3);
  });

  test("o limite é por pedido: outro pedido começa do zero", async () => {
    const { coordinator, judges, events } = setup({ continuation: () => say.continue });
    for (const req of [request(), request()]) {
      await judges.start(req);
      for (let i = 0; i < 5; i++) {
        const last = coordinator.turns.at(-1);
        coordinator.reply(last?.runId ?? "", "continuo");
        await judges.settled();
      }
    }
    expect(events.filter((e) => e.rule === "promise")).toHaveLength(2 * MAX_CONTINUATIONS);
    expect(events.filter((e) => e.rule === "continuation_cap")).toHaveLength(2);
  });
});

describe("falha do juiz é segura", () => {
  const cases: [string, Partial<Record<string, FakeAnswer>>][] = [
    [
      "erro",
      {
        continuation: () => {
          throw new Error("modelo fora do ar");
        },
      },
    ],
    ["tempo esgotado", { question: () => new Promise((resolve) => setTimeout(() => resolve(say.none), 500)) }],
    ["saída inválida", { wording: () => ({ choice: "pode_tudo" }) }],
    ["saída que não é objeto", { continuation: () => "continue" }],
  ];
  for (const [name, answers] of cases)
    test(`${name}: não continua, não executa nada e o pedido aguarda o dono`, async () => {
      const { coordinator, judges, events, logs } = setup({ continuation: () => say.continue, ...answers }, 30);
      const req = request();
      await judges.start(req);
      coordinator.reply(req.runId, "Já volto com o resto. SEGREDO-NAO-LOGAR");
      await judges.settled();
      expect(events).toEqual([
        expect.objectContaining({ requestId: req.requestId, outcome: "awaiting_owner", rule: "judge_failed" }),
      ]);
      expect(coordinator.turns).toHaveLength(1);
      // O log nomeia só a classe do erro, nunca o texto da resposta.
      expect(logs.join("\n")).not.toContain("SEGREDO");
    });
});

describe("interrupção", () => {
  test("interrompido antes do fim: nenhum juiz é chamado e nunca continua", async () => {
    const { coordinator, evaluator, judges, events } = setup({ continuation: () => say.continue });
    const req = request();
    await judges.start(req);
    expect(judges.interrupt(req.requestId)).toEqual({ ok: true, duplicate: false });
    expect(coordinator.interrupts).toEqual([req.runId]);
    coordinator.reply(req.runId, "Vou continuar…");
    await judges.settled();
    expect(evaluator.requests).toHaveLength(0);
    expect(events).toEqual([expect.objectContaining({ outcome: "stopped", rule: "interrupted" })]);
    expect(coordinator.turns).toHaveLength(1);
  });

  test("interrompido enquanto os juízes leem: a interrupção vence o `continue`", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { coordinator, judges, events } = setup(
      {
        continuation: async () => {
          await gate;
          return say.continue;
        },
      },
      1_000,
    );
    const req = request();
    await judges.start(req);
    coordinator.reply(req.runId, "Já sigo com a próxima etapa.");
    judges.interrupt(req.requestId);
    release();
    await judges.settled();
    expect(events).toEqual([expect.objectContaining({ outcome: "stopped", rule: "interrupted" })]);
    expect(coordinator.turns).toHaveLength(1);
  });

  test("interrompido numa continuação: a run atual é a interrompida e não há outra", async () => {
    const { coordinator, judges, events } = setup({ continuation: () => say.continue });
    const req = request();
    await judges.start(req);
    coordinator.reply(req.runId, "continuo");
    await judges.settled();
    const second = coordinator.turns[1]?.runId ?? "";
    judges.interrupt(req.requestId);
    expect(coordinator.interrupts).toEqual([second]);
    coordinator.emit({ type: "failed", workspaceId: WS, botId: BOT, runId: second, sessionId: SESSION, code: "x" });
    await judges.settled();
    expect(events.at(-1)).toMatchObject({ runId: second, outcome: "stopped", rule: "interrupted" });
    expect(coordinator.turns).toHaveLength(2);
    // Interromper de novo um pedido já encerrado não faz nada.
    expect(judges.interrupt(req.requestId)).toEqual({ ok: true, duplicate: true });
  });
  test("interrompido enquanto a continuação inicia: a run nova recebe o interrupt e nada mais continua", async () => {
    const { coordinator, judges, events } = setup({ continuation: () => say.continue });
    const req = request();
    await judges.start(req);
    let release: () => void = () => {};
    coordinator.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    coordinator.reply(req.runId, "continuo");
    // Espera o `startTurn` da continuação estar em andamento.
    for (let i = 0; i < 50 && coordinator.turns.length < 2; i++) await Bun.sleep(1);
    const next = coordinator.turns[1]?.runId ?? "";
    expect(next).not.toBe("");
    expect(events.map((e) => [e.outcome, e.nextRunId])).toEqual([["continue", next]]);
    // O coordenador ainda não conhece a run nova: este interrupt é no-op.
    expect(judges.interrupt(req.requestId)).toEqual({ ok: true, duplicate: true });
    expect(coordinator.interrupts).toEqual([]);
    release();
    await judges.settled();
    // Assim que a run existe, o interrupt chega ao canal.
    expect(coordinator.interrupts).toEqual([next]);
    // A run termina (mesmo com `done` e o juiz dizendo continuar): para como interrompida, uma vez só.
    coordinator.reply(next, "ainda continuo");
    await judges.settled();
    coordinator.emit({ type: "failed", workspaceId: WS, botId: BOT, runId: next, sessionId: SESSION, code: "x" });
    await judges.settled();
    expect(events.map((e) => [e.outcome, e.rule])).toEqual([
      ["continue", "promise"],
      ["stopped", "interrupted"],
    ]);
    expect(coordinator.turns).toHaveLength(2);
  });
});

describe("correlação", () => {
  test("pedidos em paralelo: respostas e eventos não se misturam", async () => {
    const { coordinator, evaluator, judges, events } = setup({
      question: (r) => (r.state.reply?.includes("?") ? say.asks : say.none),
    });
    const a = request(undefined, "pedido A");
    const b = request(undefined, "pedido B");
    await judges.start(a);
    await judges.start(b);
    const base = { workspaceId: WS, botId: BOT, sessionId: SESSION };
    coordinator.emit({ type: "delta", ...base, runId: a.runId, offset: 0, text: "Resposta de A, " });
    coordinator.emit({ type: "delta", ...base, runId: b.runId, offset: 0, text: "Qual mês? " });
    coordinator.emit({ type: "delta", ...base, runId: a.runId, offset: 16, text: "pronta." });
    coordinator.emit({ type: "done", ...base, runId: b.runId });
    coordinator.emit({ type: "done", ...base, runId: a.runId });
    await judges.settled();
    const byRequest = Object.fromEntries(events.map((e) => [e.requestId, e]));
    expect(byRequest[a.requestId]).toMatchObject({ runId: a.runId, outcome: "done" });
    expect(byRequest[b.requestId]).toMatchObject({ runId: b.runId, outcome: "awaiting_owner", rule: "asked" });
    const read = evaluator.requests
      .filter((r) => r.kind === "continuation")
      .map((r) => [r.state.request, r.state.reply]);
    expect(read).toContainEqual(["pedido A", "Resposta de A, pronta."]);
    expect(read).toContainEqual(["pedido B", "Qual mês? "]);
  });

  test("eventos de runs que não são de um pedido, ou de outro bot ou workspace, são ignorados", async () => {
    const { coordinator, evaluator, judges, events } = setup();
    const req = request();
    await judges.start(req);
    coordinator.reply(uuid(), "run desconhecida");
    coordinator.reply(req.runId, "de outro bot", { botId: uuid() });
    coordinator.reply(req.runId, "de outro workspace", { workspaceId: uuid() });
    await judges.settled();
    expect(evaluator.requests).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  test("o mesmo pedido com outra run enquanto ativo é recusado; a mesma run passa (deduplicação do canal)", async () => {
    const { coordinator, judges } = setup();
    const req = request();
    expect((await judges.start(req)).ok).toBe(true);
    expect(await judges.start({ ...req, runId: uuid() })).toEqual({ ok: false, reason: "request_active" });
    expect((await judges.start(req)).ok).toBe(true);
    expect(coordinator.turns).toHaveLength(2);
  });

  test("início recusado pelo coordenador não deixa pedido pendurado", async () => {
    const { coordinator, judges, evaluator } = setup();
    coordinator.refuse = true;
    const req = request();
    expect(await judges.start(req)).toEqual({ ok: false, reason: "offline" });
    coordinator.refuse = false;
    expect((await judges.start({ ...req, runId: uuid() })).ok).toBe(true);
    expect(evaluator.requests).toHaveLength(0);
  });

  test("continuação recusada pelo canal: o pedido aguarda o dono", async () => {
    const { coordinator, judges, events } = setup({ continuation: () => say.continue });
    const req = request();
    await judges.start(req);
    coordinator.refuse = true;
    coordinator.reply(req.runId, "continuo");
    await judges.settled();
    expect(events.map((e) => [e.outcome, e.rule])).toEqual([
      ["continue", "promise"],
      ["awaiting_owner", "run_failed"],
    ]);
  });

  test("resposta longa: o juiz lê o fim", () => {
    const long = `${"a".repeat(5_000)}FIM`;
    expect(cutTextEnd(long, 3_000).endsWith("FIM")).toBe(true);
    expect(cutTextEnd(long, 3_000)).toHaveLength(3_000);
  });
});

describe("nenhum juiz autoriza ferramenta", () => {
  test("o módulo dos juízes não alcança o caminho de ferramentas nem de aprovação", () => {
    const dir = import.meta.dir;
    const sources = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    expect(sources.length).toBeGreaterThan(0);
    for (const file of sources) {
      const code = readFileSync(join(dir, file), "utf8");
      for (const forbidden of ["toolResult", "decideTool", "ToolDecider", "denyAllTools", "tool.result"])
        expect({ file, has: code.includes(forbidden) }).toEqual({ file, has: false });
      // Fora da própria pasta, só tipos: nada de fora é chamado (o coordenador chega injetado).
      for (const line of code.split("\n").filter((l) => /^import .* from "\.\.\//.test(l)))
        expect({ file, line, typeOnly: line.startsWith("import type ") }).toEqual({ file, line, typeOnly: true });
    }
  });
});
