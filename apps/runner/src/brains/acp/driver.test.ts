// Cérebro por ACP (#165) com um agente simulado e chave sintética: sem Gemini real, sem rede e sem gasto.
import { afterEach, describe, expect, test } from "bun:test";

import { projectDir } from "../../claude/launch.ts";
import type { LogFields } from "../../log.ts";
import {
  brainRun,
  FakeAcp,
  type FakeAcpProcess,
  MSG_1,
  MSG_2,
  PROJECT_A,
  PROJECT_B,
  SYNTHETIC_KEY,
  syntheticCredentials,
  until,
} from "../../testing/brains.ts";
import { recordingIo, tempHome } from "../../testing/claude.ts";
import { FakeScheduler } from "../../testing/fakes.ts";
import { type CredentialProvider, vaultPendingCredentials } from "../credentials.ts";
import { BrainStore } from "../store.ts";
import { AcpBrainDriver } from "./driver.ts";
import { JSONRPC_METHOD_NOT_FOUND } from "./rpc.ts";

const GEMINI = { kind: "acp", model: "gemini/gemini-test-pro" } as const;

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

function setup(opts: { credentials?: CredentialProvider } = {}) {
  const home = tempHome(false);
  cleanups.push(home.cleanup);
  const acp = new FakeAcp();
  const scheduler = new FakeScheduler();
  const store = BrainStore.inMemory();
  const logs: { msg: string; fields?: LogFields }[] = [];
  const driver = new AcpBrainDriver({
    paths: home.paths,
    store,
    credentials: opts.credentials ?? syntheticCredentials(),
    spawn: acp.spawn,
    env: {
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "sk-do-ambiente-nao-usar",
      GEMINI_API_KEY: "chave-do-ambiente-nao-usar",
      DISRUPTIVE_MACHINE_CREDENTIAL: "x".repeat(20),
    },
    scheduler,
    idleMs: 60_000,
    silenceMs: 30_000,
    log: (_level, msg, fields) => void logs.push(fields ? { msg, fields } : { msg }),
  });
  return { home, acp, scheduler, store, logs, driver };
}

const ended = (events: { type: string }[]) => () => events.some((e) => e.type === "done" || e.type === "failed");

/** Starts a run with one message and waits for its prompt. */
async function prompted(
  ctx: ReturnType<typeof setup>,
  over: Partial<Parameters<typeof brainRun>[0]> = {},
  text = "oi",
  messageId = MSG_1,
) {
  const rec = recordingIo();
  const run = brainRun({ brain: GEMINI, ...over });
  const before = ctx.acp.spawned.reduce((n, p) => n + p.requests("session/prompt").length, 0);
  ctx.driver.start(run, rec.io);
  ctx.driver.message(run.runId, messageId, text);
  await until(
    () => ctx.acp.spawned.reduce((n, p) => n + p.requests("session/prompt").length, 0) > before || ended(rec.events)(),
  );
  return { run, ...rec };
}

describe("turno completo", () => {
  test("inicia, cria sessão na pasta do projeto, transmite, registra uso e termina com o id da sessão ACP", async () => {
    const ctx = setup();
    const { run, events } = await prompted(ctx);
    const agent = ctx.acp.last;
    expect(agent.opts.command).toBe("gemini");
    expect(agent.opts.args).toEqual(["--experimental-acp", "--model", "gemini-test-pro"]);
    expect(agent.opts.cwd).toBe(projectDir(ctx.home.paths, PROJECT_A));
    // A chave vem do provedor de credencial, nunca do ambiente; o resto do ambiente é por lista permitida.
    expect(agent.opts.env.GEMINI_API_KEY).toBe(SYNTHETIC_KEY);
    expect(agent.opts.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(agent.opts.env.DISRUPTIVE_MACHINE_CREDENTIAL).toBeUndefined();
    expect(agent.requests("initialize")[0]?.params).toEqual({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    expect(agent.requests("session/new")[0]?.params).toEqual({ cwd: agent.opts.cwd, mcpServers: [] });
    // Prefixo estável à frente da primeira mensagem de uma sessão nova.
    expect(agent.promptText()).toBe(`${run.instructions}\n\n---\n\noi`);
    agent.chunk("Olá");
    agent.chunk(", tudo bem?");
    agent.respond(agent.lastPrompt, { stopReason: "end_turn", usage: { inputTokens: 30, outputTokens: 8 } });
    await until(ended(events));
    expect(events).toEqual([
      { type: "delta", text: "Olá" },
      { type: "delta", text: ", tudo bem?" },
      { type: "usage", model: "gemini-test-pro", inputTokens: 30, outputTokens: 8 },
      { type: "done", resumeId: "acp-sessao-1" },
    ]);
  });

  test("o processo fica entre turnos: a próxima mensagem vai sem prefixo e sem nova sessão", async () => {
    const ctx = setup();
    const first = await prompted(ctx);
    ctx.acp.last.respond(ctx.acp.last.lastPrompt, { stopReason: "end_turn" });
    await until(ended(first.events));
    const second = await prompted(ctx, { resumeId: "acp-sessao-1" }, "de novo", MSG_2);
    expect(ctx.acp.spawned).toHaveLength(1);
    expect(ctx.acp.last.promptText()).toBe("de novo");
    expect(ctx.acp.last.requests("session/new")).toHaveLength(1);
    ctx.acp.last.respond(ctx.acp.last.lastPrompt, { stopReason: "end_turn" });
    await until(ended(second.events));
    expect(second.events).toEqual([{ type: "done", resumeId: "acp-sessao-1" }]);
  });

  test("processo novo retoma a sessão com session/load, ignorando o histórico reproduzido", async () => {
    const ctx = setup();
    const first = await prompted(ctx);
    ctx.acp.last.respond(ctx.acp.last.lastPrompt, { stopReason: "end_turn" });
    await until(ended(first.events));
    await ctx.scheduler.advance(60_000);
    expect(ctx.acp.spawned[0]?.killed).toBe(true);

    ctx.acp.configure = (p) => {
      const original = p.write.bind(p);
      p.write = (data) => {
        const ok = original(data);
        if (data.includes('"session/load"'))
          // Durante o load o agente reproduz o histórico: não é deste turno.
          p.chunk("texto antigo");
        return ok;
      };
    };
    const second = await prompted(ctx, { resumeId: "acp-sessao-1" }, "continua", MSG_2);
    const agent = ctx.acp.last;
    expect(agent.requests("session/load")[0]?.params).toEqual({
      sessionId: "acp-sessao-1",
      cwd: agent.opts.cwd,
      mcpServers: [],
    });
    expect(agent.promptText()).toBe("continua");
    agent.respond(agent.lastPrompt, { stopReason: "end_turn" });
    await until(ended(second.events));
    expect(second.events).toEqual([{ type: "done", resumeId: "acp-sessao-1" }]);
  });

  test("agente sem loadSession não retoma: resume_unavailable e a próxima vez começa do zero no mesmo projeto", async () => {
    const ctx = setup();
    const first = await prompted(ctx);
    ctx.acp.last.respond(ctx.acp.last.lastPrompt, { stopReason: "end_turn" });
    await until(ended(first.events));
    ctx.acp.last.kill();
    ctx.acp.configure = (p) => {
      p.loadSession = false;
    };
    const second = await prompted(ctx, { resumeId: "acp-sessao-1" });
    expect(second.events).toEqual([{ type: "failed", code: "resume_unavailable" }]);
    const third = await prompted(ctx);
    expect(ctx.acp.last.requests("session/new")).toHaveLength(1);
    ctx.acp.last.respond(ctx.acp.last.lastPrompt, { stopReason: "end_turn" });
    await until(ended(third.events));
    expect(third.events.at(-1)?.type).toBe("done");
  });
});

describe("credencial", () => {
  test("sem chave no Vault: credential_missing e nenhum agente sobe", async () => {
    const ctx = setup({ credentials: vaultPendingCredentials });
    const { events } = await prompted(ctx);
    expect(events).toEqual([{ type: "failed", code: "credential_missing" }]);
    expect(ctx.acp.spawned).toHaveLength(0);
  });

  test("chave recusada pelo agente dá credential_rejected, sem a chave nos logs", async () => {
    const ctx = setup();
    ctx.acp.configure = (p) => {
      p.failNext.set("session/new", { code: -32000, message: "Authentication required" });
    };
    const { events } = await prompted(ctx);
    expect(events).toEqual([{ type: "failed", code: "credential_rejected" }]);
    expect(ctx.acp.last.killed).toBe(true);
    expect(JSON.stringify(ctx.logs)).not.toContain(SYNTHETIC_KEY);
  });
});

describe("erros", () => {
  test("erro no prompt vira código curto; agente que morre no meio dá brain_exited", async () => {
    const ctx = setup();
    const a = await prompted(ctx);
    ctx.acp.last.error(ctx.acp.last.lastPrompt, -32603, "Internal error: something odd");
    await until(ended(a.events));
    expect(a.events).toEqual([{ type: "failed", code: "brain_failed" }]);

    const b = await prompted(ctx, { resumeId: "acp-sessao-1" });
    ctx.acp.last.chunk("meio");
    ctx.acp.last.exit(1);
    await until(ended(b.events));
    expect(b.events).toEqual([
      { type: "delta", text: "meio" },
      { type: "failed", code: "brain_exited" },
    ]);
  });

  test("CLI ausente dá brain_unavailable; agente fora da lista ou modelo inválido dá invalid_brain", async () => {
    const ctx = setup();
    ctx.acp.failSpawn = true;
    const a = await prompted(ctx);
    expect(a.events).toEqual([{ type: "failed", code: "brain_unavailable" }]);
    for (const model of ["bash/x", "sh/-c", "gemini", "gemini/x y", "claude/claude-sonnet-5-5"]) {
      const { io, events } = recordingIo();
      ctx.driver.start(brainRun({ brain: { kind: "acp", model } }), io);
      expect(events).toEqual([{ type: "failed", code: "invalid_brain" }]);
    }
    expect(ctx.acp.spawned).toHaveLength(0);
  });

  test("agente calado demais termina em brain_stalled e é parado", async () => {
    const ctx = setup();
    const { events } = await prompted(ctx);
    await ctx.scheduler.advance(30_000);
    expect(events).toEqual([{ type: "failed", code: "brain_stalled" }]);
    expect(ctx.acp.last.killed).toBe(true);
  });
});

describe("modelo indisponível", () => {
  test("indica ação necessária, mantém a sessão e não executa ferramenta", async () => {
    const ctx = setup();
    const first = await prompted(ctx);
    ctx.acp.last.respond(ctx.acp.last.lastPrompt, { stopReason: "end_turn" });
    await until(ended(first.events));

    const broken = await prompted(
      ctx,
      { resumeId: "acp-sessao-1", brain: { kind: "acp", model: "gemini/nao-existe" } },
      "dois",
      MSG_2,
    );
    const agent = ctx.acp.last;
    agent.error(agent.lastPrompt, -32603, "ModelNotFoundError: Requested entity was not found. model_not_found");
    await until(ended(broken.events));
    expect(broken.events).toEqual([{ type: "failed", code: "model_unavailable" }]);
    expect(agent.answers()).toEqual([]);
    expect(ctx.store.resumeOf(broken.run.sessionId)).toBe("acp-sessao-1");

    // De volta a um modelo que existe: a mesma conversa continua, e a mesma mensagem vai de novo, inteira.
    const back = await prompted(ctx, { resumeId: "acp-sessao-1" }, "dois", MSG_2);
    const again = ctx.acp.last;
    expect(again.requests("session/load")[0]?.params?.sessionId).toBe("acp-sessao-1");
    expect(again.promptText()).toBe("dois");
    again.respond(again.lastPrompt, { stopReason: "end_turn" });
    await until(ended(back.events));
    expect(back.events).toEqual([{ type: "done", resumeId: "acp-sessao-1" }]);
  });
});

describe("ferramentas bloqueadas", () => {
  const blockedBy: [string, (p: FakeAcpProcess) => void][] = [
    [
      "pedido de permissão",
      (p) =>
        p.send({
          id: "perm-1",
          method: "session/request_permission",
          params: {
            sessionId: p.newSessionId,
            toolCall: { toolCallId: "t1", title: "rm -rf" },
            options: [
              { optionId: "sim", name: "Permitir", kind: "allow_once" },
              { optionId: "nao", name: "Recusar", kind: "reject_once" },
            ],
          },
        }),
    ],
    [
      "chamada de ferramenta relatada",
      (p) => p.update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "ler arquivo", status: "pending" }),
    ],
    [
      "leitura de arquivo pelo cliente",
      (p) => p.send({ id: 7, method: "fs/read_text_file", params: { sessionId: p.newSessionId, path: "/etc/passwd" } }),
    ],
    [
      "terminal pelo cliente",
      (p) => p.send({ id: 8, method: "terminal/create", params: { sessionId: p.newSessionId, command: "id" } }),
    ],
  ];

  for (const [name, provoke] of blockedBy) {
    test(`${name}: recusado, agente parado e run em tool_blocked`, async () => {
      const ctx = setup();
      const { events, io } = await prompted(ctx);
      let toolRequests = 0;
      io.requestTool = () => {
        toolRequests++;
        return Promise.resolve({ outcome: "allowed" });
      };
      const agent = ctx.acp.last;
      provoke(agent);
      await until(ended(events));
      expect(events.at(-1)).toEqual({ type: "failed", code: "tool_blocked" });
      expect(agent.killed).toBe(true);
      expect(toolRequests).toBe(0);
      for (const answer of agent.answers()) {
        if (answer.id === "perm-1")
          expect(answer.result).toEqual({ outcome: { outcome: "selected", optionId: "nao" } });
        else expect(answer.error?.code).toBe(JSONRPC_METHOD_NOT_FOUND);
      }
    });
  }

  test("sem opção de recusa a permissão volta como cancelada", async () => {
    const ctx = setup();
    const { events } = await prompted(ctx);
    const agent = ctx.acp.last;
    agent.send({
      id: "perm-2",
      method: "session/request_permission",
      params: { sessionId: agent.newSessionId, options: [{ optionId: "sim", kind: "allow_always" }] },
    });
    await until(ended(events));
    expect(agent.answers()[0]?.result).toEqual({ outcome: { outcome: "cancelled" } });
  });
});

describe("cancelamento e isolamento", () => {
  test("interromper manda session/cancel, para o agente e não responde mais nada", async () => {
    const ctx = setup();
    const { run, events } = await prompted(ctx);
    const agent = ctx.acp.last;
    agent.chunk("começo");
    await until(() => events.length === 1);
    run.controller.abort();
    expect(agent.notifications("session/cancel")[0]?.params).toEqual({ sessionId: "acp-sessao-1" });
    expect(agent.killed).toBe(true);
    await new Promise((r) => setTimeout(r, 5));
    expect(events).toEqual([{ type: "delta", text: "começo" }]);
    expect(ctx.store.isCompleted(run.sessionId, MSG_1)).toBe(false);
  });

  test("sessão de um projeto nunca é continuada em outro, nem com o resumeId de outra sessão", async () => {
    const ctx = setup();
    const first = await prompted(ctx);
    ctx.acp.last.respond(ctx.acp.last.lastPrompt, { stopReason: "end_turn" });
    await until(ended(first.events));

    const other = recordingIo();
    ctx.driver.start(brainRun({ brain: GEMINI, projectId: PROJECT_B }), other.io);
    expect(other.events).toEqual([{ type: "failed", code: "project_mismatch" }]);

    const wrong = recordingIo();
    ctx.driver.start(brainRun({ brain: GEMINI, resumeId: "acp-de-outra-sessao" }), wrong.io);
    expect(wrong.events).toEqual([{ type: "failed", code: "session_mismatch" }]);
    expect(ctx.acp.spawned).toHaveLength(1);
  });

  test("mensagem concluída repetida não gera outro prompt", async () => {
    const ctx = setup();
    const first = await prompted(ctx);
    ctx.acp.last.respond(ctx.acp.last.lastPrompt, { stopReason: "end_turn" });
    await until(ended(first.events));
    const rec = recordingIo();
    const run = brainRun({ brain: GEMINI, resumeId: "acp-sessao-1" });
    ctx.driver.start(run, rec.io);
    ctx.driver.message(run.runId, MSG_1, "oi");
    await until(ended(rec.events));
    expect(rec.events).toEqual([{ type: "done", resumeId: "acp-sessao-1" }]);
    expect(ctx.acp.last.requests("session/prompt")).toHaveLength(1);
  });
});
