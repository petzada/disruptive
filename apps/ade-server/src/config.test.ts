import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { tokenMatches } from "./auth.ts";
import { ConfigError, defaultDataDir, loadConfig, scrubTokenEnv, TOKEN_ENV, takeConfig } from "./config.ts";
import { gitEnv } from "./project/git.ts";
import { terminalEnv } from "./terminal/shell.ts";
import { claudeChildEnv } from "./textGeneration/claudeExecutable.ts";

const TOKEN = "0123456789abcdef".repeat(4);

describe("loadConfig", () => {
  test("reads flags, binds to loopback and derives the log dir", () => {
    const config = loadConfig(["--port", "4321", "--token", TOKEN, "--data-dir", "/tmp/d"], {});
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(4321);
    expect(config.token).toBe(TOKEN);
    expect(config.tokenGenerated).toBe(false);
    expect(config.logDir).toBe(join("/tmp/d", "logs"));
  });

  test("falls back to the environment variables", () => {
    const config = loadConfig([], { ADE_PORT: "5000", ADE_TOKEN: TOKEN, ADE_DATA_DIR: "/tmp/e" });
    expect(config.port).toBe(5000);
    expect(config.token).toBe(TOKEN);
    expect(config.dataDir).toBe("/tmp/e");
  });

  test("generates a token in dev and requires one in production", () => {
    const dev = loadConfig([], {});
    expect(dev.tokenGenerated).toBe(true);
    expect(dev.token).toMatch(/^[0-9a-f]{64}$/);
    expect(dev.port).toBe(0);
    expect(() => loadConfig([], { NODE_ENV: "production" })).toThrow(ConfigError);
  });

  test("reads the token from DISRUPTIVE_ADE_TOKEN first, with --token and ADE_TOKEN as fallbacks", () => {
    const other = "ab".repeat(32);
    expect(loadConfig([], { [TOKEN_ENV]: TOKEN, NODE_ENV: "production" }).token).toBe(TOKEN);
    expect(loadConfig(["--token", other], { [TOKEN_ENV]: TOKEN }).token).toBe(TOKEN);
    expect(loadConfig(["--token", other], { [TOKEN_ENV]: "" }).token).toBe(other);
    expect(loadConfig([], { ADE_TOKEN: other }).token).toBe(other);
    expect(() => loadConfig([], { [TOKEN_ENV]: "short" })).toThrow(ConfigError);
  });

  test("rejects bad ports and tokens", () => {
    expect(() => loadConfig(["--port", "70000", "--token", TOKEN], {})).toThrow(ConfigError);
    expect(() => loadConfig(["--port", "abc", "--token", TOKEN], {})).toThrow(ConfigError);
    expect(() => loadConfig(["--token", "short"], {})).toThrow(ConfigError);
  });

  test("default data dir per platform", () => {
    expect(defaultDataDir({ LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local" }, "win32", "C:\\Users\\x")).toBe(
      join("C:\\Users\\x\\AppData\\Local", "disruptive"),
    );
    expect(defaultDataDir({ XDG_DATA_HOME: "/xdg" }, "linux", "/home/x")).toBe(join("/xdg", "disruptive"));
    expect(defaultDataDir({}, "linux", "/home/x")).toBe(join("/home/x", ".local", "share", "disruptive"));
  });
});

describe("tokenMatches", () => {
  test("accepts only the exact token", () => {
    expect(tokenMatches(TOKEN, TOKEN)).toBe(true);
    expect(tokenMatches(TOKEN.toUpperCase(), TOKEN)).toBe(false);
    expect(tokenMatches(TOKEN.slice(1), TOKEN)).toBe(false);
    expect(tokenMatches("", TOKEN)).toBe(false);
    expect(tokenMatches(null, TOKEN)).toBe(false);
    expect(tokenMatches(undefined, TOKEN)).toBe(false);
  });
});

describe("token in the environment", () => {
  const OTHER = "cd".repeat(32);
  const saved = { [TOKEN_ENV]: process.env[TOKEN_ENV], ADE_TOKEN: process.env.ADE_TOKEN };

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test("scrubTokenEnv deletes both variables", () => {
    const env: Record<string, string | undefined> = { [TOKEN_ENV]: TOKEN, ADE_TOKEN: OTHER, PATH: "/bin" };
    scrubTokenEnv(env);
    expect(env).toEqual({ PATH: "/bin" });
  });

  test("takeConfig scrubs even when the configuration is invalid", () => {
    const env: Record<string, string | undefined> = { [TOKEN_ENV]: "short" };
    expect(() => takeConfig([], env)).toThrow(ConfigError);
    expect(env[TOKEN_ENV]).toBeUndefined();
  });

  test("children spawned after takeConfig don't inherit the token", async () => {
    process.env[TOKEN_ENV] = TOKEN;
    process.env.ADE_TOKEN = OTHER;
    const config = takeConfig([]);
    expect(config.token).toBe(TOKEN);
    expect(process.env[TOKEN_ENV]).toBeUndefined();
    expect(process.env.ADE_TOKEN).toBeUndefined();

    // The env builders of terminals, agents and git start from process.env.
    for (const env of [terminalEnv(process.env), claudeChildEnv(process.env), gitEnv(process.env)]) {
      expect(Object.values(env)).not.toContain(TOKEN);
      expect(Object.values(env)).not.toContain(OTHER);
    }

    // A child spawned with the default environment doesn't see it either.
    const script = `process.stdout.write(JSON.stringify([process.env.${TOKEN_ENV} ?? null, process.env.ADE_TOKEN ?? null]))`;
    const proc = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe" });
    expect(await new Response(proc.stdout).text()).toBe("[null,null]");
    expect(await proc.exited).toBe(0);
    const node = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
    expect(node.stdout).toBe("[null,null]");
  });

  // Like the sidecar: the token is in the environment the process starts with, not set at runtime.
  test("a process started with DISRUPTIVE_ADE_TOKEN doesn't pass it on", () => {
    const config = JSON.stringify(join(import.meta.dir, "config.ts"));
    const terminal = JSON.stringify(join(import.meta.dir, "terminal", "shell.ts"));
    const fixture = `
      const { takeConfig } = await import(${config});
      const { terminalEnv } = await import(${terminal});
      const { spawnSync } = await import("node:child_process");
      const probe = "process.stdout.write(String(process.env.${TOKEN_ENV} ?? process.env.DISRUPTIVE_VAULT_BRIDGE_TOKEN ?? process.env.DISRUPTIVE_VAULT_BRIDGE_URL))";
      const config_ = takeConfig([]);
      const viaNode = spawnSync(process.execPath, ["-e", probe], { encoding: "utf8" }).stdout;
      const viaBun = Bun.spawnSync([process.execPath, "-e", probe], { env: process.env }).stdout.toString();
      const viaTerminal = Bun.spawnSync([process.execPath, "-e", probe], { env: terminalEnv(process.env) }).stdout.toString();
      process.stdout.write(JSON.stringify({ read: config_.token, viaNode, viaBun, viaTerminal }));
    `;
    const result = spawnSync(process.execPath, ["-e", fixture], {
      encoding: "utf8",
      env: {
        ...process.env,
        [TOKEN_ENV]: TOKEN,
        DISRUPTIVE_VAULT_BRIDGE_TOKEN: TOKEN,
        DISRUPTIVE_VAULT_BRIDGE_URL: "http://127.0.0.1:12345",
        NODE_ENV: "production",
      },
    });
    expect(JSON.parse(result.stdout)).toEqual({
      read: TOKEN,
      viaNode: "undefined",
      viaBun: "undefined",
      viaTerminal: "undefined",
    });
  });

  // `Bun.spawn` without `env` uses the environment the process started with, ignoring the scrub.
  test("every Bun.spawn in the server passes env explicitly", () => {
    const missing: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
          const source = readFileSync(path, "utf8");
          for (const match of source.matchAll(/Bun\.spawn(?:Sync)?\(/g)) {
            const line = source.slice(source.lastIndexOf("\n", match.index) + 1, match.index);
            if (/^\s*(\*|\/\/)/.test(line)) continue; // a comment
            let depth = 0;
            let end = match.index;
            for (; end < source.length; end++) {
              if (source[end] === "(") depth++;
              else if (source[end] === ")" && --depth === 0) break;
            }
            if (!/\benv\s*:/.test(source.slice(match.index, end))) missing.push(`${path}:${match.index}`);
          }
        }
      }
    };
    walk(import.meta.dir);
    expect(missing).toEqual([]);
  });
});
