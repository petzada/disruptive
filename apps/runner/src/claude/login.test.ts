import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { claudePaths, credentialsFile } from "./launch.ts";
import { ClaudeLoginFlow, findAuthUrl, LOGIN_ARGS } from "./login.ts";
import type { CliSpawnOptions } from "./process.ts";

const URL_OK = "https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz";
const CODE = "codigo-de-teste#estado-123";

interface FakeCli {
  opts: CliSpawnOptions;
  written: string[];
  killed: boolean;
}

function fakeSpawn(script: (cli: FakeCli) => void) {
  const spawned: FakeCli[] = [];
  const spawn = (opts: CliSpawnOptions) => {
    const cli: FakeCli = { opts, written: [], killed: false };
    spawned.push(cli);
    queueMicrotask(() => script(cli));
    return {
      write(data: string) {
        if (cli.killed) return false;
        cli.written.push(data);
        return true;
      },
      kill() {
        if (cli.killed) return;
        cli.killed = true;
        queueMicrotask(() => opts.onExit(null));
      },
    };
  };
  return { spawn, spawned };
}

const homes: string[] = [];
function paths() {
  const home = mkdtempSync(join(tmpdir(), "login-"));
  homes.push(home);
  return claudePaths(home);
}
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe("findAuthUrl", () => {
  test("acha só https de host da Anthropic, sem ANSI nem pontuação final", () => {
    expect(findAuthUrl(`If the browser didn't open, visit: ${URL_OK}`)).toBe(URL_OK);
    expect(findAuthUrl(`\u001b[1m${URL_OK}\u001b[0m.`)).toBe(URL_OK);
    expect(findAuthUrl("https://platform.claude.com/oauth/code?x=1")).toBe(
      "https://platform.claude.com/oauth/code?x=1",
    );
    expect(findAuthUrl("http://claude.ai/oauth/authorize")).toBeUndefined();
    expect(findAuthUrl("https://claude.ai.evil.com/oauth")).toBeUndefined();
    expect(findAuthUrl("https://evilclaude.ai/oauth")).toBeUndefined();
    expect(findAuthUrl("https://user:pw@claude.ai/oauth")).toBeUndefined();
    expect(findAuthUrl("https://claude.ai:8443/oauth")).toBeUndefined();
    expect(findAuthUrl("Opening browser to sign in…")).toBeUndefined();
  });
});

describe("ClaudeLoginFlow", () => {
  test("inicia auth login no volume do bot, devolve a URL e entrega o código ao stdin", async () => {
    const { spawn, spawned } = fakeSpawn((cli) => {
      cli.opts.onLine("Opening browser to sign in…");
      cli.opts.onLine("If the browser didn't open, visit:");
      cli.opts.onLine(URL_OK);
    });
    const logs: unknown[] = [];
    const p = paths();
    const flow = new ClaudeLoginFlow({
      paths: p,
      spawn,
      env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-sentinela", ANTHROPIC_BASE_URL: "https://x" },
      check: async () => "ok",
      log: (...args) => logs.push(args),
    });
    expect(await flow.start()).toEqual({ state: "awaiting_code", url: URL_OK });
    const cli = spawned[0] as FakeCli;
    expect([cli.opts.command, ...cli.opts.args]).toEqual(["claude", ...LOGIN_ARGS]);
    expect(cli.opts.env.CLAUDE_CONFIG_DIR).toBe(p.configDir);
    expect(cli.opts.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(cli.opts.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(flow.waiting).toBe(true);

    const done = flow.submit(` ${CODE}`.trim());
    await Promise.resolve();
    expect(cli.written).toEqual([`${CODE}\n`]);
    cli.opts.onExit(0);
    expect(await done).toEqual({ state: "ok" });
    expect(flow.waiting).toBe(false);
    // Nem URL nem código vão para o log.
    expect(JSON.stringify(logs)).not.toContain(CODE);
    expect(JSON.stringify(logs)).not.toContain("oauth");
  });

  test("código recusado pela CLI ou login sem status ok: failed", async () => {
    for (const [exit, status] of [
      [1, "ok"],
      [0, "absent"],
    ] as const) {
      const { spawn, spawned } = fakeSpawn((cli) => cli.opts.onLine(URL_OK));
      const flow = new ClaudeLoginFlow({ paths: paths(), spawn, check: async () => status });
      await flow.start();
      const done = flow.submit(CODE);
      await Promise.resolve();
      (spawned[0] as FakeCli).opts.onExit(exit);
      expect(await done).toEqual({ state: "failed" });
    }
  });

  test("sem login esperando, código inválido ou repetido: failed sem escrever nada", async () => {
    const { spawn, spawned } = fakeSpawn((cli) => cli.opts.onLine(URL_OK));
    const flow = new ClaudeLoginFlow({ paths: paths(), spawn, check: async () => "ok" });
    expect(await flow.submit(CODE)).toEqual({ state: "failed" });
    await flow.start();
    expect(await flow.submit("curto")).toEqual({ state: "failed" });
    expect(await flow.submit(`${CODE}\nextra`)).toEqual({ state: "failed" });
    const first = flow.submit(CODE);
    expect(await flow.submit(CODE)).toEqual({ state: "failed" });
    (spawned[0] as FakeCli).opts.onExit(0);
    expect(await first).toEqual({ state: "ok" });
    expect((spawned[0] as FakeCli).written).toEqual([`${CODE}\n`]);
  });

  test("CLI que sai antes da URL: failed; que não mostra URL a tempo: unavailable e encerrada", async () => {
    const exits = fakeSpawn((cli) => cli.opts.onExit(1));
    expect(await new ClaudeLoginFlow({ paths: paths(), spawn: exits.spawn }).start()).toEqual({ state: "failed" });

    const evil = fakeSpawn((cli) => cli.opts.onLine("visit: https://evil.example/oauth"));
    const flow = new ClaudeLoginFlow({ paths: paths(), spawn: evil.spawn, urlTimeoutMs: 20 });
    expect(await flow.start()).toEqual({ state: "unavailable" });
    expect((evil.spawned[0] as FakeCli).killed).toBe(true);
  });

  test("CLI ausente: unavailable", async () => {
    const flow = new ClaudeLoginFlow({
      paths: paths(),
      spawn: () => {
        throw new Error("ENOENT");
      },
    });
    expect(await flow.start()).toEqual({ state: "unavailable" });
  });

  test("um start novo encerra o anterior; sem código no prazo o processo é encerrado", async () => {
    const { spawn, spawned } = fakeSpawn((cli) => cli.opts.onLine(URL_OK));
    const flow = new ClaudeLoginFlow({ paths: paths(), spawn, idleMs: 20 });
    await flow.start();
    await flow.start();
    expect((spawned[0] as FakeCli).killed).toBe(true);
    expect((spawned[1] as FakeCli).killed).toBe(false);
    await Bun.sleep(40);
    expect((spawned[1] as FakeCli).killed).toBe(true);
    expect(flow.waiting).toBe(false);
    expect(await flow.submit(CODE)).toEqual({ state: "failed" });
  });

  test("CLI que não termina depois do código: failed e encerrada", async () => {
    const { spawn, spawned } = fakeSpawn((cli) => cli.opts.onLine(URL_OK));
    const flow = new ClaudeLoginFlow({ paths: paths(), spawn, codeTimeoutMs: 20, check: async () => "ok" });
    await flow.start();
    expect(await flow.submit(CODE)).toEqual({ state: "failed" });
    expect((spawned[0] as FakeCli).killed).toBe(true);
  });
});

test("sem check injetado: só entra com o .credentials.json gravado pela CLI no volume do bot", async () => {
  for (const writes of [true, false]) {
    const p = paths();
    const { spawn, spawned } = fakeSpawn((cli) => cli.opts.onLine(URL_OK));
    const flow = new ClaudeLoginFlow({ paths: p, spawn });
    await flow.start();
    const done = flow.submit(CODE);
    await Promise.resolve();
    if (writes) writeFileSync(credentialsFile(p), "{}");
    (spawned[0] as FakeCli).opts.onExit(0);
    expect(await done).toEqual({ state: writes ? "ok" : "failed" });
  }
});
