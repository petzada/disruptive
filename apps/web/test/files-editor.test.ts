import { describe, expect, test } from "bun:test";
import type { AdeEvent, FileContent, Thread } from "@disruptive/contracts";

import type { FilesApi } from "../src/lib/files/api.ts";
import { createFileEditor, toDiskText, toEditorText } from "../src/lib/files/editor.ts";
import { fileUrl, placeFileLink, relativeInside } from "../src/lib/files/hub.ts";
import { languageFor } from "../src/lib/files/language.ts";

const THREAD = "t1";

interface DiskFile {
  content: string;
  mtime: number;
  kind?: FileContent["kind"];
}

/** An in-memory disk with `mtime`s; `write` refuses a stale `expectedMtime` like the server. */
function fakeDisk(files: Record<string, DiskFile>) {
  let clock = 1000;
  const writes: Array<{ path: string; content: string; expectedMtime?: number }> = [];
  const api: FilesApi = {
    tree: async () => ({ dir: "", entries: [] }),
    read: async ({ path }) => {
      const found = files[path];
      if (found === undefined) throw { _tag: "NotFound" };
      const kind = found.kind ?? "text";
      return {
        path,
        kind,
        size: found.content.length,
        mtime: found.mtime,
        ...(kind === "text"
          ? { content: found.content, encoding: "utf-8", eol: found.content.includes("\r\n") ? "crlf" : "lf" }
          : {}),
      } as FileContent;
    },
    write: async ({ path, content, expectedMtime }) => {
      writes.push({ path, content, ...(expectedMtime === undefined ? {} : { expectedMtime }) });
      const found = files[path];
      if (expectedMtime !== undefined && (found === undefined || found.mtime !== expectedMtime)) {
        throw { _tag: "FileConflict", mtime: found?.mtime ?? 0 };
      }
      clock += 10;
      files[path] = { content, mtime: clock };
      return { size: content.length, mtime: clock };
    },
    changed: async () => [],
    search: async () => [],
  };
  /** Someone else (the agent) writes the file. */
  const external = (path: string, content: string) => {
    clock += 10;
    files[path] = { content, mtime: clock };
  };
  return { api, files, writes, external };
}

const changedEvent = (threadId = THREAD): AdeEvent =>
  ({ seq: null, at: "", type: "git.changed", payload: { threadId } }) as AdeEvent;

const settle = (ms = 20) => new Promise((done) => setTimeout(done, ms));

describe("file editor store", () => {
  test("opens a file at a line, as tabs, with CRLF turned into \\n", async () => {
    const disk = fakeDisk({
      "src/app.ts": { content: "a\r\nb\r\nc\r\n", mtime: 1 },
      "b.md": { content: "x", mtime: 1 },
    });
    const editor = createFileEditor(disk.api, THREAD);
    await editor.open("src/app.ts", { line: 2, column: 1 });
    const tab = editor.tab("src/app.ts");
    expect(tab).toMatchObject({ status: "ready", saved: "a\nb\nc\n", eol: "crlf", target: { line: 2, column: 1 } });
    expect(tab?.version).toBe(1);
    await editor.open("b.md");
    expect(editor.state.tabs.map((item) => item.path)).toEqual(["src/app.ts", "b.md"]);
    expect(editor.state.active).toBe("b.md");
    // Opening it again selects it and moves the cursor; no second tab.
    await editor.open("src/app.ts", { line: 3 });
    expect(editor.state.tabs).toHaveLength(2);
    expect(editor.state.active).toBe("src/app.ts");
    expect(editor.tab("src/app.ts")?.target).toEqual({ line: 3 });
    editor.clearTarget("src/app.ts");
    expect(editor.tab("src/app.ts")?.target).toBeUndefined();
    editor.close("src/app.ts");
    expect(editor.state.active).toBe("b.md");
  });

  test("saves in the file's line ending with the mtime of the read, and clears dirty", async () => {
    const disk = fakeDisk({ "a.ts": { content: "one\r\n", mtime: 5 } });
    const editor = createFileEditor(disk.api, THREAD, { debounceMs: 1 });
    await editor.open("a.ts");
    editor.setDirty("a.ts", true);
    expect(await editor.save("a.ts", "one\ntwo\n")).toBe(true);
    expect(disk.writes[0]).toEqual({ path: "a.ts", content: "one\r\ntwo\r\n", expectedMtime: 5 });
    expect(editor.tab("a.ts")).toMatchObject({ dirty: false, saved: "one\ntwo\n" });
    expect(disk.files["a.ts"]?.content).toBe("one\r\ntwo\r\n");
    // Our own write coming back as git.changed changes nothing.
    const version = editor.tab("a.ts")?.version;
    editor.handleEvent(changedEvent());
    await settle();
    expect(editor.tab("a.ts")?.version).toBe(version);
  });

  test("a save over a file that changed on disk is a conflict: overwrite or reload", async () => {
    const disk = fakeDisk({ "a.ts": { content: "base\n", mtime: 5 } });
    const editor = createFileEditor(disk.api, THREAD);
    await editor.open("a.ts");
    editor.setDirty("a.ts", true);
    disk.external("a.ts", "agent\n");
    expect(await editor.save("a.ts", "mine\n")).toBe(false);
    expect(editor.tab("a.ts")).toMatchObject({ conflict: "changed", conflictOnSave: true, dirty: true });
    expect(disk.files["a.ts"]?.content).toBe("agent\n");

    expect(await editor.overwrite("a.ts", "mine\n")).toBe(true);
    expect(disk.writes.at(-1)?.expectedMtime).toBeUndefined();
    expect(disk.files["a.ts"]?.content).toBe("mine\n");
    expect(editor.tab("a.ts")).toMatchObject({ conflict: undefined, dirty: false });

    // Same conflict, this time "Recarregar": the agent's text comes in.
    editor.setDirty("a.ts", true);
    disk.external("a.ts", "agent 2\n");
    await editor.save("a.ts", "mine 2\n");
    const version = editor.tab("a.ts")?.version ?? 0;
    await editor.reload("a.ts");
    expect(editor.tab("a.ts")).toMatchObject({ saved: "agent 2\n", dirty: false, conflict: undefined });
    expect(editor.tab("a.ts")?.version).toBe(version + 1);
  });

  test("a change on disk reloads a clean tab by itself and warns over a dirty one", async () => {
    const disk = fakeDisk({ "clean.ts": { content: "1\n", mtime: 5 }, "dirty.ts": { content: "1\n", mtime: 5 } });
    const editor = createFileEditor(disk.api, THREAD, { debounceMs: 1 });
    await editor.open("clean.ts");
    await editor.open("dirty.ts");
    editor.setDirty("dirty.ts", true);
    disk.external("clean.ts", "2\n");
    disk.external("dirty.ts", "2\n");
    editor.handleEvent(changedEvent("another-thread"));
    await settle();
    expect(editor.tab("clean.ts")?.saved).toBe("1\n");
    editor.handleEvent(changedEvent());
    await settle();
    expect(editor.tab("clean.ts")).toMatchObject({ saved: "2\n", version: 2, conflict: undefined });
    expect(editor.tab("dirty.ts")).toMatchObject({ saved: "1\n", conflict: "changed", conflictOnSave: false });

    // "Manter o meu": the next save goes over the agent's version.
    await editor.keepMine("dirty.ts");
    expect(editor.tab("dirty.ts")).toMatchObject({ conflict: undefined, dirty: true });
    expect(await editor.save("dirty.ts", "mine\n")).toBe(true);
    expect(disk.files["dirty.ts"]?.content).toBe("mine\n");

    // Deleted under a dirty tab: a warning; under a clean one: "missing".
    editor.setDirty("dirty.ts", true);
    delete disk.files["dirty.ts"];
    delete disk.files["clean.ts"];
    editor.handleEvent(changedEvent());
    await settle();
    expect(editor.tab("dirty.ts")?.conflict).toBe("deleted");
    expect(editor.tab("clean.ts")?.status).toBe("missing");
    editor.dispose();
  });

  test("binary, large and missing files open without text", async () => {
    const disk = fakeDisk({
      "logo.png": { content: "", mtime: 1, kind: "binary" },
      "big.json": { content: "", mtime: 1, kind: "tooLarge" },
    });
    const editor = createFileEditor(disk.api, THREAD);
    await editor.open("logo.png");
    await editor.open("big.json");
    await editor.open("nada.ts");
    expect(editor.state.tabs.map((tab) => `${tab.path}:${tab.status}`)).toEqual([
      "logo.png:binary",
      "big.json:tooLarge",
      "nada.ts:missing",
    ]);
  });

  test("line endings round-trip", () => {
    expect(toEditorText("a\r\nb\rc\n")).toBe("a\nb\nc\n");
    expect(toDiskText("a\nb\n", "crlf")).toBe("a\r\nb\r\n");
    expect(toDiskText("a\nb\n", "lf")).toBe("a\nb\n");
  });
});

describe("opening files from elsewhere", () => {
  const thread = (id: string, path: string) => ({ id, workspace: { kind: "worktree", path } }) as unknown as Thread;

  test("a terminal path goes to the thread whose worktree holds it, the active one first", () => {
    const threads = [thread("a", "C:\\dev\\wt\\a"), thread("b", "C:\\dev\\wt\\b"), thread("c", "/home/u/app")];
    expect(placeFileLink({ path: "c:/DEV/wt/b/src/app.ts", line: 12, column: 4 }, threads, "a")).toEqual({
      threadId: "b",
      path: "src/app.ts",
      target: { line: 12, column: 4 },
    });
    expect(placeFileLink({ path: "/home/u/app/README.md" }, threads, undefined)).toEqual({
      threadId: "c",
      path: "README.md",
    });
    expect(placeFileLink({ path: "C:\\dev\\wt\\abc\\x.ts" }, threads, "a")).toBeUndefined();
    expect(placeFileLink({ path: "C:\\other\\x.ts" }, threads, "a")).toBeUndefined();
  });

  test("relativeInside refuses the root itself, siblings and ..", () => {
    expect(relativeInside("C:\\w\\a", "C:\\w\\a\\b\\c.ts")).toBe("b/c.ts");
    expect(relativeInside("C:\\w\\a\\", "C:\\w\\a")).toBeUndefined();
    expect(relativeInside("C:\\w\\a", "C:\\w\\ab\\c.ts")).toBeUndefined();
    expect(relativeInside("C:\\w\\a", "C:\\w\\a\\..\\b.ts")).toBeUndefined();
    expect(relativeInside("/srv/a", "/SRV/a/x")).toBeUndefined();
  });

  test("fileUrl opens the Files screen on the file and line", () => {
    expect(fileUrl({ threadId: "t 1", path: "src/a b.ts", target: { line: 7, column: 2 } })).toBe(
      "/thread/t%201?files=1&open=src%2Fa+b.ts&line=7&col=2",
    );
    expect(fileUrl({ threadId: "t1", path: "x.ts" })).toBe("/thread/t1?files=1&open=x.ts");
  });

  test("the language comes from the extension", () => {
    expect(languageFor("src/App.TSX").name).toBe("TypeScript JSX");
    expect(languageFor("README.md").name).toBe("Markdown");
    expect(languageFor("Makefile").load).toBeUndefined();
    expect(languageFor(".gitignore").name).toBe("");
  });
});
