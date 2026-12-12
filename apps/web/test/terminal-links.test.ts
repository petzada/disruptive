import { afterEach, describe, expect, test } from "bun:test";

import { collectWrappedTerminalLinkLine, extractTerminalLinks, parseTerminalLink } from "../src/lib/terminal/links.ts";
import {
  activateTerminalLink,
  canActivateTerminalLink,
  type FileLinkRequest,
  resolveTerminalPath,
  setFileLinkHandler,
} from "../src/lib/terminal/open.ts";

const texts = (line: string) => extractTerminalLinks(line).map((link) => `${link.kind}:${link.text}`);

describe("extractTerminalLinks", () => {
  test("URLs, without the punctuation around them", () => {
    expect(texts("  ➜  Local:   http://localhost:5173/")).toEqual(["url:http://localhost:5173/"]);
    expect(texts("veja https://github.com/petzada/disruptive/pull/12.")).toEqual([
      "url:https://github.com/petzada/disruptive/pull/12",
    ]);
    expect(texts("(docs em https://example.com/a_(b))")).toEqual(["url:https://example.com/a_(b)"]);
    expect(texts('"https://x.dev/y?q=1&r=2"')).toEqual(["url:https://x.dev/y?q=1&r=2"]);
  });

  test("file positions from compilers, test runners and stack traces", () => {
    expect(texts("src/checkout/index.ts:4:28 - error TS2307")).toEqual(["path:src/checkout/index.ts:4:28"]);
    expect(texts("    at main (C:\\code\\app\\src\\main.ts:12:5)")).toEqual(["path:C:\\code\\app\\src\\main.ts:12:5"]);
    expect(texts("tax.test.ts:31")).toEqual(["path:tax.test.ts:31"]);
    expect(texts("Program.cs(10,5): error CS1002")).toEqual(["path:Program.cs(10,5)"]);
    expect(texts("./scripts/build.sh")).toEqual(["path:./scripts/build.sh"]);
    expect(texts("modified:   apps/web/src/App.tsx")).toEqual(["path:apps/web/src/App.tsx"]);
  });

  test("the PowerShell prompt path is a link", () => {
    expect(texts("PS C:\\Users\\Marcio\\code> dir")).toEqual(["path:C:\\Users\\Marcio\\code"]);
  });

  test("plain words, fractions, versions and other schemes are not links", () => {
    expect(texts("bun test v1.2.4")).toEqual([]);
    expect(texts("23 pass 0 fail 1/2 done")).toEqual([]);
    expect(texts("and/or either/or")).toEqual([]);
    expect(texts("index.ts")).toEqual([]);
    expect(texts("redis://localhost:6379/0")).toEqual([]);
  });

  test("offsets point at the link in the line", () => {
    const line = "erro em src/a.ts:3 e https://a.dev";
    for (const link of extractTerminalLinks(line)) {
      expect(line.slice(link.start, link.end)).toBe(link.text);
    }
  });
});

describe("parseTerminalLink", () => {
  test("URL or file with line and column", () => {
    expect(parseTerminalLink("https://a.dev/x")).toEqual({ kind: "url", url: "https://a.dev/x" });
    expect(parseTerminalLink("src/a.ts:12:5")).toEqual({ kind: "file", path: "src/a.ts", line: 12, column: 5 });
    expect(parseTerminalLink("src/a.ts:12")).toEqual({ kind: "file", path: "src/a.ts", line: 12 });
    expect(parseTerminalLink("Program.cs(10,5)")).toEqual({ kind: "file", path: "Program.cs", line: 10, column: 5 });
    expect(parseTerminalLink("C:\\x\\y.md")).toEqual({ kind: "file", path: "C:\\x\\y.md" });
  });
});

describe("collectWrappedTerminalLinkLine", () => {
  test("joins soft-wrapped rows so a link split across them is whole", () => {
    const rows = [
      { isWrapped: false, text: "abrir http://localhost:51" },
      { isWrapped: true, text: "73/carrinho" },
      { isWrapped: false, text: "next" },
    ];
    const line = collectWrappedTerminalLinkLine(2, (index) => {
      const row = rows[index];
      return row === undefined ? undefined : { isWrapped: row.isWrapped, translateToString: () => row.text };
    });
    expect(line?.text).toBe("abrir http://localhost:5173/carrinho");
    expect(line?.segments.map((segment) => segment.bufferLineNumber)).toEqual([1, 2]);
    expect(texts(line?.text ?? "")).toEqual(["url:http://localhost:5173/carrinho"]);
  });
});

describe("activating links", () => {
  let unregister: (() => void) | undefined;
  afterEach(() => unregister?.());

  test("relative paths resolve against the terminal folder, with its separator", () => {
    expect(resolveTerminalPath("C:\\code\\app", "src/a.ts")).toBe("C:\\code\\app\\src\\a.ts");
    expect(resolveTerminalPath("C:\\code\\app\\", "..\\b\\c.ts")).toBe("C:\\code\\b\\c.ts");
    expect(resolveTerminalPath("/home/m/app", "./x/y.ts")).toBe("/home/m/app/x/y.ts");
    expect(resolveTerminalPath("/home/m/app", "/etc/hosts")).toBe("/etc/hosts");
    expect(resolveTerminalPath("C:\\code", "D:\\x.ts")).toBe("D:\\x.ts");
  });

  test("file links are clickable only once the Files tab listens, and go to it with the line", () => {
    expect(canActivateTerminalLink("src/a.ts:3")).toBe(false);
    expect(canActivateTerminalLink("https://a.dev")).toBe(true);
    const opened: FileLinkRequest[] = [];
    unregister = setFileLinkHandler((request) => opened.push(request));
    expect(canActivateTerminalLink("src/a.ts:3")).toBe(true);
    activateTerminalLink("src/a.ts:3:7", "C:\\code\\app");
    expect(opened).toEqual([{ path: "C:\\code\\app\\src\\a.ts", line: 3, column: 7 }]);
  });

  test("URLs open outside the app", () => {
    const calls: unknown[][] = [];
    const original = globalThis.window;
    globalThis.window = { open: (...args: unknown[]) => calls.push(args) } as unknown as Window & typeof globalThis;
    try {
      activateTerminalLink("https://a.dev/x", "/");
    } finally {
      globalThis.window = original;
    }
    expect(calls).toEqual([["https://a.dev/x", "_blank", "noopener,noreferrer"]]);
  });
});
