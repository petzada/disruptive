import { describe, expect, test } from "bun:test";

import { buildTimeline } from "../src/lib/thread/timeline.ts";
import {
  editDiff,
  editStats,
  groupSteps,
  mcpLabel,
  outputText,
  relativePath,
  summarizeRun,
  toolKind,
  toolTarget,
  truncateLines,
} from "../src/lib/thread/tools.ts";
import { message, text, tool } from "./fixtures/thread.ts";

const CWD = "C:\\wt\\loja\\corrigir";

describe("tool calls", () => {
  test("kind by tool name", () => {
    expect(
      [
        "Read",
        "Edit",
        "MultiEdit",
        "Write",
        "Bash",
        "Grep",
        "Glob",
        "WebFetch",
        "Task",
        "TodoWrite",
        "mcp__gh__issue",
        "Foo",
      ].map(toolKind),
    ).toEqual(["read", "edit", "edit", "write", "command", "search", "search", "web", "agent", "todo", "mcp", "other"]);
  });

  test("targets: paths relative to the worktree, the command, the pattern, the MCP tool", () => {
    expect(toolTarget(tool("1", "Read", { file_path: `${CWD}\\src\\tax.ts` }), CWD)).toBe("src/tax.ts");
    expect(toolTarget(tool("1", "Read", { file_path: "D:\\outro\\x.ts" }), CWD)).toBe("D:/outro/x.ts");
    expect(toolTarget(tool("1", "Bash", { command: "bun test src/checkout" }), CWD)).toBe("bun test src/checkout");
    expect(toolTarget(tool("1", "Grep", { pattern: "calcTax" }), CWD)).toBe("calcTax");
    expect(toolTarget(tool("1", "TodoWrite", { todos: [] }), CWD)).toBeUndefined();
    expect(toolTarget(tool("1", "mcp__github__create_issue", {}), CWD)).toBe("github · create_issue");
    expect(mcpLabel("mcp__x")).toBe("mcp__x");
    expect(relativePath("c:/WT/loja/corrigir/a.ts", CWD)).toBe("a.ts");
  });

  test("consecutive calls of the same kind are one step; commands are one step each", () => {
    const steps = groupSteps([
      tool("1", "Read", { file_path: "a" }, { durationMs: 100 }),
      tool("2", "Read", { file_path: "b" }, { durationMs: 200 }),
      tool("3", "Glob", { pattern: "*.ts" }),
      tool("4", "Read", { file_path: "c" }),
      tool("5", "Bash", { command: "ls" }, { status: "error" }),
      tool("6", "Bash", { command: "pwd" }, { status: "running" }),
    ]);
    expect(steps.map((step) => [step.kind, step.calls.length, step.status])).toEqual([
      ["read", 2, "done"],
      ["search", 1, "done"],
      ["read", 1, "done"],
      ["command", 1, "error"],
      ["command", 1, "running"],
    ]);
    expect(steps[0]?.durationMs).toBe(300);
    expect(steps[1]?.durationMs).toBeUndefined();
  });

  test("the summary of a run counts each kind in the order it first appears", () => {
    const calls = [
      tool("1", "Read", {}),
      tool("2", "Bash", {}),
      tool("3", "Read", {}),
      tool("4", "Read", {}),
      tool("5", "Bash", {}),
      tool("6", "Read", {}),
    ];
    expect(summarizeRun(calls)).toEqual([
      { kind: "read", count: 4 },
      { kind: "command", count: 2 },
    ]);
  });

  test("edits: +/- counts and the mini diff", () => {
    const edit = tool("1", "Edit", { file_path: "a", old_string: "a\nb", new_string: "c" });
    expect(editStats(edit)).toEqual({ additions: 1, deletions: 2 });
    expect(editDiff(edit)).toEqual([
      { kind: "del", text: "a" },
      { kind: "del", text: "b" },
      { kind: "add", text: "c" },
    ]);
    const multi = tool("2", "MultiEdit", {
      edits: [
        { old_string: "x", new_string: "y\nz" },
        { old_string: "", new_string: "w" },
      ],
    });
    expect(editStats(multi)).toEqual({ additions: 3, deletions: 1 });
    expect(editStats(tool("3", "Write", { content: "1\n2\n3" }))).toEqual({ additions: 3, deletions: 0 });
    expect(editStats(tool("4", "Bash", {}))).toBeUndefined();
  });

  test("output as text, cut at 12 lines", () => {
    expect(outputText("ok")).toBe("ok");
    expect(
      outputText([
        { type: "text", text: "um" },
        { type: "text", text: "dois" },
      ]),
    ).toBe("um\ndois");
    expect(outputText({ stdout: "saída", stderr: "erro" })).toBe("saída\nerro");
    expect(outputText({ a: 1 })).toBe('{\n  "a": 1\n}');
    expect(outputText(undefined)).toBe("");
    const long = Array.from({ length: 20 }, (_, index) => `linha ${index}`).join("\n");
    const cut = truncateLines(long);
    expect(cut.hidden).toBe(8);
    expect(cut.text.split("\n")).toHaveLength(12);
    expect(truncateLines("curta").hidden).toBe(0);
  });
});

describe("timeline", () => {
  test("consecutive tool calls form one run; text in between splits runs; empty texts are skipped", () => {
    const items = buildTimeline(
      [
        message("u1", "user", [text("faz"), { type: "fileRef", path: "src/a.ts" }]),
        message(
          "a1",
          "assistant",
          [
            { type: "thinking", text: "hmm" },
            tool("1", "Read", {}),
            tool("2", "Read", {}),
            tool("3", "Bash", {}),
            text(""),
            text("Achei."),
            tool("4", "Edit", {}),
            { type: "approval", approvalId: "ap1" },
          ],
          { turnId: "turn1" },
        ),
      ],
      undefined,
    );
    expect(items.map((item) => item.kind)).toEqual(["user", "agent"]);
    const user = items[0];
    expect(user?.kind === "user" ? [user.text, user.blocks.map((block) => block.kind)] : undefined).toEqual([
      "faz",
      ["fileRef"],
    ]);
    const agent = items[1];
    if (agent?.kind !== "agent") throw new Error("agent expected");
    expect(agent.blocks.map((block) => block.kind)).toEqual(["thinking", "tools", "text", "tools", "approval"]);
    const firstRun = agent.blocks[1];
    expect(firstRun?.kind === "tools" ? firstRun.calls.map((call) => call.callId) : undefined).toEqual(["1", "2", "3"]);
    expect(agent.live).toBe(false);
  });

  test("the last text of the running turn streams (even while still empty)", () => {
    const items = buildTimeline(
      [message("a1", "assistant", [tool("1", "Read", {}), text("")], { turnId: "turn1" })],
      "turn1",
    );
    const agent = items[0];
    if (agent?.kind !== "agent") throw new Error("agent expected");
    expect(agent.live).toBe(true);
    expect(agent.blocks.map((block) => [block.kind, "streaming" in block ? block.streaming : undefined])).toEqual([
      ["tools", undefined],
      ["text", true],
    ]);
  });

  test("system messages become lines; only the last error, with nothing after it, offers Tentar de novo", () => {
    const error = { type: "error", kind: "overloaded", message: "529", retryable: true } as const;
    const items = buildTimeline(
      [
        message("s1", "system", [error]),
        message("u1", "user", [text("de novo")]),
        message("s2", "system", [{ type: "marker", kind: "interrupted" }]),
        message("s3", "system", [error]),
      ],
      undefined,
    );
    expect(items.map((item) => [item.kind, item.kind === "error" ? item.latest : undefined])).toEqual([
      ["error", false],
      ["user", undefined],
      ["marker", undefined],
      ["error", true],
    ]);
  });
});
