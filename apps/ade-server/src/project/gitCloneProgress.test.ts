import { describe, expect, test } from "bun:test";

import { makeLineSplitter, overallPercent, parseGitCloneProgressLine } from "./gitCloneProgress.ts";

describe("parseGitCloneProgressLine", () => {
  test("reads the stage and its percent", () => {
    expect(parseGitCloneProgressLine("remote: Counting objects:  42% (21/50)")).toEqual({
      stage: "counting",
      percent: 42,
    });
    expect(parseGitCloneProgressLine("Receiving objects:  73% (730/1000), 1.20 MiB | 2.00 MiB/s")).toEqual({
      stage: "receiving",
      percent: 73,
    });
    expect(parseGitCloneProgressLine("Resolving deltas: 100% (12/12), done.")).toEqual({
      stage: "resolving",
      percent: 100,
    });
    expect(parseGitCloneProgressLine("Updating files:  10% (1/10)")).toEqual({ stage: "checkout", percent: 10 });
  });

  test("ignores other lines and keeps a stage without percent", () => {
    expect(parseGitCloneProgressLine("Cloning into 'repo'...")).toBeNull();
    expect(parseGitCloneProgressLine("remote: Enumerating objects: 5, done.")).toEqual({
      stage: "counting",
      percent: null,
    });
  });
});

test("overallPercent maps each stage into one 0-100 bar", () => {
  expect(overallPercent("counting", 0)).toBe(0);
  expect(overallPercent("receiving", 50)).toBe(45);
  expect(overallPercent("resolving", 100)).toBe(95);
  expect(overallPercent("checkout", 100)).toBe(100);
});

test("makeLineSplitter splits on \\r and \\n across chunks", () => {
  const lines: Array<string> = [];
  const splitter = makeLineSplitter((line) => lines.push(line));
  splitter.push("Receiving objects:  10% (1/10)\rReceiving obj");
  splitter.push("ects:  20% (2/10)\r\nResolving deltas: 100% (1/1), done.\n");
  splitter.push("tail");
  splitter.flush();
  expect(lines).toEqual([
    "Receiving objects:  10% (1/10)",
    "Receiving objects:  20% (2/10)",
    "Resolving deltas: 100% (1/1), done.",
    "tail",
  ]);
});
