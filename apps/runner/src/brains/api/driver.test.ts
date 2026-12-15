// Cérebro por API (#165) com provedor simulado e chaves sintéticas: sem rede, sem conta e sem gasto.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LogFields } from "../../log.ts";
import {
  anthropicText,
  brainRun,
  FakeProvider,
  jsonResponse,
  MSG_1,
  MSG_2,
  openaiText,
  PROJECT_B,
  SESSION_B,
  SYNTHETIC_KEY,
  syntheticCredentials,
  until,
} from "../../testing/brains.ts";
import { recordingIo } from "../../testing/claude.ts";
import { FakeScheduler } from "../../testing/fakes.ts";
import { type CredentialProvider, vaultPendingCredentials } from "../credentials.ts";
import { BrainStore } from "../store.ts";
import { ApiBrainDriver } from "./driver.ts";

const ANTHROPIC = { kind: "api", model: "anthropic/claude-sonnet-5-5" } as const;
const OPENAI = { kind: "api", model: "openai/gpt-test" } as const;

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

function setup(opts: { credentials?: CredentialProvider; store?: BrainStore } = {}) {
  const provider = new FakeProvider();
  const scheduler = new FakeScheduler();
  const logs: { msg: string; fields?: LogFields }[] = [];
  const credentials = opts.credentials ?? syntheticCredentials();
  const store = opts.store ?? BrainStore.inMemory();
  let ids = 0;
  const driver = new ApiBrainDriver({
    credentials,
    store,
    fetch: provider.fetch,
    scheduler,
    silenceMs: 30_000,
    log: (_level, msg, fields) => void logs.push(fields ? { msg, fields } : { msg }),
    newId: () => `hist-${++ids}`,
  });
  return { provider, scheduler, logs, credentials, store, driver };
}

const ended = (events: { type: string }[]) => () => events.some((e) => e.type === "done" || e.type === "failed");

describe("streaming e uso", () => {
  test("Anthropic: texto em deltas, uso registrado e done com o id do histórico", async () => {
    const { driver, provider } = setup();
    provider.reply(() => anthropicText(["Olá", ", tudo bem?"]));
    const { io, events } = recordingIo();
    const run = brainRun({ brain: ANTHROPIC });
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "oi");
    await until(ended(events));
    expect(events).toEqual([
      { type: "delta", text: "Olá" },
      { type: "delta", text: ", tudo bem?" },
      { type: "usage", model: "claude-sonnet-5-5", inputTokens: 12, outputTokens: 7 },
      { type: "done", resumeId: "hist-1" },
    ]);
    const req = provider.requests[0];
    expect(req?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(req?.headers["x-api-key"]).toBe(SYNTHETIC_KEY);
    expect(req?.body).toMatchObject({
      model: "claude-sonnet-5-5",
      stream: true,
      system: [{ type: "text", text: run.instructions }],
      messages: [{ role: "user", content: "oi" }],
    });
    // Nenhuma ferramenta é oferecida ao modelo.
    expect(req?.body.tools).toBeUndefined();
  });

  test("histórico incremental: o turno seguinte leva o anterior inteiro e o mesmo prefixo", async () => {
    const { driver, provider } = setup();
    provider.reply(() => anthropicText(["primeira"])).reply(() => anthropicText(["segunda"]));
    const first = recordingIo();
    const r1 = brainRun({ brain: ANTHROPIC });
    driver.start(r1, first.io);
    driver.message(r1.runId, MSG_1, "um");
    await until(ended(first.events));
    const second = recordingIo();
    const r2 = brainRun({ brain: ANTHROPIC, resumeId: "hist-1" });
    driver.start(r2, second.io);
    driver.message(r2.runId, MSG_2, "dois");
    await until(ended(second.events));
    expect(second.events.at(-1)).toEqual({ type: "done", resumeId: "hist-1" });
    expect(provider.requests[1]?.body.messages).toEqual([
      { role: "user", content: "um" },
      { role: "assistant", content: "primeira" },
      { role: "user", content: "dois" },
    ]);
    expect(provider.requests[1]?.body.system).toEqual(provider.requests[0]?.body.system);
  });

  test("OpenAI-compatível: endpoint configurado com a chave, Bearer e uso do include_usage", async () => {
    const { driver, provider } = setup({
      credentials: syntheticCredentials({ openai: { baseUrl: "https://llm.exemplo.test/api/v1/" } }),
    });
    provider.reply(() => openaiText(["a", "b"]));
    const { io, events } = recordingIo();
    const run = brainRun({ brain: OPENAI });
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "oi");
    await until(ended(events));
    expect(events).toEqual([
      { type: "delta", text: "a" },
      { type: "delta", text: "b" },
      { type: "usage", model: "gpt-test", inputTokens: 20, outputTokens: 9 },
      { type: "done", resumeId: "hist-1" },
    ]);
    const req = provider.requests[0];
    expect(req?.url).toBe("https://llm.exemplo.test/api/v1/chat/completions");
    expect(req?.headers.authorization).toBe(`Bearer ${SYNTHETIC_KEY}`);
    expect(req?.body.messages).toEqual([
      { role: "system", content: run.instructions },
      { role: "user", content: "oi" },
    ]);
    expect(req?.body.tools).toBeUndefined();
  });
});

describe("credencial", () => {
  test("sem chave no Vault o run termina em credential_missing e nada é chamado", async () => {
    const { driver, provider, store } = setup({ credentials: vaultPendingCredentials });
    const { io, events } = recordingIo();
    const run = brainRun({ brain: ANTHROPIC });
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "oi");
    await until(ended(events));
    expect(events).toEqual([{ type: "failed", code: "credential_missing" }]);
    expect(provider.requests).toHaveLength(0);
    // Nada foi vinculado: a sessão continua livre.
    expect(store.resumeOf(run.sessionId)).toBeUndefined();
  });

  test("uma chave solta no ambiente nunca é usada", async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-do-ambiente-nao-usar";
    cleanups.push(() => {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = saved;
    });
    const { driver, provider } = setup({ credentials: vaultPendingCredentials });
    const { io, events } = recordingIo();
    const run = brainRun({ brain: ANTHROPIC });
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "oi");
    await until(ended(events));
    expect(events).toEqual([{ type: "failed", code: "credential_missing" }]);
    expect(provider.requests).toHaveLength(0);
  });

  test("provedor de credencial que falha ou devolve chave vazia falha fechado", async () => {
    for (const credentials of [
      { get: () => Promise.reject(new Error("vault fora")) },
      syntheticCredentials({ anthropic: { key: "  " } }),
    ] satisfies CredentialProvider[]) {
      const { driver, provider } = setup({ credentials });
      const { io, events } = recordingIo();
      const run = brainRun({ brain: ANTHROPIC });
      driver.start(run, io);
      driver.message(run.runId, MSG_1, "oi");
      await until(ended(events));
      expect(events).toEqual([{ type: "failed", code: "credential_missing" }]);
      expect(provider.requests).toHaveLength(0);
    }
  });

  test("chave recusada pelo provedor dá credential_rejected, e a chave nunca vai para o log", async () => {
    const { driver, provider, logs } = setup();
    provider.reply(() =>
      jsonResponse(401, { error: { type: "authentication_error", message: `bad ${SYNTHETIC_KEY}` } }),
    );
    const { io, events } = recordingIo();
    const run = brainRun({ brain: ANTHROPIC });
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "oi");
    await until(ended(events));
    expect(events).toEqual([{ type: "failed", code: "credential_rejected" }]);
    expect(JSON.stringify(logs)).not.toContain(SYNTHETIC_KEY);
    expect(JSON.stringify(logs)).not.toContain("bad");
  });

  test("endpoint que não é https puro dá endpoint_invalid sem chamada", async () => {
    for (const baseUrl of [
      "http://llm.exemplo.test/v1",
      "https://user:pw@llm.exemplo.test/v1",
      "https://x.test/v1?k=1",
    ]) {
      const { driver, provider } = setup({ credentials: syntheticCredentials({ openai: { baseUrl } }) });
      const { io, events } = recordingIo();
      const run = brainRun({ brain: OPENAI });
      driver.start(run, io);
      driver.message(run.runId, MSG_1, "oi");
      await until(ended(events));
      expect(events).toEqual([{ type: "failed", code: "endpoint_invalid" }]);
      expect(provider.requests).toHaveLength(0);
    }
  });
});

describe("erros", () => {
  test("provedor fora, cota, stream cortado e erro no stream viram códigos curtos", async () => {
    const cases: [Parameters<FakeProvider["reply"]>[0], string][] = [
      [() => jsonResponse(529, { error: { type: "overloaded_error" } }), "provider_unavailable"],
      [() => jsonResponse(503, {}), "provider_unavailable"],
      [() => jsonResponse(429, { error: { code: "insufficient_quota" } }), "plan_limit"],
      [() => jsonResponse(402, {}), "plan_limit"],
      [() => jsonResponse(400, { error: { message: "bad request" } }), "brain_failed"],
      [
        () => (body) => {
          body.event({ type: "message_start", message: { model: "m", usage: { input_tokens: 3 } } });
          body.event({ type: "content_block_delta", delta: { type: "text_delta", text: "meio" } });
        },
        "provider_unavailable",
      ],
      [
        () => (body) => body.event({ type: "error", error: { type: "overloaded_error", message: "x" } }),
        "provider_unavailable",
      ],
      [
        () => (body) => body.event({ type: "error", error: { type: "api_error", message: "x" } }),
        "provider_unavailable",
      ],
      [
        () => {
          throw new TypeError("fetch failed");
        },
        "provider_unavailable",
      ],
    ];
    for (const [handler, code] of cases) {
      const { driver, provider } = setup();
      provider.reply(handler);
      const { io, events } = recordingIo();
      const run = brainRun({ brain: ANTHROPIC });
      driver.start(run, io);
      driver.message(run.runId, MSG_1, "oi");
      await until(ended(events));
      expect(events.at(-1)).toEqual({ type: "failed", code });
    }
  });

  test("modelo inválido no brain termina em invalid_brain sem chamada", () => {
    for (const model of ["claude-sonnet-5-5", "bedrock/x", "/x", "anthropic/"]) {
      const { driver, provider } = setup();
      const { io, events } = recordingIo();
      driver.start(brainRun({ brain: { kind: "api", model } }), io);
      expect(events).toEqual([{ type: "failed", code: "invalid_brain" }]);
      expect(provider.requests).toHaveLength(0);
    }
  });

  test("provedor calado demais termina em brain_stalled e a chamada é abortada", async () => {
    const { driver, provider, scheduler } = setup();
    provider.reply(() => "hold");
    const { io, events } = recordingIo();
    const run = brainRun({ brain: ANTHROPIC });
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "oi");
    await until(() => provider.held.length === 1);
    await scheduler.advance(30_000);
    expect(events).toEqual([{ type: "failed", code: "brain_stalled" }]);
    expect(provider.requests[0]?.signal?.aborted).toBe(true);
  });
});

describe("modelo indisponível", () => {
  test("indica ação necessária, não perde a conversa e não executa ferramenta", async () => {
    const { driver, provider } = setup();
    provider
      .reply(() => anthropicText(["primeira"]))
      .reply(() => jsonResponse(404, { error: { type: "not_found_error", message: "model: claude-x" } }))
      .reply(() => anthropicText(["de volta"]));
    const r1 = brainRun({ brain: ANTHROPIC });
    const first = recordingIo();
    driver.start(r1, first.io);
    driver.message(r1.runId, MSG_1, "um");
    await until(ended(first.events));

    let toolRequests = 0;
    const second = recordingIo();
    second.io.requestTool = () => {
      toolRequests++;
      return Promise.resolve({ outcome: "denied" });
    };
    const r2 = brainRun({ brain: { kind: "api", model: "anthropic/claude-x" }, resumeId: "hist-1" });
    driver.start(r2, second.io);
    driver.message(r2.runId, MSG_2, "dois");
    await until(ended(second.events));
    expect(second.events).toEqual([{ type: "failed", code: "model_unavailable" }]);
    expect(toolRequests).toBe(0);

    // A mesma mensagem, de novo, com outro modelo: o histórico está inteiro e a mensagem vai completa.
    const third = recordingIo();
    const r3 = brainRun({ brain: ANTHROPIC, resumeId: "hist-1" });
    driver.start(r3, third.io);
    driver.message(r3.runId, MSG_2, "dois");
    await until(ended(third.events));
    expect(third.events.at(-1)).toEqual({ type: "done", resumeId: "hist-1" });
    expect(provider.requests[2]?.body.messages).toEqual([
      { role: "user", content: "um" },
      { role: "assistant", content: "primeira" },
      { role: "user", content: "dois" },
    ]);
  });

  test("erro de modelo dentro do stream também é model_unavailable", async () => {
    const { driver, provider } = setup();
    provider.reply(() => (body) => body.event({ model: "x", error: { code: "model_not_found", message: "nope" } }));
    const { io, events } = recordingIo();
    const run = brainRun({ brain: OPENAI });
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "oi");
    await until(ended(events));
    expect(events).toEqual([{ type: "failed", code: "model_unavailable" }]);
  });
});

describe("ferramentas bloqueadas", () => {
  test("pedido de ferramenta corta a chamada, registra o uso e termina em tool_blocked sem executar nada", async () => {
    for (const [brain, script] of [
      [
        ANTHROPIC,
        (body: import("../../testing/brains.ts").StreamedBody) => {
          body.event({ type: "message_start", message: { model: "claude-sonnet-5-5", usage: { input_tokens: 40 } } });
          body.event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", name: "bash" } });
          body.event({ type: "message_stop" });
        },
      ],
      [
        OPENAI,
        (body: import("../../testing/brains.ts").StreamedBody) => {
          body.event({ model: "gpt-test", usage: { prompt_tokens: 40, completion_tokens: 2 }, choices: [] });
          body.event({ model: "gpt-test", choices: [{ delta: { tool_calls: [{ function: { name: "bash" } }] } }] });
          body.event("[DONE]");
        },
      ],
    ] as const) {
      const { driver, provider, store } = setup();
      provider.reply(() => script);
      const { io, events } = recordingIo();
      let toolRequests = 0;
      io.requestTool = () => {
        toolRequests++;
        return Promise.resolve({ outcome: "allowed" });
      };
      const run = brainRun({ brain });
      driver.start(run, io);
      driver.message(run.runId, MSG_1, "rode ls");
      await until(ended(events));
      expect(events.at(-1)).toEqual({ type: "failed", code: "tool_blocked" });
      expect(events.some((e) => e.type === "usage")).toBe(true);
      expect(toolRequests).toBe(0);
      expect(store.turns(run.sessionId)).toEqual([]);
    }
  });
});

describe("cancelamento", () => {
  test("interromper aborta a requisição, não grava o turno e o driver não responde mais nada", async () => {
    const { driver, provider, store } = setup();
    provider.reply(() => "hold");
    const { io, events } = recordingIo();
    const run = brainRun({ brain: ANTHROPIC });
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "oi");
    await until(() => provider.held.length === 1);
    provider.held[0]?.event({ type: "content_block_delta", delta: { type: "text_delta", text: "começo" } });
    await until(() => events.length === 1);
    run.controller.abort();
    await until(() => provider.requests[0]?.signal?.aborted === true);
    await new Promise((r) => setTimeout(r, 5));
    expect(events).toEqual([{ type: "delta", text: "começo" }]);
    expect(store.turns(run.sessionId)).toEqual([]);
    expect(store.isCompleted(run.sessionId, MSG_1)).toBe(false);

    // A sessão fica livre para o próximo turno, que reenvia a mensagem inteira.
    provider.reply(() => anthropicText(["ok"]));
    const next = recordingIo();
    const r2 = brainRun({ brain: ANTHROPIC });
    driver.start(r2, next.io);
    driver.message(r2.runId, MSG_1, "oi");
    await until(ended(next.events));
    expect(next.events.at(-1)?.type).toBe("done");
    expect(provider.requests[1]?.body.messages).toEqual([{ role: "user", content: "oi" }]);
  });

  test("interromper enquanto busca a credencial não chama o provedor", async () => {
    let release: (() => void) | undefined;
    const slow: CredentialProvider = {
      get: async () => {
        await new Promise<void>((r) => (release = r));
        return syntheticCredentials().get({
          provider: "anthropic",
          projectId: "",
          sessionId: "",
          signal: new AbortController().signal,
        });
      },
    };
    const { driver, provider } = setup({ credentials: slow });
    const { io, events } = recordingIo();
    const run = brainRun({ brain: ANTHROPIC });
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "oi");
    run.controller.abort();
    release?.();
    await new Promise((r) => setTimeout(r, 5));
    expect(events).toEqual([]);
    expect(provider.requests).toHaveLength(0);
  });
});

describe("isolamento e retomada", () => {
  test("sessão de um projeto nunca é continuada em outro, nem com o resumeId de outra sessão", async () => {
    const { driver, provider } = setup();
    provider.reply(() => anthropicText(["a"]));
    const r1 = brainRun({ brain: ANTHROPIC });
    const first = recordingIo();
    driver.start(r1, first.io);
    driver.message(r1.runId, MSG_1, "um");
    await until(ended(first.events));

    const other = recordingIo();
    driver.start(brainRun({ brain: ANTHROPIC, projectId: PROJECT_B }), other.io);
    expect(other.events).toEqual([{ type: "failed", code: "project_mismatch" }]);

    const foreign = recordingIo();
    driver.start(brainRun({ brain: ANTHROPIC, sessionId: SESSION_B, resumeId: "hist-1" }), foreign.io);
    expect(foreign.events).toEqual([{ type: "failed", code: "resume_unavailable" }]);

    const wrong = recordingIo();
    driver.start(brainRun({ brain: ANTHROPIC, resumeId: "hist-9" }), wrong.io);
    expect(wrong.events).toEqual([{ type: "failed", code: "session_mismatch" }]);
    expect(provider.requests).toHaveLength(1);
  });

  test("mensagem já concluída, repetida depois de uma queda, não chama o provedor de novo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-api-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const first = setup({ store: new BrainStore(dir) });
    first.provider.reply(() => anthropicText(["feito"]));
    const r1 = brainRun({ brain: ANTHROPIC });
    const a = recordingIo();
    first.driver.start(r1, a.io);
    first.driver.message(r1.runId, MSG_1, "faça");
    await until(ended(a.events));

    // Runner reiniciado: outro driver, o mesmo volume.
    const second = setup({ store: new BrainStore(dir) });
    const b = recordingIo();
    const r2 = brainRun({ brain: ANTHROPIC, resumeId: "hist-1" });
    second.driver.start(r2, b.io);
    second.driver.message(r2.runId, MSG_1, "faça");
    await until(ended(b.events));
    expect(b.events).toEqual([{ type: "done", resumeId: "hist-1" }]);
    expect(second.provider.requests).toHaveLength(0);
  });

  test("uma sessão com turno em andamento recusa outro (session_busy)", async () => {
    const { driver, provider } = setup();
    provider.reply(() => "hold");
    const r1 = brainRun({ brain: ANTHROPIC });
    driver.start(r1, recordingIo().io);
    driver.message(r1.runId, MSG_1, "oi");
    const busy = recordingIo();
    driver.start(brainRun({ brain: ANTHROPIC }), busy.io);
    expect(busy.events).toEqual([{ type: "failed", code: "session_busy" }]);
    r1.controller.abort();
  });

  test("brain de outro tipo não roda aqui", () => {
    const { driver } = setup();
    const { io, events } = recordingIo();
    driver.start(brainRun({ brain: { kind: "claude", model: "claude-sonnet-5-5" } }), io);
    expect(events).toEqual([{ type: "failed", code: "brain_unavailable" }]);
  });
});
