import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";

import { AsyncQueue } from "../AsyncQueue.ts";
import { addUsage, resultPromptUuids, sdkUserMessage, sessionEnv } from "./ClaudeAdapter.ts";
import { cachedStatus, claudeStatus, compareVersions, parseLoggedIn, parseVersion } from "./claudeStatus.ts";
import {
  addLocalAllowRules,
  approvalKind,
  approvalSummary,
  askUserQuestions,
  claudePermissionOptions,
  rememberRules,
  sessionRuleUpdate,
} from "./permissions.ts";
import { ClaudeTranslator, MAX_TOOL_OUTPUT_CHARS, toolResultOutput } from "./translate.ts";

let base: string;
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "disruptive-claude-adapter-test-"));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const sdk = (message: unknown) => message as SDKMessage;

describe("ClaudeTranslator", () => {
  test("streamed text is not repeated by the complete assistant message", () => {
    const t = new ClaudeTranslator({ resumed: false });
    const events = [
      sdk({ type: "system", subtype: "init", session_id: "s1", model: "m" }),
      sdk({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "a" } } }),
      sdk({
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      }),
      sdk({
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } },
      }),
      sdk({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } }),
      sdk({
        type: "assistant",
        parent_tool_use_id: null,
        message: { id: "a", content: [{ type: "thinking", thinking: "hmm" }] },
      }),
    ].flatMap((m) => t.translate(m));
    expect(events).toEqual([
      { type: "session.started", sessionId: "s1", model: "m" },
      { type: "content.started", itemId: "a:0", kind: "thinking" },
      { type: "content.delta", itemId: "a:0", text: "hmm" },
      { type: "content.completed", itemId: "a:0", text: "hmm" },
    ]);
  });

  test("without partial events, the assistant message gives the text", () => {
    const t = new ClaudeTranslator({ resumed: false });
    const events = t.translate(
      sdk({
        type: "assistant",
        parent_tool_use_id: null,
        message: { id: "b", content: [{ type: "text", text: "Oi" }] },
      }),
    );
    expect(events.map((e) => e.type)).toEqual(["content.started", "content.delta", "content.completed"]);
  });

  test("subagent messages are left out; tool results are cut", () => {
    const t = new ClaudeTranslator({ resumed: false });
    expect(
      t.translate(
        sdk({
          type: "assistant",
          parent_tool_use_id: "task-1",
          message: { id: "c", content: [{ type: "text", text: "x" }] },
        }),
      ),
    ).toEqual([]);
    expect(toolResultOutput([{ type: "text", text: "a" }, { type: "image" }])).toBe("a\n[image]");
    expect(toolResultOutput("x".repeat(MAX_TOOL_OUTPUT_CHARS + 10)).length).toBe(MAX_TOOL_OUTPUT_CHARS + 6);
  });

  test("cost per turn is the difference of the session total; unknown on the first turn of a resumed session", () => {
    const result = (total: number) =>
      sdk({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "",
        total_cost_usd: total,
        usage: {},
        modelUsage: {},
        errors: [],
      });
    const fresh = new ClaudeTranslator({ resumed: false });
    expect(fresh.translate(result(0.2)).at(-1)).toMatchObject({ usage: { costUsd: 0.2 } });
    const resumed = new ClaudeTranslator({ resumed: true });
    const first = resumed.translate(result(1)).at(-1);
    expect(first?.type === "turn.completed" && first.usage?.costUsd).toBeUndefined();
    expect(resumed.translate(result(1.3)).at(-1)).toMatchObject({ usage: { costUsd: expect.closeTo(0.3) } });
  });

  test("an error result after interrupt() is an interruption, not an error", () => {
    const t = new ClaudeTranslator({ resumed: false });
    t.interruptRequested = true;
    const [completed] = t.translate(
      sdk({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        total_cost_usd: 0,
        usage: {},
        modelUsage: {},
        errors: ["interrupted"],
      }),
    );
    expect(completed).toMatchObject({ type: "turn.completed", outcome: "interrupted" });
    expect(t.interruptRequested).toBe(false);
  });

  test("authentication errors are not retryable", () => {
    const t = new ClaudeTranslator({ resumed: false });
    t.translate(
      sdk({
        type: "assistant",
        parent_tool_use_id: null,
        error: "authentication_failed",
        message: { id: "e", content: [{ type: "text", text: "Please run /login" }] },
      }),
    );
    const events = t.translate(
      sdk({
        type: "result",
        subtype: "success",
        is_error: true,
        result: "",
        total_cost_usd: 0,
        usage: {},
        modelUsage: {},
        errors: [],
      }),
    );
    expect(events.at(-1)).toMatchObject({
      outcome: "error",
      error: { kind: "auth", message: "Please run /login", retryable: false },
    });
  });
});

describe("permissions", () => {
  test("modes", () => {
    expect(claudePermissionOptions("auto")).toEqual({ permissionMode: "auto" });
    expect(claudePermissionOptions("bypass")).toEqual({
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
    });
  });

  test("kinds and summaries", () => {
    expect(approvalKind("Bash")).toBe("command");
    expect(approvalKind("Write")).toBe("file-write");
    expect(approvalKind("AskUserQuestion")).toBe("question");
    expect(approvalKind("mcp__github__create_issue")).toBe("tool");
    expect(approvalSummary("Edit", { file_path: "src/a.ts" })).toBe("Edit: src/a.ts");
    expect(approvalSummary("mcp__x__y", {}, "Claude wants to use y")).toBe("Claude wants to use y");
    expect(
      askUserQuestions({ questions: [{ question: "Q?", header: "H", options: [{ label: "A" }], bogus: 1 }, 3] }),
    ).toEqual([{ question: "Q?", header: "H", options: [{ label: "A", description: "" }], multiSelect: false }]);
  });

  test("remember rules come from the SDK suggestions, else the tool", () => {
    expect(rememberRules("Bash", undefined)).toEqual(["Bash"]);
    expect(
      rememberRules("Bash", [
        {
          type: "addRules",
          behavior: "allow",
          destination: "localSettings",
          rules: [{ toolName: "Bash", ruleContent: "git status" }],
        },
        { type: "addDirectories", directories: ["/x"], destination: "session" },
      ]),
    ).toEqual(["Bash(git status)"]);
    expect(sessionRuleUpdate(["Bash(git status)", "Read"])).toEqual({
      type: "addRules",
      behavior: "allow",
      destination: "session",
      rules: [{ toolName: "Bash", ruleContent: "git status" }, { toolName: "Read" }],
    });
  });

  test("settings.local.json: created, merged without duplicates, invalid JSON left alone", async () => {
    const dir = join(base, "settings");
    mkdirSync(dir, { recursive: true });
    await addLocalAllowRules(dir, ["Read"]);
    await addLocalAllowRules(dir, ["Read", "Bash(ls)"]);
    const file = join(dir, ".claude", "settings.local.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ permissions: { allow: ["Read", "Bash(ls)"] } });
    writeFileSync(file, "{ not json");
    await expect(addLocalAllowRules(dir, ["Write"])).rejects.toThrow();
    expect(readFileSync(file, "utf8")).toBe("{ not json");
  });
});

describe("status", () => {
  test("versions and auth output", () => {
    expect(parseVersion("2.1.345 (Claude Code)\n")).toBe("2.1.345");
    expect(compareVersions("2.1.326", "2.1.345")).toBe(-1);
    expect(compareVersions("2.2.0", "2.1.999")).toBe(1);
    expect(compareVersions("2.1.326", "2.1.326")).toBe(0);
    expect(parseLoggedIn({ code: 0, stdout: '{"loggedIn": false}' })).toBe(false);
    expect(parseLoggedIn({ code: 1, stdout: "" })).toBe(false);
    expect(parseLoggedIn({ code: 0, stdout: "ok" })).toBe(true);
  });

  test("not found, too old, signed out", async () => {
    expect(await claudeStatus({ resolveExecutable: () => undefined })).toEqual({
      installed: false,
      loggedIn: false,
      outdated: false,
      minVersion: "2.1.326",
    });
    const old = await claudeStatus({
      resolveExecutable: () => "claude",
      run: async () => ({ code: 0, stdout: "2.1.100 (Claude Code)" }),
    });
    expect(old).toMatchObject({ installed: false, outdated: true, version: "2.1.100" });
    const args: Array<ReadonlyArray<string>> = [];
    const signedOut = await claudeStatus({
      resolveExecutable: () => "claude",
      env: { PATH: "/bin", ANTHROPIC_API_KEY: "k" },
      run: async (_command, commandArgs, env) => {
        args.push(commandArgs);
        expect(env.ANTHROPIC_API_KEY).toBeUndefined();
        return commandArgs[0] === "--version"
          ? { code: 0, stdout: "2.1.345" }
          : { code: 1, stdout: '{"loggedIn":false}' };
      },
    });
    expect(signedOut).toMatchObject({ installed: true, loggedIn: false });
    expect(args).toEqual([["--version"], ["auth", "status", "--json"]]);
  });

  test("a positive answer is cached; a negative one is not", async () => {
    let calls = 0;
    let loggedIn = false;
    const status = cachedStatus(async () => {
      calls += 1;
      return {
        claude: { installed: true, loggedIn, outdated: false, minVersion: "2.1.326" },
        git: { installed: true },
      };
    });
    await status();
    await status();
    expect(calls).toBe(2);
    loggedIn = true;
    await status();
    await status();
    expect(calls).toBe(3);
    await status(true);
    expect(calls).toBe(4);
  });
});

describe("session helpers", () => {
  test("env: connectors off by default, on when asked", () => {
    expect(sessionEnv({ PATH: "/bin", CLAUDE_CODE_X: "1" }, false)).toEqual({
      PATH: "/bin",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    });
    expect(sessionEnv({ PATH: "/bin" }, true)).toEqual({ PATH: "/bin" });
  });

  test("user message: images first (supported types only), then the text", () => {
    expect(
      sdkUserMessage({
        text: "veja",
        images: [
          { mime: "image/png", dataBase64: "AAA" },
          { mime: "image/bmp", dataBase64: "BBB" },
        ],
      }).message.content,
    ).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } },
      { type: "text", text: "veja" },
    ]);
  });

  test("AsyncQueue delivers in order, then ends after close", async () => {
    const queue = new AsyncQueue<number>();
    queue.push(1);
    const seen: Array<number> = [];
    const done = (async () => {
      for await (const item of queue) seen.push(item);
    })();
    queue.push(2);
    queue.close();
    queue.push(3);
    await done;
    expect(seen).toEqual([1, 2]);
  });
});

describe("steer helpers", () => {
  const resultWith = (fields: Record<string, unknown>) =>
    ({ type: "result", ...fields }) as unknown as SDKResultMessage;

  test("the prompts a result answered: the list, else the single uuid, else none", () => {
    expect(resultPromptUuids(resultWith({ user_message_uuids: ["a", "b"], user_message_uuid: "b" }))).toEqual([
      "a",
      "b",
    ]);
    expect(resultPromptUuids(resultWith({ user_message_uuid: "a" }))).toEqual(["a"]);
    expect(resultPromptUuids(resultWith({}))).toEqual([]);
  });

  test("the usage of two segments adds up; the cost only when both are known", () => {
    const base = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, durationMs: 5 };
    expect(addUsage({ ...base, costUsd: 0.1, model: "m1" }, { ...base, costUsd: 0.2 })).toEqual({
      inputTokens: 2,
      outputTokens: 4,
      cacheReadTokens: 6,
      cacheWriteTokens: 8,
      durationMs: 10,
      costUsd: expect.closeTo(0.3) as unknown as number,
      model: "m1",
    });
    expect(addUsage(base, { ...base, costUsd: 0.2 }).costUsd).toBeUndefined();
  });
});
