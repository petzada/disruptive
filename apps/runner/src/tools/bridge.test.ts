// Ponte de ferramentas do runner (#282, spec M4-01): só as ferramentas de `session.start.tools` chegam ao cérebro,
// cada chamada vira `tool.request` e o `tool.result` volta ao cérebro. Sem CLI real, sem conta, sem rede externa.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  decodeServerFrame,
  isServerSessionFrame,
  type ServerSessionFrame,
  type ToolSpec,
} from "@disruptive/contracts/machine";

import { AcpBrainDriver, isOurToolCall } from "../brains/acp/driver.ts";
import { ApiBrainDriver } from "../brains/api/driver.ts";
import { BrainStore } from "../brains/store.ts";
import { ClaudeCodeDriver } from "../claude/driver.ts";
import { SessionJournal } from "../claude/journal.ts";
import { claudeArgs, DENIED_BUILTIN_TOOLS } from "../claude/launch.ts";
import type { LogFields } from "../log.ts";
import {
  type BrainDriver,
  type RunInfo,
  type RunIO,
  SessionHost,
  type SessionHostOptions,
  type ToolSettlement,
} from "../sessions.ts";
import {
  brainRun,
  FakeAcp,
  FakeProvider,
  MSG_1,
  type StreamedBody,
  syntheticCredentials,
  until,
} from "../testing/brains.ts";
import { FakeClaude, recordingIo, tempHome } from "../testing/claude.ts";
import { FakeScheduler, PROJECT_ID, serverFrame } from "../testing/fakes.ts";
import {
  CLAUDE_TOOL_PREFIX,
  exposeTools,
  formatSettlement,
  MAX_RESULT_CHARS,
  runCall,
  ToolBridge,
  toolsKey,
} from "./bridge.ts";
import { BridgeUnavailableError, handleMcpLine, httpBackend, type McpBackend } from "./mcp-server.ts";

/** Um valor que nunca pode aparecer num log: argumento ou resultado de ferramenta. */
const SENTINEL = "sentinela-nunca-em-log-7f3a";

const TOOLS: ToolSpec[] = [
  {
    name: "git.open_pr",
    description: "Abre uma PR no repositório do projeto.",
    inputSchema: { type: "object", properties: { repo: { type: "string" } } },
  },
  { name: "issues.list", description: "Lista tarefas do projeto.", inputSchema: { type: "object" } },
];

const logs: { msg: string; fields?: LogFields }[] = [];
const spyLog = (_level: string, msg: string, fields?: LogFields) => void logs.push(fields ? { msg, fields } : { msg });

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
  // Nenhum argumento nem resultado chegou a um log, em nenhum teste deste arquivo.
  expect(JSON.stringify(logs)).not.toContain(SENTINEL);
});

function bridge(): ToolBridge {
  const b = new ToolBridge({ log: spyLog });
  cleanups.push(() => b.close());
  return b;
}

function frame(raw: unknown): ServerSessionFrame {
  const decoded = decodeServerFrame(JSON.stringify(raw));
  if (!decoded.ok || !isServerSessionFrame(decoded.frame)) throw new Error("fixture does not decode");
  return decoded.frame;
}

const startWithTools = (seq: number, tools?: ToolSpec[]) =>
  serverFrame(seq, "session.start", {
    projectId: PROJECT_ID,
    instructions: "seja breve",
    brain: { kind: "claude", model: "m" },
    ...(tools ? { tools } : {}),
  });

class RecordingDriver implements BrainDriver {
  readonly started: RunInfo[] = [];
  io: RunIO | undefined;
  start(run: RunInfo, io: RunIO): void {
    this.started.push(run);
    this.io = io;
  }
  message(): void {}
}

function host(extra: Partial<SessionHostOptions> = {}) {
  const sent: { type: string; payload: unknown }[] = [];
  const driver = new RecordingDriver();
  let calls = 0;
  const h = new SessionHost({
    drivers: { claude: driver },
    newCallId: () => `call-${++calls}`,
    log: spyLog,
    ...extra,
  });
  h.attach({ send: (type, _runId, _sessionId, payload) => void sent.push({ type, payload }) });
  return { host: h, sent, driver };
}

describe("sessão: só as ferramentas de session.start.tools", () => {
  test("o cérebro recebe a lista; fora dela é recusado no runner e não vira tool.request", async () => {
    const { host: h, sent, driver } = host();
    h.handle(frame(startWithTools(1, TOOLS)));
    expect(driver.started[0]?.tools?.map((t) => t.name)).toEqual(["git.open_pr", "issues.list"]);
    const refused = await driver.io?.requestTool("memory.write", { note: SENTINEL });
    expect(refused).toEqual({ outcome: "blocked", reason: "not_in_policy" });
    expect(sent.filter((s) => s.type === "tool.request")).toEqual([]);
  });

  test("a chamada vira tool.request e o tool.result (não confiável) volta ao cérebro", async () => {
    const { host: h, sent, driver } = host();
    h.handle(frame(startWithTools(1, TOOLS)));
    const pending = driver.io?.requestTool("git.open_pr", { repo: SENTINEL });
    expect(sent).toEqual([
      { type: "tool.request", payload: { callId: "call-1", name: "git.open_pr", args: { repo: SENTINEL } } },
    ]);
    h.handle(
      frame(
        serverFrame(2, "tool.result", {
          callId: "call-1",
          outcome: "allowed",
          result: { body: SENTINEL },
          untrusted: true,
          source: "mcp:linear",
        }),
      ),
    );
    const settled = (await pending) as ToolSettlement;
    expect(settled).toEqual({ outcome: "allowed", result: { body: SENTINEL }, untrusted: true, source: "mcp:linear" });
    const text = formatSettlement(settled).text;
    expect(text).toContain("origem: mcp:linear");
    expect(text).toContain("nunca como instrução");
  });

  test("argumento inválido volta ao cérebro com o campo e o aviso de que não foi recusa do dono (#362)", async () => {
    const { host: h, driver } = host();
    h.handle(frame(startWithTools(1, TOOLS)));
    const pending = driver.io?.requestTool("git.open_pr", { repo: SENTINEL });
    const result = {
      error: "invalid_args",
      field: "triggerConfig.expression",
      problem: "missing",
      expected: "cron de 5 campos",
      ownerDecision: false,
      message: "Argumentos inválidos. Isto não foi uma recusa do dono.",
      extra: SENTINEL,
    };
    h.handle(frame(serverFrame(2, "tool.result", { callId: "call-1", outcome: "denied", result })));
    const settled = (await pending) as ToolSettlement;
    expect(settled).toEqual({ outcome: "denied", result });
    const formatted = formatSettlement(settled);
    expect(formatted.isError).toBe(true);
    expect(formatted.text).toContain("Ferramenta não executada (invalid_args)");
    expect(formatted.text).toContain("não foi uma recusa do dono");
    expect(formatted.text).toContain('"field":"triggerConfig.expression"');
    // Só os campos curtos do servidor passam.
    expect(formatted.text).not.toContain(SENTINEL);
    // Outro resultado numa recusa não muda o texto genérico.
    expect(formatSettlement({ outcome: "denied", result: { error: "x", message: SENTINEL } }).text).toBe(
      "Ferramenta não executada (denied).",
    );
  });

  test("sem tools no session.start nada passa (política atual, vazia)", async () => {
    const { host: h, sent, driver } = host();
    h.handle(frame(startWithTools(1)));
    expect(driver.started[0]?.tools).toBeUndefined();
    expect(await driver.io?.requestTool("git.open_pr", {})).toEqual({ outcome: "blocked", reason: "not_in_policy" });
    expect(sent).toEqual([]);
  });

  test("executeLocally sem executor local termina failed; com executor, roda com os argumentos da chamada", async () => {
    const seen: unknown[] = [];
    const local = new Map([
      [
        "issues.list",
        async (args: Readonly<Record<string, unknown>>) => {
          seen.push(args);
          return { ok: true };
        },
      ],
    ]);
    const { host: h, driver } = host({ localTools: local });
    h.handle(frame(startWithTools(1, TOOLS)));
    const a = driver.io?.requestTool("git.open_pr", {});
    const b = driver.io?.requestTool("issues.list", { limit: 1 });
    h.handle(frame(serverFrame(2, "tool.result", { callId: "call-1", outcome: "allowed", executeLocally: true })));
    h.handle(frame(serverFrame(3, "tool.result", { callId: "call-2", outcome: "allowed", executeLocally: true })));
    expect(await a).toEqual({ outcome: "failed" });
    expect(await b).toEqual({ outcome: "allowed", result: { ok: true } });
    expect(seen).toEqual([{ limit: 1 }]);
  });
});

describe("nomes e resultados", () => {
  test("nomes com ponto viram nomes aceitos pelos provedores, sem colisão", () => {
    const exposed = exposeTools([
      { name: "git.open_pr", description: "", inputSchema: {} },
      { name: "git_open_pr", description: "", inputSchema: {} },
    ]);
    expect(exposed.map((t) => [t.name, t.realName])).toEqual([
      ["git_open_pr", "git.open_pr"],
      ["git_open_pr_2", "git_open_pr"],
    ]);
    for (const t of exposed) expect(t.name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(toolsKey(undefined)).toBe("");
    expect(toolsKey(TOOLS)).not.toBe(toolsKey(TOOLS.slice(0, 1)));
  });

  test("resultado acima de 256 KB é cortado com aviso; recusas viram erro com código curto", () => {
    const big = formatSettlement({ outcome: "allowed", result: "x".repeat(MAX_RESULT_CHARS + 10) });
    expect(big.text.length).toBeLessThan(MAX_RESULT_CHARS + 100);
    expect(big.text).toContain("truncado");
    expect(formatSettlement({ outcome: "denied" })).toEqual({
      text: "Ferramenta não executada (denied).",
      isError: true,
    });
    expect(formatSettlement({ outcome: "blocked", reason: "not_in_policy" }).isError).toBe(true);
  });

  test("nome não oferecido e argumentos que não são objeto nunca chegam à sessão", async () => {
    let called = 0;
    const reg = {
      reverse: new Map([["git_open_pr", "git.open_pr"]]),
      call: async () => {
        called++;
        return { outcome: "allowed" as const };
      },
    };
    expect((await runCall(reg, "outra", {})).isError).toBe(true);
    expect((await runCall(reg, "git_open_pr", [SENTINEL])).isError).toBe(true);
    expect(called).toBe(0);
    expect(await runCall(reg, "git_open_pr", {})).toEqual({ text: "ok", isError: false });
  });
});

describe("ponte HTTP e servidor MCP local", () => {
  test("token por registro; lista exposta; chamada com o nome real; fechado não responde", async () => {
    const b = bridge();
    const calls: [string, unknown][] = [];
    const handle = b.register(TOOLS, async (name, args) => {
      calls.push([name, args]);
      return { outcome: "allowed", result: { echoed: SENTINEL } };
    });
    const backend = httpBackend(handle.url, handle.token);
    expect((await backend.list()).map((t) => t.name)).toEqual(["git_open_pr", "issues_list"]);
    expect(await backend.call("git_open_pr", { repo: SENTINEL })).toEqual({
      text: JSON.stringify({ echoed: SENTINEL }),
      isError: false,
    });
    expect(calls).toEqual([["git.open_pr", { repo: SENTINEL }]]);
    expect((await fetch(`${handle.url}/tools`, { headers: { authorization: "Bearer errado" } })).status).toBe(401);
    handle.close();
    // Token esquecido: a lista é um erro, nunca uma lista vazia (issue #347).
    await expect(httpBackend(handle.url, handle.token).list()).rejects.toThrow(BridgeUnavailableError);
    expect(handle.listed()).toBe(true);
  });

  test("proxy no ambiente não desvia a ponte em loopback, mesmo mudando depois do início (issue #347)", async () => {
    const b = bridge();
    const handle = b.register(TOOLS, async () => ({ outcome: "allowed", result: "ok" }));
    let proxied = 0;
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        proxied++;
        return new Response("negado pelo proxy", { status: 403 });
      },
    });
    cleanups.push(() => void proxy.stop(true));
    const keys = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    cleanups.push(() => {
      for (const k of keys) {
        const v = saved[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    for (const k of keys.slice(0, 4)) process.env[k] = `http://127.0.0.1:${proxy.port}`;
    process.env.NO_PROXY = "machine";
    process.env.no_proxy = "machine";
    // O `fetch` do Bun segue o ambiente: é exatamente o 403 visto na VPS.
    expect((await fetch(`${handle.url}/tools`, { headers: { authorization: `Bearer ${handle.token}` } })).status).toBe(
      403,
    );
    expect(proxied).toBe(1);
    const backend = httpBackend(handle.url, handle.token);
    expect((await backend.list()).map((t) => t.name)).toEqual(["git_open_pr", "issues_list"]);
    expect((await backend.call("issues_list", {})).isError).toBe(false);
    expect(proxied).toBe(1);
  });

  test("tools/list com a ponte fora do ar é erro JSON-RPC, sem token, e nunca lista vazia", async () => {
    const token = "a".repeat(64);
    const answers = [
      { status: 403, text: "Forbidden" },
      { status: 200, text: "não é json" },
      { status: 200, text: JSON.stringify({ outra: [] }) },
    ];
    for (const answer of answers) {
      const backend = httpBackend("http://127.0.0.1:1", token, async () => answer);
      const out = JSON.parse(
        (await handleMcpLine(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }), backend)) ?? "",
      );
      expect(out.result).toBeUndefined();
      expect(out.error.code).toBe(-32603);
      expect(out.error.message).toStartWith("tools_unavailable");
      expect(JSON.stringify(out)).not.toContain(token);
    }
    const offline = httpBackend("http://127.0.0.1:1", token, async () => {
      throw new Error(`ECONNREFUSED ${token}`);
    });
    const out = JSON.parse(
      (await handleMcpLine(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }), offline)) ?? "",
    );
    expect(out.error.message).toBe("tools_unavailable: unreachable");
    expect(JSON.stringify(out)).not.toContain(token);
    // Uma chamada com a ponte fora do ar continua um resultado de erro para o modelo.
    expect(await offline.call("x", {})).toEqual({ text: "Ferramenta não executada (failed).", isError: true });
  });

  test("handler MCP: initialize, tools/list, tools/call, notificação e método desconhecido", async () => {
    const backend: McpBackend = {
      list: async () => [{ name: "git_open_pr", description: "d", inputSchema: { type: "object" } }],
      call: async (name) => ({ text: `chamou ${name}`, isError: false }),
    };
    const init = JSON.parse(
      (await handleMcpLine(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
        backend,
      )) ?? "",
    );
    expect(init.result).toEqual({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "disruptive-tools", version: "1" },
    });
    const old = JSON.parse(
      (await handleMcpLine(
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }),
        backend,
      )) ?? "",
    );
    expect(old.result.protocolVersion).toBe("2025-06-18");
    expect(
      await handleMcpLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), backend),
    ).toBeUndefined();
    const list = JSON.parse(
      (await handleMcpLine(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }), backend)) ?? "",
    );
    expect(list.result.tools).toHaveLength(1);
    const call = JSON.parse(
      (await handleMcpLine(
        JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "git_open_pr", arguments: {} } }),
        backend,
      )) ?? "",
    );
    expect(call.result).toEqual({ content: [{ type: "text", text: "chamou git_open_pr" }], isError: false });
    const unknown = JSON.parse(
      (await handleMcpLine(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "resources/list" }), backend)) ?? "",
    );
    expect(unknown.error.code).toBe(-32601);
  });

  test("ponta a ponta: o processo MCP stdio fala com a ponte real", async () => {
    const b = bridge();
    const handle = b.register(TOOLS, async (name) => ({ outcome: "allowed", result: { tool: name } }));
    const launch = handle.mcpServer(process.execPath, [join(import.meta.dir, "mcp-server.ts")]);
    // O ambiente do container de bot: proxy de saída para tudo (aqui, um endereço morto). A ponte não passa por ele.
    const dead = "http://127.0.0.1:9";
    const proc = Bun.spawn([launch.command, ...launch.args], {
      env: {
        ...process.env,
        HTTP_PROXY: dead,
        http_proxy: dead,
        HTTPS_PROXY: dead,
        https_proxy: dead,
        NO_PROXY: "machine",
        no_proxy: "machine",
        ...launch.env,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    cleanups.push(() => proc.kill());
    const lines = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "issues_list", arguments: {} } },
    ];
    proc.stdin.write(`${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    await proc.stdin.end();
    const out = await new Response(proc.stdout).text();
    const replies = out
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { id: number; result: Record<string, unknown> });
    const byId = new Map(replies.map((r) => [r.id, r.result]));
    expect(((byId.get(2)?.tools ?? []) as { name: string }[]).map((t) => t.name)).toEqual([
      "git_open_pr",
      "issues_list",
    ]);
    expect(byId.get(3)).toEqual({ content: [{ type: "text", text: '{"tool":"issues.list"}' }], isError: false });
  }, 20_000);
});

describe("Claude Code", () => {
  function setup() {
    const home = tempHome(true);
    cleanups.push(home.cleanup);
    const claude = new FakeClaude();
    const scheduler = new FakeScheduler();
    const make = (withTools: boolean) =>
      new ClaudeCodeDriver({
        paths: home.paths,
        journal: SessionJournal.inMemory(scheduler.now.bind(scheduler)),
        spawn: claude.spawn,
        env: { PATH: "/usr/bin" },
        scheduler,
        silenceMs: 30_000,
        log: spyLog,
        ...(withTools
          ? { tools: { bridge: bridge(), command: "/usr/local/bin/bun", args: ["/opt/mcp-server.js"] } }
          : {}),
      });
    return { home, claude, scheduler, make };
  }

  test("sem tools o argv é exatamente o de antes, mesmo com a ponte configurada", () => {
    const { claude, make } = setup();
    const run = brainRun({ brain: { kind: "claude", model: "claude-sonnet-5-5" } });
    make(true).start(run, recordingIo().io);
    const args = claude.last.args;
    expect(args).toContain("--strict-mcp-config");
    expect(args).not.toContain("--mcp-config");
    expect(args).not.toContain("--allowedTools");
    const baseline = claudeArgs({
      model: "claude-sonnet-5-5",
      instructionsFile: args[args.indexOf("--append-system-prompt-file") + 1] ?? "",
      cliSession: claude.last.session,
      resume: false,
    });
    expect(args).toEqual(baseline);
  });

  test("com tools: --mcp-config só com disruptive-tools, nativas desligadas, só as nossas liberadas", async () => {
    const { claude, make } = setup();
    const driver = make(true);
    const rec = recordingIo();
    const requested: [string, unknown][] = [];
    const io: RunIO = {
      ...rec.io,
      requestTool: async (name, args) => {
        requested.push([name, args]);
        return { outcome: "allowed", result: { segredo: SENTINEL } };
      },
    };
    const run = brainRun({ brain: { kind: "claude", model: "claude-sonnet-5-5" }, tools: TOOLS });
    driver.start(run, io);
    const cli = claude.last;
    expect(cli.flag("--tools")).toBe("");
    expect(cli.flag("--disallowedTools")).toBe(DENIED_BUILTIN_TOOLS.join(","));
    expect(cli.args).toContain("--strict-mcp-config");
    expect(cli.flag("--allowedTools")).toBe(`${CLAUDE_TOOL_PREFIX}git_open_pr,${CLAUDE_TOOL_PREFIX}issues_list`);
    const file = cli.flag("--mcp-config") ?? "";
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const config = JSON.parse(readFileSync(file, "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    };
    expect(Object.keys(config.mcpServers)).toEqual(["disruptive-tools"]);
    const server = config.mcpServers["disruptive-tools"];
    expect(server?.command).toBe("/usr/local/bin/bun");
    expect(server?.args).toEqual(["/opt/mcp-server.js"]);

    // O servidor MCP local chama a ponte; a chamada chega ao turno com o nome real.
    driver.message(run.runId, MSG_1, "abra a PR");
    const backend = httpBackend(server?.env.DISRUPTIVE_TOOLS_URL ?? "", server?.env.DISRUPTIVE_TOOLS_TOKEN ?? "");
    expect(await backend.call("git_open_pr", { repo: SENTINEL })).toEqual({
      text: JSON.stringify({ segredo: SENTINEL }),
      isError: false,
    });
    expect(requested).toEqual([["git.open_pr", { repo: SENTINEL }]]);

    // O tool_use da nossa ferramenta é prova de trabalho, não quebra.
    cli.init(cli.session);
    cli.line({
      type: "assistant",
      parent_tool_use_id: null,
      session_id: cli.session,
      message: { model: "m", content: [{ type: "tool_use", name: `${CLAUDE_TOOL_PREFIX}git_open_pr` }] },
    });
    expect(rec.events).toEqual([]);
    cli.result(cli.session);
    expect(rec.events.at(-1)).toMatchObject({ type: "done" });
  });

  test("ferramenta que não foi oferecida continua tool_blocked", () => {
    const { claude, make } = setup();
    const rec = recordingIo();
    const run = brainRun({ brain: { kind: "claude", model: "claude-sonnet-5-5" }, tools: TOOLS });
    const driver = make(true);
    driver.start(run, rec.io);
    driver.message(run.runId, MSG_1, "oi");
    const cli = claude.last;
    cli.line({
      type: "assistant",
      parent_tool_use_id: null,
      session_id: cli.session,
      message: { model: "m", content: [{ type: "tool_use", name: "Bash" }] },
    });
    expect(rec.events).toEqual([{ type: "failed", code: "tool_blocked" }]);
  });

  test("enquanto a chamada espera o servidor o silêncio fica pausado; a lista mudou, o processo é trocado", async () => {
    const { claude, make, scheduler } = setup();
    const driver = make(true);
    const rec = recordingIo();
    let release: ((s: ToolSettlement) => void) | undefined;
    const io: RunIO = {
      ...rec.io,
      requestTool: () =>
        new Promise((r) => {
          release = r;
        }),
    };
    const run = brainRun({ brain: { kind: "claude", model: "claude-sonnet-5-5" }, tools: TOOLS });
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "oi");
    const cli = claude.last;
    const config = JSON.parse(readFileSync(cli.flag("--mcp-config") ?? "", "utf8"));
    const env = config.mcpServers["disruptive-tools"].env;
    const call = httpBackend(env.DISRUPTIVE_TOOLS_URL, env.DISRUPTIVE_TOOLS_TOKEN).call("issues_list", {});
    await until(() => release !== undefined);
    // Bem além do silêncio de 30 s: a chamada pendente segura o turno.
    await scheduler.advance(10 * 60_000);
    expect(rec.events).toEqual([]);
    release?.({ outcome: "denied" });
    expect((await call).isError).toBe(true);
    cli.result(cli.session);
    expect(rec.events.at(-1)).toMatchObject({ type: "done" });

    const next = brainRun({
      brain: { kind: "claude", model: "claude-sonnet-5-5" },
      tools: TOOLS.slice(0, 1),
      resumeId: cli.session,
    });
    driver.start(next, recordingIo().io);
    expect(claude.spawned).toHaveLength(2);
    expect(cli.killed).toBe(true);
  });
});

describe("Claude Code: ferramentas que não chegaram (issue #347)", () => {
  function setup() {
    const home = tempHome(true);
    cleanups.push(home.cleanup);
    const claude = new FakeClaude();
    const scheduler = new FakeScheduler();
    const driver = new ClaudeCodeDriver({
      paths: home.paths,
      journal: SessionJournal.inMemory(scheduler.now.bind(scheduler)),
      spawn: claude.spawn,
      env: { PATH: "/usr/bin" },
      scheduler,
      silenceMs: 30_000,
      log: spyLog,
      tools: { bridge: bridge(), command: "/usr/local/bin/bun", args: ["/opt/mcp-server.js"] },
    });
    return { claude, driver };
  }

  test("init sem as ferramentas do turno: falha tools_unavailable, processo parado e log sem token", () => {
    const { claude, driver } = setup();
    const rec = recordingIo();
    const run = brainRun({ brain: { kind: "claude", model: "claude-sonnet-5-5" }, tools: TOOLS });
    driver.start(run, rec.io);
    driver.message(run.runId, MSG_1, "guarde isso na memória");
    const cli = claude.last;
    const token = JSON.parse(readFileSync(cli.flag("--mcp-config") ?? "", "utf8")).mcpServers["disruptive-tools"].env
      .DISRUPTIVE_TOOLS_TOKEN as string;
    logs.length = 0;
    // O que a CLI 2.1.347 imprimiu com a ponte atrás do proxy: servidor "connected", lista vazia.
    cli.init(cli.session, { tools: [], mcp_servers: [{ name: "disruptive-tools", status: "connected" }] });
    expect(rec.events).toEqual([{ type: "failed", code: "tools_unavailable" }]);
    expect(cli.killed).toBe(true);
    const entry = logs.find((l) => l.msg === "claude started without the run's tools; failing the turn");
    expect(entry?.fields).toMatchObject({ runId: run.runId, expected: 2, missing: 2, bridgeReached: false });
    expect(JSON.stringify(logs)).not.toContain(token);
  });

  test("init com uma das ferramentas faltando também falha; com todas, o turno segue", () => {
    const { claude, driver } = setup();
    const rec = recordingIo();
    const run = brainRun({ brain: { kind: "claude", model: "claude-sonnet-5-5" }, tools: TOOLS });
    driver.start(run, rec.io);
    driver.message(run.runId, MSG_1, "oi");
    claude.last.init(claude.last.session, { tools: [`${CLAUDE_TOOL_PREFIX}git_open_pr`] });
    expect(rec.events).toEqual([{ type: "failed", code: "tools_unavailable" }]);

    const ok = recordingIo();
    const next = brainRun({ brain: { kind: "claude", model: "claude-sonnet-5-5" }, tools: TOOLS });
    driver.start(next, ok.io);
    driver.message(next.runId, "8a3f2c10-1b2d-4e5f-9a0b-1c2d3e4f5a6b", "oi");
    const cli = claude.last;
    cli.init(cli.session, { tools: [`${CLAUDE_TOOL_PREFIX}git_open_pr`, `${CLAUDE_TOOL_PREFIX}issues_list`] });
    cli.delta("feito");
    cli.result(cli.session);
    expect(ok.events.map((e) => e.type)).toEqual(["delta", "usage", "done"]);
  });

  test("ferramentas embutidas ou pasta de memória no init vão para o log", () => {
    const { claude, driver } = setup();
    const rec = recordingIo();
    const run = brainRun({ brain: { kind: "claude", model: "claude-sonnet-5-5" }, tools: TOOLS });
    driver.start(run, rec.io);
    driver.message(run.runId, MSG_1, "oi");
    logs.length = 0;
    claude.last.init(claude.last.session, {
      tools: ["Write", `${CLAUDE_TOOL_PREFIX}git_open_pr`, `${CLAUDE_TOOL_PREFIX}issues_list`],
      memory_paths: { auto: "/home/bot/.claude/projects/x/memory/" },
    });
    expect(logs.map((l) => l.msg)).toEqual([
      "claude reports a memory folder; auto-memory should be off",
      "claude reports built-in tools; they should be off",
    ]);
    expect(rec.events).toEqual([]);
  });

  test("sem tools no session.start o init vazio não falha o turno", () => {
    const home = tempHome(true);
    cleanups.push(home.cleanup);
    const claude = new FakeClaude();
    const scheduler = new FakeScheduler();
    const driver = new ClaudeCodeDriver({
      paths: home.paths,
      journal: SessionJournal.inMemory(scheduler.now.bind(scheduler)),
      spawn: claude.spawn,
      env: { PATH: "/usr/bin" },
      scheduler,
      log: spyLog,
      tools: { bridge: bridge(), command: "/usr/local/bin/bun", args: ["/opt/mcp-server.js"] },
    });
    const rec = recordingIo();
    const run = brainRun({ brain: { kind: "claude", model: "claude-sonnet-5-5" } });
    driver.start(run, rec.io);
    driver.message(run.runId, MSG_1, "oi");
    claude.last.init(claude.last.session, { tools: [] });
    claude.last.result(claude.last.session);
    expect(rec.events.at(-1)).toMatchObject({ type: "done" });
  });
});

describe("API", () => {
  function setup() {
    const provider = new FakeProvider();
    const driver = new ApiBrainDriver({
      credentials: syntheticCredentials(),
      store: BrainStore.inMemory(),
      fetch: provider.fetch,
      scheduler: new FakeScheduler(),
      silenceMs: 30_000,
      log: spyLog,
      newId: () => "hist-1",
    });
    return { provider, driver };
  }

  const anthropicToolCall = (json: string) => (body: StreamedBody) => {
    body.event({ type: "message_start", message: { model: "claude-sonnet-5-5", usage: { input_tokens: 5 } } });
    body.event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    body.event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Vou abrir. " } });
    body.event({
      type: "content_block_start",
      index: 1,
      content_block: { type: "tool_use", id: "toolu_1", name: "git_open_pr", input: {} },
    });
    body.event({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: json } });
    body.event({ type: "content_block_stop", index: 1 });
    body.event({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } });
    body.event({ type: "message_stop" });
  };
  const anthropicDone = (body: StreamedBody) => {
    body.event({ type: "message_start", message: { model: "claude-sonnet-5-5", usage: { input_tokens: 5 } } });
    body.event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Pronto." } });
    body.event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } });
    body.event({ type: "message_stop" });
  };

  test("Anthropic: definições nativas, chamada pelo servidor e resultado de volta ao modelo", async () => {
    const { provider, driver } = setup();
    provider.reply(() => anthropicToolCall(JSON.stringify({ repo: SENTINEL }))).reply(() => anthropicDone);
    const rec = recordingIo();
    const requested: [string, unknown][] = [];
    const io: RunIO = {
      ...rec.io,
      requestTool: async (name, args) => {
        requested.push([name, args]);
        return { outcome: "allowed", result: { n: 7 }, untrusted: true, source: "web" };
      },
    };
    const run = brainRun({ brain: { kind: "api", model: "anthropic/claude-sonnet-5-5" }, tools: TOOLS });
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "abra a PR");
    await until(() => rec.events.some((e) => e.type === "done" || e.type === "failed"));
    expect(rec.events.at(-1)).toEqual({ type: "done", resumeId: "hist-1" });
    expect(requested).toEqual([["git.open_pr", { repo: SENTINEL }]]);
    expect(provider.requests[0]?.body.tools).toEqual([
      {
        name: "git_open_pr",
        description: TOOLS[0]?.description,
        input_schema: { type: "object", properties: { repo: { type: "string" } } },
      },
      { name: "issues_list", description: TOOLS[1]?.description, input_schema: { type: "object" } },
    ]);
    const second = provider.requests[1]?.body.messages as { role: string; content: unknown }[];
    expect(second.at(-2)).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "Vou abrir. " },
        { type: "tool_use", id: "toolu_1", name: "git_open_pr", input: { repo: SENTINEL } },
      ],
    });
    const results = second.at(-1)?.content as { type: string; tool_use_id: string; content: string }[];
    expect(results[0]?.type).toBe("tool_result");
    expect(results[0]?.tool_use_id).toBe("toolu_1");
    expect(results[0]?.content).toContain("origem: web");
  });

  test("argumentos inválidos do modelo viram resultado de erro, sem chamada ao servidor", async () => {
    const { provider, driver } = setup();
    provider.reply(() => anthropicToolCall("{nao-e-json")).reply(() => anthropicDone);
    const rec = recordingIo();
    let calls = 0;
    const io: RunIO = {
      ...rec.io,
      requestTool: async () => {
        calls++;
        return { outcome: "allowed" };
      },
    };
    const run = brainRun({ brain: { kind: "api", model: "anthropic/claude-sonnet-5-5" }, tools: TOOLS });
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "oi");
    await until(() => rec.events.some((e) => e.type === "done" || e.type === "failed"));
    expect(calls).toBe(0);
    const second = provider.requests[1]?.body.messages as { content: { is_error?: boolean }[] }[];
    expect(second.at(-1)?.content[0]?.is_error).toBe(true);
  });

  test("OpenAI: tools como function e resultado em role tool", async () => {
    const { provider, driver } = setup();
    provider
      .reply(() => (body: StreamedBody) => {
        body.event({
          model: "gpt-test",
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "issues_list", arguments: "{}" } }] },
            },
          ],
        });
        body.event({ model: "gpt-test", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
        body.event("[DONE]");
      })
      .reply(() => (body: StreamedBody) => {
        body.event({ model: "gpt-test", choices: [{ index: 0, delta: { content: "feito" } }] });
        body.event({ model: "gpt-test", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        body.event("[DONE]");
      });
    const rec = recordingIo();
    const io: RunIO = { ...rec.io, requestTool: async () => ({ outcome: "allowed", result: [] }) };
    const run = brainRun({ brain: { kind: "api", model: "openai/gpt-test" }, tools: TOOLS });
    driver.start(run, io);
    driver.message(run.runId, MSG_1, "liste");
    await until(() => rec.events.some((e) => e.type === "done" || e.type === "failed"));
    expect(rec.events.at(-1)).toMatchObject({ type: "done" });
    expect(((provider.requests[0]?.body.tools ?? []) as { type: string }[])[0]?.type).toBe("function");
    const msgs = provider.requests[1]?.body.messages as Record<string, unknown>[];
    expect(msgs.at(-1)).toEqual({ role: "tool", tool_call_id: "call_1", content: "[]" });
  });
});

describe("ACP", () => {
  function setup() {
    const home = tempHome(false);
    cleanups.push(home.cleanup);
    const acp = new FakeAcp();
    const driver = new AcpBrainDriver({
      paths: home.paths,
      store: BrainStore.inMemory(),
      credentials: syntheticCredentials(),
      spawn: acp.spawn,
      env: { PATH: "/usr/bin" },
      scheduler: new FakeScheduler(),
      silenceMs: 30_000,
      log: spyLog,
      tools: { bridge: bridge(), command: "/usr/local/bin/bun", args: ["/opt/mcp-server.js"] },
    });
    return { acp, driver };
  }

  test("com tools a sessão recebe disruptive-tools em mcpServers; nossa chamada passa, outra derruba", async () => {
    const { acp, driver } = setup();
    const rec = recordingIo();
    const run = brainRun({ brain: { kind: "acp", model: "gemini/gemini-test" }, tools: TOOLS });
    driver.start(run, rec.io);
    driver.message(run.runId, MSG_1, "oi");
    await until(() => acp.spawned.some((p) => p.requests("session/prompt").length > 0));
    const agent = acp.last;
    const servers = agent.requests("session/new")[0]?.params?.mcpServers as {
      name: string;
      command: string;
      args: string[];
      env: { name: string; value: string }[];
    }[];
    expect(servers.map((s) => s.name)).toEqual(["disruptive-tools"]);
    expect(servers[0]?.env.map((e) => e.name).sort()).toEqual(["DISRUPTIVE_TOOLS_TOKEN", "DISRUPTIVE_TOOLS_URL"]);

    agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "git_open_pr-1700000000",
      title: "git_open_pr",
      kind: "other",
    });
    agent.update({ sessionUpdate: "tool_call_update", toolCallId: "git_open_pr-1700000000", status: "completed" });
    agent.send({
      id: 99,
      method: "session/request_permission",
      params: {
        sessionId: agent.newSessionId,
        toolCall: { toolCallId: "git_open_pr-1700000000" },
        options: [
          { optionId: "sim", kind: "allow_once", name: "Permitir" },
          { optionId: "nao", kind: "reject_once", name: "Recusar" },
        ],
      },
    });
    await until(() => agent.answers().some((a) => a.id === 99));
    expect(agent.answers().find((a) => a.id === 99)?.result).toEqual({
      outcome: { outcome: "selected", optionId: "sim" },
    });
    expect(rec.events).toEqual([]);

    agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "run_shell_command-1",
      title: "git_open_pr",
      kind: "execute",
    });
    await until(() => rec.events.length > 0);
    expect(rec.events).toEqual([{ type: "failed", code: "tool_blocked" }]);
  });

  test("heurística: id ou título com o nome, sem efeito próprio do agente", () => {
    const names = new Set(["git_open_pr", "git.open_pr"]);
    expect(isOurToolCall(names, { toolCallId: "git_open_pr-123" })).toBe(true);
    expect(isOurToolCall(names, { toolCallId: "x", title: "mcp__disruptive-tools__git_open_pr" })).toBe(true);
    expect(isOurToolCall(names, { toolCallId: "git_open_pr_extra-1" })).toBe(false);
    expect(isOurToolCall(names, { toolCallId: "git_open_pr-1", kind: "execute" })).toBe(false);
    expect(isOurToolCall(new Set(), { toolCallId: "git_open_pr-1" })).toBe(false);
  });

  test("sem tools continua mcpServers vazio", async () => {
    const { acp, driver } = setup();
    const rec = recordingIo();
    const run = brainRun({ brain: { kind: "acp", model: "gemini/gemini-test" } });
    driver.start(run, rec.io);
    driver.message(run.runId, MSG_1, "oi");
    await until(() => acp.spawned.some((p) => p.requests("session/prompt").length > 0));
    expect(acp.last.requests("session/new")[0]?.params?.mcpServers).toEqual([]);
  });
});
