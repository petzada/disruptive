import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ignoredPaths, insideWorktree, parseRawNumstat, splitPatch, truncatePatch } from "./diffGit.ts";

describe("parseRawNumstat", () => {
  test("raw records then numstat ones, renames and binaries included", () => {
    const out = [
      ":000000 100644 0000000 88768ef A",
      "b.bin",
      ":100644 000000 587be6b 0000000 D",
      "del.txt",
      ":100644 100644 28ce6a8 0000000 M",
      "dir/mod file.txt",
      ":100644 100644 6d72975 6d72975 R087",
      "old.txt",
      "new.txt",
      ":100644 100755 28ce6a8 28ce6a8 T",
      "mode.sh",
      "-\t-\tb.bin",
      "0\t1\tdel.txt",
      "3\t2\tdir/mod file.txt",
      "1\t0\t",
      "old.txt",
      "new.txt",
      "0\t0\tmode.sh",
      "",
    ].join("\0");
    expect(parseRawNumstat(out)).toEqual([
      { path: "b.bin", status: "A", additions: 0, deletions: 0, binary: true },
      { path: "del.txt", status: "D", additions: 0, deletions: 1, binary: false },
      { path: "dir/mod file.txt", status: "M", additions: 3, deletions: 2, binary: false },
      { path: "new.txt", status: "R", from: "old.txt", additions: 1, deletions: 0, binary: false },
      { path: "mode.sh", status: "M", additions: 0, deletions: 0, binary: false },
    ]);
  });

  test("empty output", () => {
    expect(parseRawNumstat("")).toEqual([]);
  });
});

describe("splitPatch", () => {
  test("one section per diff --git header", () => {
    const a = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-diff --git x\n+y\n";
    const b = "diff --git a/b b/b\nBinary files a/b and b/b differ\n";
    expect(splitPatch(a + b)).toEqual([a, b]);
    expect(splitPatch("")).toEqual([]);
  });
});

describe("truncatePatch", () => {
  test("cuts at a line boundary", () => {
    expect(truncatePatch("abc\ndef\nghi\n", 100)).toEqual({ text: "abc\ndef\nghi\n", truncated: false });
    expect(truncatePatch("abc\ndef\nghi\n", 9)).toEqual({ text: "abc\ndef\n", truncated: true });
  });
});

describe("insideWorktree", () => {
  test("accepts paths inside and refuses the rest, symlinks out included", async () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "disruptive-inside-")));
    try {
      const root = join(base, "wt");
      mkdirSync(join(root, "src"), { recursive: true });
      expect(await insideWorktree(root, "src/a.ts")).toBe(join(root, "src", "a.ts"));
      expect(await insideWorktree(root, "src\\b.ts")).toBe(join(root, "src", "b.ts"));
      expect(await insideWorktree(root, "new/dir/c.ts")).toBe(join(root, "new", "dir", "c.ts"));
      for (const bad of ["", "../x", "a/../../x", "/abs", "C:\\x", ".git/config", "a\0b", "."]) {
        await expect(insideWorktree(root, bad)).rejects.toMatchObject({ _tag: "GitError" });
      }
      let linked = false;
      try {
        symlinkSync(base, join(root, "out"), "junction");
        linked = true;
      } catch {
        // No permission to create links here: skip that part.
      }
      if (linked) await expect(insideWorktree(root, "out/x.txt")).rejects.toMatchObject({ _tag: "GitError" });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("ignoredPaths", () => {
  test("files and folders .gitignore ignores, with or without the trailing slash", async () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "disruptive-ignored-")));
    try {
      spawnSync("git", ["init", "-q", base]);
      writeFileSync(join(base, ".gitignore"), "*.log\nbuild/\n");
      mkdirSync(join(base, "build"));
      writeFileSync(join(base, "build", "out.js"), "x\n");
      const ignored = await ignoredPaths({ env: process.env }, base, [
        "debug.log",
        "build",
        "build/",
        "build/out.js",
        "README.md",
        "src/a.ts",
      ]);
      expect([...ignored].sort()).toEqual(["build", "build/", "build/out.js", "debug.log"]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
