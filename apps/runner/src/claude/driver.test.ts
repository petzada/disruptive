// Driver do Claude Code com uma CLI simulada (#164): sem login real, sem conta, sem rede e sem gasto.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Brain } from "@disruptive/contracts/machine";

import type { RunInfo } from "../sessions.ts";
import { FakeClaude, recordingIo, tempHome } from "../testing/claude.ts";
import { FakeScheduler } from "../testing/fakes.ts";
import { ALREADY_DELIVERED_NOTE, ClaudeCodeDriver, type ClaudeDriverOptions } from "./driver.ts";
import { SessionJournal } from "./journal.ts";
import { DENIED_BUILTIN_TOOLS, instructionsFile, projectDir } from "./launch.ts";

const PROJECT_A = "3b1f5e2d-4c6a-4d8e-9f0a-1b2c3d4e5f60";
const PROJECT_B = "4c2a6f3e-5d7b-4e9f-8a1b-2c3d4e5f6a71";
const SESSION_A = "0c9e8b7a-1d2e-4f30-8a4b-5c6d7e8f9a0b";
const SESSION_B = "1d0f9c8b-2e3f-4a41-9b5c-6d7e8f9a0b1c";
const CLI_A = "aaaaaaaa-0000-4000-8000-000000000001";
const CLI_B = "bbbbbbbb-0000-4000-8000-000000000002";
const MSG_1 = "c1000000-0000-4000-8000-000000000001";
const MSG_2 = "c2000000-0000-4000-8000-000000000002";
const BRAIN: Brain = { kind: "claude", model: "claude-sonnet-5-5" };

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

let runCounter = 0;
function runInfo(over: Partial<RunInfo> = {}): RunInfo & { controller: AbortController } {
  runCounter++;
  const controller = new AbortController();
  return {
    runId: `9e000000-0000-4000-8000-${runCounter.toString(16).padStart(12, "0")}`,
    sessionId: SESSION_A,
    projectId: PROJECT_A,
    instructions: "Você é o bot de testes. Seja breve.",
    brain: BRAIN,
    signal: controller.signal,
    controller,
    ...over,
  };
}

function setup(opts: { signedIn?: boolean; journalFile?: boolean; driver?: Partial<ClaudeDriverOptions> } = {}) {
  const home = tempHome(opts.signedIn ?? true);
  cleanups.push(home.cleanup);
  const claude = new FakeClaude();
  const scheduler = new FakeScheduler();
  const journalFile = join(home.paths.stateDir, "sessions.json");
  // The CLI sessions the journal makes, in order: CLI_A, CLI_B, then others.
  let ids = 0;
  const newId = () => [CLI_A, CLI_B][ids++] ?? `dddddddd-0000-4000-8000-${ids.toString(16).padStart(12, "0")}`;
  const makeJournal = () =>
    opts.journalFile
      ? new SessionJournal(journalFile, scheduler.now.bind(scheduler), newId)
      : SessionJournal.inMemory(scheduler.now.bind(scheduler), newId);
  const make = (journal = makeJournal()) =>
    new ClaudeCodeDriver({
      paths: home.paths,
      journal,
      spawn: claude.spawn,
      env: {
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "chave-paga-de-teste",
        DISRUPTIVE_MACHINE_CREDENTIAL: "x".repeat(20),
      },
      scheduler,
      idleMs: 60_000,
      silenceMs: 30_000,
      ...opts.driver,
    });
  return { home, claude, scheduler, driver: make(), make, makeJournal };
}

describe("login", () => {
  test("sem login no container a execução falha com login_required e nenhuma CLI sobe", () => {
    const { driver, claude } = setup({ signedIn: false });
    const { io, events } = recordingIo();
    driver.start(runInfo(), io);
    expect(events).toEqual([{ type: "failed", code: "login_required" }]);
    expect(claude.spawned).toHaveLength(0);
  });

  test("login recusado pela CLI vira login_required, sem o texto do provedor", () => {
    const { driver, claude } = setup();
    const { io, events } = recordingIo();
    const run = runInfo();
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "oi");
    claude.last.error(CLI_A, "Invalid API key · Please run /login");
    expect(events).toEqual([{ type: "failed", code: "login_required" }]);
    expect(claude.last.killed).toBe(true);
  });
});

describe("lançamento", () => {
  test("todas as ferramentas desligadas, sem MCP, sem settings e sem chave paga no ambiente", () => {
    const { driver, claude, home } = setup();
    const run = runInfo();
    driver.start(run, recordingIo().io);
    const cli = claude.last;
    expect(cli.flag("--tools")).toBe("");
    expect(cli.flag("--disallowedTools")).toBe(DENIED_BUILTIN_TOOLS.join(","));
    expect(cli.flag("--permission-mode")).toBe("dontAsk");
    expect(cli.flag("--setting-sources")).toBe("");
    expect(cli.args).toContain("--strict-mcp-config");
    expect(cli.args).toContain("--exclude-dynamic-system-prompt-sections");
    expect(cli.args).not.toContain("--mcp-config");
    expect(cli.flag("--model")).toBe(BRAIN.model);
    expect(cli.args).not.toContain("--fallback-model");
    // Sessão nova: --session-id, nunca --resume.
    expect(cli.args).toContain("--session-id");
    expect(cli.args).not.toContain("--resume");
    expect(cli.opts.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(cli.opts.env.DISRUPTIVE_MACHINE_CREDENTIAL).toBeUndefined();
    expect(cli.opts.env.CLAUDE_CONFIG_DIR).toBe(home.paths.configDir);
    expect(cli.opts.cwd).toBe(projectDir(home.paths, PROJECT_A));
    // Instruções num arquivo fora da pasta do projeto, com o texto exato.
    const file = cli.flag("--append-system-prompt-file") ?? "";
    expect(file).toBe(instructionsFile(home.paths, SESSION_A));
    expect(readFileSync(file, "utf8")).toBe(run.instructions);
  });

  test("CLI ausente ou modelo inválido falham sem efeito", () => {
    const { driver, claude } = setup();
    claude.failSpawn = true;
    const a = recordingIo();
    driver.start(runInfo(), a.io);
    expect(a.events).toEqual([{ type: "failed", code: "brain_unavailable" }]);
    claude.failSpawn = false;
    const b = recordingIo();
    driver.start(runInfo({ brain: { kind: "claude", model: "x; rm -rf /" } }), b.io);
    expect(b.events).toEqual([{ type: "failed", code: "invalid_brain" }]);
    expect(claude.spawned).toHaveLength(0);
  });
});

describe("turno", () => {
  test("streaming em ordem, uso e done com a sessão da CLI como resumeId", () => {
    const { driver, claude } = setup();
    const { io, events } = recordingIo();
    const run = runInfo();
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "Qual é a capital?");
    const cli = claude.last;
    cli.init(CLI_A);
    cli.delta("Bra");
    cli.delta("sília.");
    cli.result(CLI_A, { input_tokens: 100, output_tokens: 7 });
    expect(cli.messages).toEqual(["Qual é a capital?"]);
    expect(events).toEqual([
      { type: "delta", text: "Bra" },
      { type: "delta", text: "sília." },
      { type: "usage", model: "claude-sonnet-5-5", inputTokens: 100, outputTokens: 7 },
      { type: "done", resumeId: CLI_A },
    ]);
  });

  test("histórico incremental: o próximo turno reaproveita o processo e escreve só a mensagem nova", () => {
    const { driver, claude, home } = setup();
    const first = runInfo();
    driver.start(first, recordingIo().io);
    driver.message(first.runId, MSG_1, "primeira");
    claude.last.init(CLI_A);
    claude.last.result(CLI_A);
    const before = readFileSync(instructionsFile(home.paths, SESSION_A), "utf8");

    const second = runInfo({ resumeId: CLI_A });
    const { io, events } = recordingIo();
    driver.start(second, io);
    driver.message(second.runId, MSG_2, "segunda");
    claude.last.init(CLI_A);
    claude.last.result(CLI_A);
    expect(claude.spawned).toHaveLength(1);
    expect(claude.last.messages).toEqual(["primeira", "segunda"]);
    expect(events.at(-1)).toEqual({ type: "done", resumeId: CLI_A });
    // Prefixo estável: o arquivo de instruções não mudou.
    expect(readFileSync(instructionsFile(home.paths, SESSION_A), "utf8")).toBe(before);
  });

  test("várias mensagens no mesmo turno vão uma por vez, e o done só vem no fim", () => {
    const { driver, claude } = setup();
    const { io, events } = recordingIo();
    const run = runInfo();
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "um");
    driver.message(run.runId, MSG_2, "dois");
    expect(claude.last.messages).toEqual(["um"]);
    claude.last.result(CLI_A);
    expect(claude.last.messages).toEqual(["um", "dois"]);
    expect(events.filter((e) => e.type === "done")).toHaveLength(0);
    claude.last.result(CLI_A);
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
  });

  test("processo parado por ociosidade: o próximo turno retoma com --resume", async () => {
    const { driver, claude, scheduler } = setup();
    const run = runInfo();
    driver.start(run, recordingIo().io);
    driver.message(run.runId, MSG_1, "oi");
    claude.last.init(CLI_A);
    claude.last.result(CLI_A);
    await scheduler.advance(60_000);
    expect(claude.last.killed).toBe(true);
    expect(driver.processes).toBe(0);
    driver.start(runInfo({ resumeId: CLI_A }), recordingIo().io);
    expect(claude.spawned).toHaveLength(2);
    expect(claude.last.flag("--resume")).toBe(CLI_A);
  });

  test("instruções ou modelo diferentes trocam o processo, sem misturar prefixos", () => {
    const { driver, claude } = setup();
    const run = runInfo();
    driver.start(run, recordingIo().io);
    driver.message(run.runId, MSG_1, "oi");
    claude.last.init(CLI_A);
    claude.last.result(CLI_A);
    driver.start(runInfo({ instructions: "Outras instruções." }), recordingIo().io);
    expect(claude.spawned).toHaveLength(2);
    expect(claude.spawned[0]?.killed).toBe(true);
    expect(claude.last.flag("--resume")).toBe(CLI_A);
  });
});

describe("interrupção, queda e silêncio", () => {
  test("interrupção para a CLI; saída posterior é ignorada e o próximo turno retoma", () => {
    const { driver, claude } = setup();
    const { io, events } = recordingIo();
    const run = runInfo();
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "tarefa longa");
    claude.last.init(CLI_A);
    claude.last.delta("começando");
    run.controller.abort();
    expect(claude.last.killed).toBe(true);
    claude.last.delta("depois");
    expect(events).toEqual([{ type: "delta", text: "começando" }]);
    driver.start(runInfo(), recordingIo().io);
    expect(claude.last.flag("--resume")).toBe(CLI_A);
  });

  test("CLI que morre no meio do turno falha com brain_exited, sem tentar de novo sozinha", () => {
    const { driver, claude } = setup();
    const { io, events } = recordingIo();
    const run = runInfo();
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "oi");
    claude.last.init(CLI_A);
    claude.last.exit(1);
    expect(events).toEqual([{ type: "failed", code: "brain_exited" }]);
    expect(claude.spawned).toHaveLength(1);
    expect(claude.last.messages).toEqual(["oi"]);
  });

  test("CLI calada além do limite é parada com brain_stalled", async () => {
    const { driver, claude, scheduler } = setup();
    const { io, events } = recordingIo();
    const run = runInfo();
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "oi");
    await scheduler.advance(29_999);
    expect(events).toEqual([]);
    await scheduler.advance(1);
    expect(events).toEqual([{ type: "failed", code: "brain_stalled" }]);
    expect(claude.last.killed).toBe(true);
  });

  test("pedido de ferramenta com ferramentas desligadas para a CLI com tool_blocked", () => {
    const { driver, claude } = setup();
    const { io, events } = recordingIo();
    const run = runInfo();
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "rode ls");
    claude.last.line({
      type: "assistant",
      parent_tool_use_id: null,
      message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] },
    });
    expect(events).toEqual([{ type: "failed", code: "tool_blocked" }]);
    expect(claude.last.killed).toBe(true);
  });

  test("sessão que a CLI não encontra mais começa outra na mesma conta e projeto", () => {
    const { driver, claude } = setup();
    const { io, events } = recordingIo();
    const run = runInfo({ resumeId: CLI_B });
    driver.start(run, io);
    expect(claude.last.flag("--resume")).toBe(CLI_B);
    driver.message(run.runId, MSG_1, "oi");
    claude.last.error(CLI_B, "No conversation found with session ID: x");
    expect(events).toEqual([{ type: "failed", code: "resume_unavailable" }]);
    driver.start(runInfo(), recordingIo().io);
    expect(claude.last.args).toContain("--session-id");
    expect(claude.last.flag("--session-id")).not.toBe(CLI_B);
  });

  test("sessão ocupada e limite de processos", () => {
    const { driver } = setup({ driver: { maxProcesses: 1 } });
    driver.start(runInfo(), recordingIo().io);
    const busy = recordingIo();
    driver.start(runInfo(), busy.io);
    expect(busy.events).toEqual([{ type: "failed", code: "session_busy" }]);
    const full = recordingIo();
    driver.start(runInfo({ sessionId: SESSION_B }), full.io);
    expect(full.events).toEqual([{ type: "failed", code: "capacity" }]);
  });
});

describe("retomada sem duplicar efeito", () => {
  test("após reiniciar o runner, mensagem já lida pela CLI não é escrita de novo", () => {
    const { driver, claude, make, makeJournal } = setup({ journalFile: true });
    const run = runInfo();
    driver.start(run, recordingIo().io);
    driver.message(run.runId, MSG_1, "faça o relatório");
    claude.last.init(CLI_A);
    claude.last.delta("parcial");
    // O container cai aqui: a CLI morre junto e o runner sobe de novo com o mesmo volume.
    driver.close();
    const restarted = make(makeJournal());
    const again = runInfo({ resumeId: CLI_A });
    const { io, events } = recordingIo();
    restarted.start(again, io);
    restarted.message(again.runId, MSG_1, "faça o relatório");
    const cli = claude.last;
    expect(cli.flag("--resume")).toBe(CLI_A);
    expect(cli.messages).toEqual([ALREADY_DELIVERED_NOTE]);
    cli.init(CLI_A);
    cli.result(CLI_A);
    expect(events.at(-1)).toEqual({ type: "done", resumeId: CLI_A });
  });

  test("mensagem que a CLI não chegou a ler é entregue de novo, uma vez", () => {
    const { driver, claude, make, makeJournal } = setup({ journalFile: true });
    const run = runInfo();
    driver.start(run, recordingIo().io);
    driver.message(run.runId, MSG_1, "oi");
    // Nada saiu da CLI antes da queda.
    driver.close();
    const restarted = make(makeJournal());
    const again = runInfo();
    restarted.start(again, recordingIo().io);
    restarted.message(again.runId, MSG_1, "oi");
    expect(claude.last.messages).toEqual(["oi"]);
  });
});

describe("troca de projeto", () => {
  test("cada projeto tem sua pasta e sua sessão da CLI; nada é retomado entre eles", () => {
    const { driver, claude, home } = setup();
    const a = runInfo();
    driver.start(a, recordingIo().io);
    driver.message(a.runId, MSG_1, "no projeto A");
    claude.last.init(CLI_A);
    claude.last.result(CLI_A);
    const cliA = claude.last;

    const b = runInfo({ sessionId: SESSION_B, projectId: PROJECT_B });
    driver.start(b, recordingIo().io);
    const cliB = claude.last;
    expect(cliB).not.toBe(cliA);
    expect(cliB.opts.cwd).toBe(projectDir(home.paths, PROJECT_B));
    expect(cliB.opts.cwd).not.toBe(cliA.opts.cwd);
    expect(cliB.args).not.toContain("--resume");
    expect(cliB.flag("--session-id")).not.toBe(CLI_A);
    // O ambiente é montado do zero a cada processo: nada de um projeto passa ao outro.
    expect(cliB.opts.env).toEqual(cliA.opts.env);
  });

  test("sessão de um projeto pedida em outro, ou resumeId de outro projeto, é recusada", () => {
    const { driver, claude } = setup();
    const a = runInfo();
    driver.start(a, recordingIo().io);
    driver.message(a.runId, MSG_1, "oi");
    claude.last.init(CLI_A);
    claude.last.result(CLI_A);

    const wrongProject = recordingIo();
    driver.start(runInfo({ projectId: PROJECT_B }), wrongProject.io);
    expect(wrongProject.events).toEqual([{ type: "failed", code: "project_mismatch" }]);

    const stolenResume = recordingIo();
    driver.start(runInfo({ sessionId: SESSION_B, projectId: PROJECT_B, resumeId: CLI_A }), stolenResume.io);
    expect(stolenResume.events).toEqual([{ type: "failed", code: "project_mismatch" }]);
    expect(claude.spawned).toHaveLength(1);
    // A mesma sessão B no projeto B, sem o resume alheio, começa limpa.
    driver.start(runInfo({ sessionId: SESSION_B, projectId: PROJECT_B, resumeId: CLI_B }), recordingIo().io);
    expect(claude.last.flag("--resume")).toBe(CLI_B);
  });
});

describe("aceite comprovado, falha antes do processamento e resultado concluído", () => {
  test.each([
    ["authentication_failed", "Not logged in · Please run /login", "login_required"],
    ["rate_limit", "Claude AI usage limit reached", "plan_limit"],
    ["invalid_request", "There's an issue with the selected model (x). It may not exist", "model_unavailable"],
  ])(
    "recusa da CLI (%s) antes do modelo: nada é marcado e a repetição escreve o pedido original",
    (error, text, code) => {
      const { driver, claude, make, makeJournal } = setup({ journalFile: true });
      const { io, events } = recordingIo();
      const run = runInfo();
      driver.start(run, io);
      driver.message(run.runId, MSG_1, "faça o relatório");
      claude.last.refused(error, text);
      expect(events).toEqual([{ type: "failed", code }]);

      // Mesmo processo novo (sem reinício) e depois de um reinício: o pedido vai inteiro, nunca a nota.
      const retry = runInfo({ resumeId: CLI_A });
      driver.start(retry, recordingIo().io);
      driver.message(retry.runId, MSG_1, "faça o relatório");
      expect(claude.last.messages).toEqual(["faça o relatório"]);
      driver.close();
      const restarted = make(makeJournal());
      const again = runInfo({ resumeId: CLI_A });
      restarted.start(again, recordingIo().io);
      restarted.message(again.runId, MSG_1, "faça o relatório");
      expect(claude.last.messages).toEqual(["faça o relatório"]);
    },
  );

  test("queda depois de um delta: a repetição pede para continuar, sem reescrever o pedido", () => {
    const { driver, claude } = setup();
    const run = runInfo();
    driver.start(run, recordingIo().io);
    driver.message(run.runId, MSG_1, "faça o relatório");
    claude.last.init(CLI_A);
    claude.last.delta("parcial");
    claude.last.exit(1);
    const again = runInfo({ resumeId: CLI_A });
    driver.start(again, recordingIo().io);
    driver.message(again.runId, MSG_1, "faça o relatório");
    expect(claude.last.messages).toEqual([ALREADY_DELIVERED_NOTE]);
  });

  test("resultado já concluído: a repetição não pede outro turno, nem depois de reiniciar", () => {
    const { driver, claude, make, makeJournal } = setup({ journalFile: true });
    const run = runInfo();
    driver.start(run, recordingIo().io);
    driver.message(run.runId, MSG_1, "faça o relatório");
    claude.last.init(CLI_A);
    claude.last.delta("pronto");
    claude.last.result(CLI_A);
    const writes = claude.last.writes.length;

    const repeat = runInfo({ resumeId: CLI_A });
    const first = recordingIo();
    driver.start(repeat, first.io);
    driver.message(repeat.runId, MSG_1, "faça o relatório");
    expect(claude.last.writes).toHaveLength(writes);
    expect(first.events).toEqual([{ type: "done", resumeId: CLI_A }]);

    driver.close();
    const restarted = make(makeJournal());
    const again = runInfo({ resumeId: CLI_A });
    const second = recordingIo();
    restarted.start(again, second.io);
    restarted.message(again.runId, MSG_1, "faça o relatório");
    expect(claude.last.writes).toHaveLength(0);
    expect(second.events).toEqual([{ type: "done", resumeId: CLI_A }]);
  });

  test("numa execução com várias mensagens, só as não concluídas vão para a CLI", () => {
    const { driver, claude } = setup();
    const run = runInfo();
    driver.start(run, recordingIo().io);
    driver.message(run.runId, MSG_1, "um");
    claude.last.init(CLI_A);
    claude.last.result(CLI_A);
    const again = runInfo({ resumeId: CLI_A });
    const { io, events } = recordingIo();
    driver.start(again, io);
    driver.message(again.runId, MSG_1, "um");
    expect(events).toEqual([{ type: "done", resumeId: CLI_A }]);
    const third = runInfo({ resumeId: CLI_A });
    driver.start(third, recordingIo().io);
    driver.message(third.runId, MSG_2, "dois");
    expect(claude.last.messages).toEqual(["um", "dois"]);
  });
});

describe("vínculo da sessão da CLI", () => {
  test("init ou result com outro session_id param a CLI com session_mismatch e não mudam o diário", () => {
    for (const where of ["init", "result"] as const) {
      const { driver, claude } = setup();
      const { io, events } = recordingIo();
      const run = runInfo();
      driver.start(run, io);
      driver.message(run.runId, MSG_1, "oi");
      if (where === "init") claude.last.init(CLI_B);
      else claude.last.result(CLI_B);
      expect(events).toEqual([{ type: "failed", code: "session_mismatch" }]);
      expect(claude.last.killed).toBe(true);
      // A sessão continua a do diário, nunca a que a CLI inventou; nada foi marcado como criado.
      driver.start(runInfo(), recordingIo().io);
      expect(claude.last.flag("--session-id")).toBe(CLI_A);
    }
  });

  test("o mesmo id em maiúsculas é o mesmo id: aceito na própria sessão, recusado em outra", () => {
    const { driver, claude } = setup();
    const a = runInfo();
    driver.start(a, recordingIo().io);
    driver.message(a.runId, MSG_1, "oi");
    claude.last.init(CLI_A.toUpperCase());
    claude.last.result(CLI_A.toUpperCase());

    const own = recordingIo();
    const mine = runInfo({ sessionId: SESSION_A.toUpperCase(), resumeId: CLI_A.toUpperCase() });
    driver.start(mine, own.io);
    expect(own.events).toEqual([]);
    expect(claude.spawned).toHaveLength(1);
    mine.controller.abort();

    const sameProject = recordingIo();
    driver.start(runInfo({ sessionId: SESSION_B, resumeId: CLI_A.toUpperCase() }), sameProject.io);
    expect(sameProject.events).toEqual([{ type: "failed", code: "session_mismatch" }]);
    const otherProject = recordingIo();
    driver.start(
      runInfo({ sessionId: SESSION_B, projectId: PROJECT_B, resumeId: CLI_A.toUpperCase() }),
      otherProject.io,
    );
    expect(otherProject.events).toEqual([{ type: "failed", code: "project_mismatch" }]);
  });

  test("session_busy não muda o vínculo nem o processo", () => {
    const { driver, claude } = setup({ journalFile: true });
    const run = runInfo();
    driver.start(run, recordingIo().io);
    const busy = recordingIo();
    driver.start(runInfo({ resumeId: CLI_B }), busy.io);
    expect(busy.events).toEqual([{ type: "failed", code: "session_busy" }]);
    driver.message(run.runId, MSG_1, "oi");
    claude.last.init(CLI_A);
    claude.last.result(CLI_A);
    expect(claude.spawned).toHaveLength(1);
    // Sem resumeId do servidor, o diário segue na sessão A da CLI, não na que veio com o pedido recusado.
    driver.start(runInfo(), recordingIo().io);
    expect(claude.spawned).toHaveLength(1);
    driver.close();
    driver.start(runInfo(), recordingIo().io);
    expect(claude.last.flag("--resume")).toBe(CLI_A);
  });

  test("diário corrompido: nenhuma execução começa e o arquivo fica intacto", () => {
    const { claude, make, home } = setup();
    const file = join(home.paths.stateDir, "sessions.json");
    mkdirSync(home.paths.stateDir, { recursive: true });
    writeFileSync(file, "{não é json");
    const driver = make(new SessionJournal(file));
    const { io, events } = recordingIo();
    driver.start(runInfo(), io);
    expect(events).toEqual([{ type: "failed", code: "journal_unavailable" }]);
    expect(claude.spawned).toHaveLength(0);
    expect(readFileSync(file, "utf8")).toBe("{não é json");
  });
});
