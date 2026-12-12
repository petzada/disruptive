import { describe, expect, test } from "bun:test";
import type { DiffFile } from "@disruptive/contracts";
import { setupDom } from "../../../packages/ui/test/setup.ts";
import { commentLabels, type DiffComment, formatCommentsMessage, selectionOf } from "../src/lib/diff/comments.ts";
import { parsePatch, splitRows, unifiedRows } from "../src/lib/diff/patch.ts";
import { stepFile, treeOrder, treeRows } from "../src/lib/diff/tree.ts";

// Every test file shares one process: loading the i18n package (and its Solid context) before
// setupDom() would cache Solid's server build and break the DOM tests that run later.
setupDom();
const { createI18n } = await import("@disruptive/i18n");

const PATCH = [
  "diff --git a/src/tax.ts b/src/tax.ts",
  "index 1111111..2222222 100644",
  "--- a/src/tax.ts",
  "+++ b/src/tax.ts",
  "@@ -12,4 +12,5 @@ export function calcTax",
  " export function calcTax(order) {",
  "-  const base = order.subtotal + order.shipping;",
  "+  const discounted = applyCoupon(order.subtotal);",
  "+  const base = discounted + order.shipping;",
  "   return base;",
  " }",
  "\\ No newline at end of file",
  "",
].join("\n");

describe("parsePatch", () => {
  test("numbers the lines of each hunk on both sides", () => {
    const parsed = parsePatch(PATCH);
    expect(parsed.hunks).toHaveLength(1);
    expect(parsed.lines.map((line) => [line.kind, line.oldNo, line.newNo])).toEqual([
      ["context", 12, 12],
      ["del", 13, undefined],
      ["add", undefined, 13],
      ["add", undefined, 14],
      ["context", 14, 15],
      ["context", 15, 16],
    ]);
    expect(parsed.lines.map((line) => line.index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(parsed.lines[5]?.noNewline).toBe(true);
    expect(parsed.lines[2]?.text).toBe("  const discounted = applyCoupon(order.subtotal);");
  });

  test("a patch without hunks (binary, mode only) has no lines", () => {
    expect(parsePatch("diff --git a/x.png b/x.png\nBinary files differ\n").lines).toHaveLength(0);
  });

  test("unified rows: the hunk header, then every line", () => {
    const rows = unifiedRows(parsePatch(PATCH));
    expect(rows.map((row) => row.kind)).toEqual(["hunk", "line", "line", "line", "line", "line", "line"]);
  });

  test("side by side: removed and added lines are paired, the extra one alone", () => {
    const rows = splitRows(parsePatch(PATCH));
    const pairs = rows.flatMap((row) =>
      row.kind === "pair" ? [[row.left?.kind ?? "-", row.right?.kind ?? "-"].join("/")] : [],
    );
    expect(pairs).toEqual(["context/context", "del/add", "-/add", "context/context", "context/context"]);
  });
});

describe("comments", () => {
  const parsed = parsePatch(PATCH);

  test("a selection with added lines uses the new file's numbers", () => {
    expect(selectionOf(parsed, 3, 1)).toEqual({
      side: "new",
      start: 13,
      end: 14,
      excerpt: [
        "-  const base = order.subtotal + order.shipping;",
        "+  const discounted = applyCoupon(order.subtotal);",
        "+  const base = discounted + order.shipping;",
      ].join("\n"),
    });
  });

  test("only removed lines: the old file's numbers", () => {
    expect(selectionOf(parsed, 1, 1)).toMatchObject({ side: "old", start: 13, end: 13 });
  });

  test("the message has file, lines, excerpt and text of each comment", () => {
    const comments: DiffComment[] = [
      {
        id: "c1",
        path: "src/tax.ts",
        side: "new",
        start: 13,
        end: 14,
        excerpt: "+  const discounted = applyCoupon(order.subtotal);\n+  const base = discounted + order.shipping;",
        text: "  Extraia isso para uma função.  ",
        createdAt: "2026-12-12T10:00:00.000Z",
      },
      {
        id: "c2",
        path: "README.md",
        side: "old",
        start: 3,
        end: 3,
        excerpt: "-Use ```npm```",
        text: "Por que tirou?",
        createdAt: "2026-12-12T10:01:00.000Z",
      },
    ];
    const message = formatCommentsMessage(comments, commentLabels(createI18n({ locale: "pt-BR" })));
    expect(message).toBe(
      [
        "Comentários da revisão do diff (2):",
        "",
        "**`src/tax.ts`, linhas 13–14**",
        "",
        "```diff",
        "+  const discounted = applyCoupon(order.subtotal);",
        "+  const base = discounted + order.shipping;",
        "```",
        "",
        "Extraia isso para uma função.",
        "",
        "---",
        "",
        "**`README.md`, linha 3 (versão anterior)**",
        "",
        "````diff",
        "-Use ```npm```",
        "````",
        "",
        "Por que tirou?",
      ].join("\n"),
    );
  });

  test("in English too", () => {
    const one: DiffComment = {
      id: "c1",
      path: "a.ts",
      side: "new",
      start: 1,
      end: 1,
      excerpt: "+x",
      text: "why?",
      createdAt: "2026-12-12T10:00:00.000Z",
    };
    const message = formatCommentsMessage([one], commentLabels(createI18n({ locale: "en" })));
    expect(message.split("\n").slice(0, 3)).toEqual(["Comment from the diff review:", "", "**`a.ts`, line 1**"]);
  });
});

describe("file tree", () => {
  const file = (path: string): DiffFile => ({ path, status: "M", additions: 1, deletions: 0, binary: false });
  const files = [file("src/checkout/tax.ts"), file("src/checkout/discount.ts"), file("README.md"), file("src/a.ts")];

  test("folders first, by name; a chain of single folders is one row", () => {
    expect(treeRows(files).map((row) => `${"  ".repeat(row.depth)}${row.name}`)).toEqual([
      "src",
      "  checkout",
      "    discount.ts",
      "    tax.ts",
      "  a.ts",
      "README.md",
    ]);
    const deep = treeRows([file("apps/web/src/x.ts")]);
    expect(deep.map((row) => row.name)).toEqual(["apps/web/src", "x.ts"]);
  });

  test("a collapsed folder hides its files but the diff order keeps them", () => {
    const rows = treeRows(files, new Set(["src/checkout"]));
    expect(rows.map((row) => row.name)).toEqual(["src", "checkout", "a.ts", "README.md"]);
    expect(rows[1]).toMatchObject({ kind: "folder", collapsed: true, count: 2 });
    expect(treeOrder(files).map((item) => item.path)).toEqual([
      "src/checkout/discount.ts",
      "src/checkout/tax.ts",
      "src/a.ts",
      "README.md",
    ]);
  });

  test("J/K step through the files and stop at the ends", () => {
    const order = ["a", "b", "c"];
    expect(stepFile(order, undefined, 1)).toBe("a");
    expect(stepFile(order, "a", 1)).toBe("b");
    expect(stepFile(order, "c", 1)).toBe("c");
    expect(stepFile(order, "a", -1)).toBe("a");
    expect(stepFile([], "a", 1)).toBeUndefined();
  });
});
