import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";

import { claudeChildEnv, executableBehindShim, resolveClaudeExecutable } from "./claudeExecutable.ts";
import { buildTitlePrompt } from "./TitleGenerator.ts";

describe("resolveClaudeExecutable", () => {
  const none = () => null;

  test("a configured path that exists wins", () => {
    const exists = (path: string) => path === "D:\\tools\\claude.exe";
    expect(
      resolveClaudeExecutable({ configuredPath: "D:\\tools\\claude.exe", platform: "win32", which: none, exists }),
    ).toBe("D:\\tools\\claude.exe");
  });

  test("claude.exe on PATH", () => {
    const which = (command: string) => (command === "claude.exe" ? "C:\\bin\\claude.exe" : null);
    expect(resolveClaudeExecutable({ platform: "win32", which, exists: () => false })).toBe("C:\\bin\\claude.exe");
  });

  test("a .cmd shim on PATH is followed to the npm package executable", () => {
    const shim = "C:\\Users\\u\\AppData\\Roaming\\npm\\claude.cmd";
    const target = win32.join(win32.dirname(shim), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    const which = (command: string) => (command === "claude" ? shim : null);
    expect(resolveClaudeExecutable({ platform: "win32", which, exists: (path) => path === target })).toBe(target);
  });

  test("falls back to ~/.local/bin, else undefined", () => {
    const home = "/home/u";
    const local = join(home, ".local", "bin", "claude");
    expect(resolveClaudeExecutable({ platform: "linux", home, which: none, exists: (path) => path === local })).toBe(
      local,
    );
    expect(resolveClaudeExecutable({ platform: "linux", home, which: none, exists: () => false })).toBeUndefined();
  });

  test("pnpm launcher target", () => {
    const dir = mkdtempSync(join(tmpdir(), "disruptive-claude-shim-"));
    try {
      const shim = join(dir, "claude.cmd");
      writeFileSync(
        shim,
        '@SETLOCAL\r\n@"%~dp0\\..\\global\\v11\\abc\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"  %*\r\n',
      );
      const expected = win32.join(
        win32.dirname(shim),
        "..\\global\\v11\\abc\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
      );
      expect(executableBehindShim(shim, (path) => path === expected)).toBe(expected);
      expect(executableBehindShim(shim, () => false)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("claudeChildEnv", () => {
  test("drops inherited ANTHROPIC_*/CLAUDE* except CLAUDE_CONFIG_DIR, and turns the claude.ai connectors off", () => {
    const env = claudeChildEnv({
      PATH: "/bin",
      ANTHROPIC_BASE_URL: "http://host",
      ANTHROPIC_API_KEY: "secret",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_CONFIG_DIR: "/home/u/.claude",
      ENABLE_CLAUDEAI_MCP_SERVERS: "true",
      EMPTY: undefined,
    });
    expect(env).toEqual({
      PATH: "/bin",
      CLAUDE_CONFIG_DIR: "/home/u/.claude",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    });
  });
});

describe("buildTitlePrompt", () => {
  test("asks for at most 6 words in the message's language, with the message as data", () => {
    const prompt = buildTitlePrompt("conserta o login");
    expect(prompt).toContain("At most 6 words.");
    expect(prompt).toContain("same language as the user's message");
    expect(prompt).toContain("<message>\nconserta o login\n</message>");
    expect(buildTitlePrompt("x".repeat(10_000)).length).toBeLessThan(9000);
  });
});
