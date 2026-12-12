import { describe, expect, test } from "bun:test";

import { contextLevel, contextPercent, durationParts, modelLabel } from "../src/lib/thread/format.ts";
import { highlight, languageOf } from "../src/lib/thread/highlight.ts";
import { inlineText, isSafeUrl, parseInline, parseMarkdown } from "../src/lib/thread/markdown.ts";

describe("markdown", () => {
  test("blocks: heading, paragraph, lists, quote, rule, table, code", () => {
    const blocks = parseMarkdown(
      [
        "# Título",
        "",
        "Texto com `code` e **negrito**.",
        "",
        "- um",
        "- dois",
        "",
        "1. primeiro",
        "2. segundo",
        "",
        "> citação",
        "",
        "---",
        "",
        "| a | b |",
        "|---|---|",
        "| 1 | 2 |",
        "",
        "```ts",
        "const x = 1;",
        "```",
      ].join("\n"),
    );
    expect(blocks.map((block) => block.type)).toEqual([
      "heading",
      "paragraph",
      "list",
      "list",
      "quote",
      "rule",
      "table",
      "code",
    ]);
    const code = blocks[7];
    expect(code?.type === "code" ? [code.lang, code.text, code.open] : undefined).toEqual([
      "ts",
      "const x = 1;",
      false,
    ]);
    const table = blocks[6];
    expect(table?.type === "table" ? [table.head.length, table.rows.length] : undefined).toEqual([2, 1]);
  });

  test("streaming: an open fence runs to the end, an unclosed ** stays as text", () => {
    const blocks = parseMarkdown("Olha:\n\n```py\nprint(1)\n");
    const code = blocks[1];
    expect(code?.type === "code" ? [code.text, code.open] : undefined).toEqual(["print(1)\n", true]);
    expect(inlineText(parseInline("meio **aberto"))).toBe("meio **aberto");
  });

  test("inline marks; snake_case is not italic; only http(s) and mailto links", () => {
    const nodes = parseInline(
      "*a* _b_ ~~c~~ snake_case_name [site](https://x.dev) [mal](javascript:alert(1)) https://y.dev.",
    );
    const types = nodes.map((node) => node.type);
    expect(types).toContain("em");
    expect(types).toContain("del");
    expect(types.filter((type) => type === "link")).toHaveLength(2);
    expect(inlineText(nodes)).toContain("snake_case_name");
    expect(inlineText(nodes)).toContain("mal");
    expect(isSafeUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeUrl("https://ok")).toBe(true);
  });
});

describe("highlight", () => {
  test("keywords, strings, numbers and comments of TS", () => {
    const tokens = highlight('const a = "x"; // nota\nreturn 42;', "tsx");
    const kinds = tokens.filter((token) => token.kind !== "plain").map((token) => [token.kind, token.text]);
    expect(kinds).toEqual([
      ["keyword", "const"],
      ["string", '"x"'],
      ["comment", "// nota"],
      ["keyword", "return"],
      ["number", "42"],
    ]);
    expect(tokens.map((token) => token.text).join("")).toBe('const a = "x"; // nota\nreturn 42;');
  });

  test("diff lines and unknown languages", () => {
    expect(highlight("@@ -1 +1 @@\n-a\n+b\n c", "diff").map((token) => token.kind)).toEqual([
      "meta",
      "del",
      "add",
      "plain",
    ]);
    expect(highlight("qualquer coisa", "brainfuck")).toEqual([{ kind: "plain", text: "qualquer coisa" }]);
    expect(languageOf("Python")).toBe("py");
  });
});

describe("footer numbers", () => {
  test("durations, context and model names", () => {
    expect(durationParts(400)).toMatchObject({ key: "ms", tenths: 0.4 });
    expect(durationParts(12_300)).toMatchObject({ key: "s", s: 12 });
    expect(durationParts(372_000)).toMatchObject({ key: "m", m: 6, s: 12 });
    expect(durationParts(3_840_000)).toMatchObject({ key: "h", h: 1, m: 4 });
    expect(contextPercent({ usedTokens: 41_200, windowTokens: 200_000 })).toBe(21);
    expect(contextPercent(undefined)).toBeUndefined();
    expect([contextLevel(69), contextLevel(70), contextLevel(85)]).toEqual(["ok", "warn", "danger"]);
    expect(modelLabel("claude-opus-4-1-20250805")).toBe("Opus 4.1");
    expect(modelLabel("claude-sonnet-4-5")).toBe("Sonnet 4.5");
    expect(modelLabel("claude-3-5-haiku-20241022")).toBe("Haiku 3.5");
    expect(modelLabel("default")).toBeUndefined();
    expect(modelLabel("gpt-x")).toBe("gpt-x");
  });
});
