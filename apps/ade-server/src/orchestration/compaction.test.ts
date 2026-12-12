import { describe, expect, test } from "bun:test";

import type { Message, Part } from "@disruptive/contracts";

import { buildTranscript, hiddenTurnPrompt, lastSummary, shouldAutoCompact } from "./compaction.ts";

const message = (role: Message["role"], parts: ReadonlyArray<Part>): Message => ({
  id: crypto.randomUUID(),
  threadId: "t",
  role,
  parts,
  createdAt: "2026-12-12T00:00:00.000Z",
});

describe("shouldAutoCompact", () => {
  const on = { autoCompact: true, autoCompactPercent: 85 };
  test("from the percentage up, with the switch on", () => {
    expect(shouldAutoCompact({ usedTokens: 170_000, windowTokens: 200_000 }, on)).toBe(true);
    expect(shouldAutoCompact({ usedTokens: 169_999, windowTokens: 200_000 }, on)).toBe(false);
    expect(shouldAutoCompact({ usedTokens: 199_000, windowTokens: 200_000 }, { ...on, autoCompact: false })).toBe(
      false,
    );
    expect(shouldAutoCompact({ usedTokens: 120_000, windowTokens: 200_000 }, { ...on, autoCompactPercent: 60 })).toBe(
      true,
    );
  });
  test("never without both numbers", () => {
    expect(shouldAutoCompact({ usedTokens: 199_000 }, on)).toBe(false);
    expect(shouldAutoCompact({ windowTokens: 200_000 }, on)).toBe(false);
    expect(shouldAutoCompact({ usedTokens: 10, windowTokens: 0 }, on)).toBe(false);
  });
});

describe("buildTranscript", () => {
  test("user and assistant turns, tools clipped, thinking and approvals left out", () => {
    const transcript = buildTranscript([
      message("user", [
        { type: "text", text: "conserte o teste" },
        { type: "fileRef", path: "src/a.ts" },
      ]),
      message("assistant", [
        { type: "thinking", text: "segredo do raciocínio" },
        {
          type: "toolCall",
          callId: "1",
          name: "Bash",
          input: { command: "bun test" },
          status: "done",
          output: "x".repeat(5000),
        },
        { type: "approval", approvalId: "a" },
        { type: "text", text: "pronto" },
      ]),
    ]);
    expect(transcript).toContain("User:\nconserte o teste\n@src/a.ts");
    expect(transcript).toContain('[tool Bash (done)] input: {"command":"bun test"}');
    expect(transcript).toContain("pronto");
    expect(transcript).not.toContain("segredo");
    expect(transcript.length).toBeLessThan(2500);
  });

  test("starts after the last compaction, and keeps the newest part over the limit", () => {
    const messages = [
      message("user", [{ type: "text", text: "antiga" }]),
      message("system", [{ type: "marker", kind: "compacted", summary: "resumo 1" }]),
      message("user", [{ type: "text", text: "nova" }]),
    ];
    expect(buildTranscript(messages)).toBe("User:\nnova");
    expect(lastSummary(messages)).toBe("resumo 1");
    const long = buildTranscript([message("user", [{ type: "text", text: `${"a".repeat(100)}FIM` }])], 20);
    expect(long.startsWith("[older part of the conversation left out]")).toBe(true);
    expect(long.endsWith("FIM")).toBe(true);
  });
});

test("hiddenTurnPrompt folds in the earlier summary", () => {
  expect(hiddenTurnPrompt(undefined)).toContain("## Next steps");
  expect(hiddenTurnPrompt("resumo 1")).toContain("<earlier-summary>\nresumo 1\n</earlier-summary>");
});
