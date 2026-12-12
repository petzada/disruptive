import { describe, expect, test } from "bun:test";
import type { AdeEvent, DiffBase, DiffFile, DiffResult } from "@disruptive/contracts";
import { setupDom } from "../../../packages/ui/test/setup.ts";
import { commentLabels } from "../src/lib/diff/comments.ts";
import { createDiffController, type DiffApi } from "../src/lib/diff/store.ts";
import { memoryStore } from "../src/lib/prefs/storage.ts";

// Every test file shares one process: loading the i18n package (and its Solid context) before
// setupDom() would cache Solid's server build and break the DOM tests that run later.
setupDom();
const { createI18n } = await import("@disruptive/i18n");

const THREAD = "t1";

const file = (path: string, over: Partial<DiffFile> = {}): DiffFile => ({
  path,
  status: "M",
  additions: 1,
  deletions: 1,
  binary: false,
  ...over,
});

const patchOf = (path: string, line: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${line}\n`;

/** In-memory server: `files[base]` is what `diff.get` answers; every call is recorded. */
function fakeApi(initial: Partial<Record<DiffBase, DiffFile[]>>) {
  const files: Partial<Record<DiffBase, DiffFile[]>> = { ...initial };
  const patches = new Map<string, string>();
  const calls: Array<{ rpc: string; payload: unknown }> = [];
  let failNext = false;
  const api: DiffApi = {
    get: async (payload) => {
      calls.push({ rpc: "diff.get", payload });
      if (failNext) {
        failNext = false;
        throw { _tag: "GitError", message: "boom" };
      }
      const list = files[payload.base] ?? [];
      const result: DiffResult = {
        base: payload.base,
        baseSha: "abc",
        baseRef: payload.base === "merge-base" ? "origin/main" : undefined,
        files:
          payload.path === undefined
            ? list
            : list
                .filter((item) => item.path === payload.path)
                .map((item) => ({ ...item, patch: patches.get(item.path) ?? patchOf(item.path, "new") })),
      } as DiffResult;
      return result;
    },
    discard: async (payload) => {
      calls.push({ rpc: "diff.discardFile", payload });
      for (const base of Object.keys(files) as DiffBase[]) {
        files[base] = (files[base] ?? []).filter((item) => item.path !== payload.path);
      }
    },
    send: async (threadId, text) => {
      calls.push({ rpc: "message.send", payload: { threadId, text } });
    },
  };
  return {
    api,
    calls,
    files,
    patches,
    failNext: () => {
      failNext = true;
    },
    lists: () => calls.filter((call) => call.rpc === "diff.get" && !("path" in (call.payload as object))),
  };
}

const event = (type: string, payload: unknown): AdeEvent => ({
  seq: null,
  at: "2026-12-12T10:00:00.000Z",
  type,
  payload,
});
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("diff store", () => {
  test("loads the list (merge-base by default), then each patch on demand", async () => {
    const server = fakeApi({ "merge-base": [file("b.ts"), file("a.ts", { status: "A", deletions: 0 })] });
    const controller = createDiffController(server.api, THREAD);
    expect(controller.state.status).toBe("loading");
    await controller.load();
    expect(controller.state.status).toBe("ready");
    expect(controller.state.base).toBe("merge-base");
    expect(controller.state.baseRef).toBe("origin/main");
    expect(controller.state.files.map((item) => item.path)).toEqual(["b.ts", "a.ts"]);
    expect(server.calls).toEqual([{ rpc: "diff.get", payload: { threadId: THREAD, base: "merge-base" } }]);
    expect(controller.state.patches).toEqual({});

    await controller.ensurePatch("a.ts");
    expect(server.calls[1]).toEqual({
      rpc: "diff.get",
      payload: { threadId: THREAD, base: "merge-base", path: "a.ts" },
    });
    expect(controller.state.patches["a.ts"]?.status).toBe("ready");
    expect(controller.state.patches["a.ts"]?.patch).toContain("+new");
    // Already loaded: no second call.
    await controller.ensurePatch("a.ts");
    expect(server.calls).toHaveLength(2);
  });

  test("a binary file never asks for a patch", async () => {
    const server = fakeApi({ "merge-base": [file("logo.png", { binary: true, additions: 0, deletions: 0 })] });
    const controller = createDiffController(server.api, THREAD);
    await controller.load();
    await controller.ensurePatch("logo.png");
    expect(server.calls).toHaveLength(1);
    expect(controller.state.patches["logo.png"]).toEqual({ status: "ready", patch: undefined, truncated: false });
  });

  test("git.changed and turn.finished of the thread reload once after the debounce, with the open patches", async () => {
    const server = fakeApi({ "merge-base": [file("a.ts")] });
    const controller = createDiffController(server.api, THREAD, { debounceMs: 20 });
    await controller.load();
    await controller.ensurePatch("a.ts");
    server.files["merge-base"] = [file("a.ts", { additions: 3 }), file("b.ts")];
    server.patches.set("a.ts", patchOf("a.ts", "newer"));

    controller.handleEvent(event("git.changed", { threadId: "other" }));
    controller.handleEvent(event("message.delta", { threadId: THREAD }));
    await wait(40);
    expect(server.lists()).toHaveLength(1);

    controller.handleEvent(event("git.changed", { threadId: THREAD }));
    controller.handleEvent(event("turn.finished", { threadId: THREAD, turnId: "x" }));
    controller.handleEvent(event("git.changed", { threadId: THREAD }));
    await wait(60);
    expect(server.lists()).toHaveLength(2);
    expect(controller.state.files.map((item) => item.path)).toEqual(["a.ts", "b.ts"]);
    // The patch on screen came again, in place.
    expect(controller.state.patches["a.ts"]?.patch).toContain("+newer");
    // Both are marked as changed since the screen opened.
    expect(Object.keys(controller.state.changed).sort()).toEqual(["a.ts", "b.ts"]);
    controller.clearChanged("a.ts");
    expect(Object.keys(controller.state.changed)).toEqual(["b.ts"]);
    controller.dispose();
  });

  test("switching the base reloads with head and drops the patches of the other base", async () => {
    const server = fakeApi({ "merge-base": [file("a.ts"), file("b.ts")], head: [file("b.ts")] });
    const controller = createDiffController(server.api, THREAD);
    await controller.load();
    await controller.ensurePatch("a.ts");
    await controller.setBase("head");
    expect(controller.state.base).toBe("head");
    expect(controller.state.files.map((item) => item.path)).toEqual(["b.ts"]);
    expect(controller.state.patches).toEqual({});
    expect(server.calls.at(-1)).toEqual({ rpc: "diff.get", payload: { threadId: THREAD, base: "head" } });
    await controller.ensurePatch("b.ts");
    expect(server.calls.at(-1)).toEqual({ rpc: "diff.get", payload: { threadId: THREAD, base: "head", path: "b.ts" } });
  });

  test("an answer of the old base that arrives late is dropped", async () => {
    const server = fakeApi({ "merge-base": [file("a.ts")], head: [] });
    let release: (() => void) | undefined;
    const slow: DiffApi = {
      ...server.api,
      get: async (payload) => {
        if (payload.base === "merge-base" && release === undefined) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return server.api.get(payload);
      },
    };
    const controller = createDiffController(slow, THREAD);
    const first = controller.load();
    await controller.setBase("head");
    release?.();
    await first;
    expect(controller.state.base).toBe("head");
    expect(controller.state.files).toEqual([]);
  });

  test("a failing reload keeps the list on screen and shows the failure", async () => {
    const server = fakeApi({ "merge-base": [file("a.ts")] });
    const controller = createDiffController(server.api, THREAD);
    await controller.load();
    server.failNext();
    await controller.load();
    expect(controller.state.status).toBe("ready");
    expect(controller.state.files).toHaveLength(1);
    expect(controller.failure()).toBeDefined();
  });

  test("without a server it stays in error", async () => {
    const controller = createDiffController(undefined, THREAD);
    await controller.load();
    expect(controller.state.status).toBe("error");
  });

  test("discard calls diff.discardFile with the path (and the old path of a rename), then reloads", async () => {
    const server = fakeApi({
      "merge-base": [file("a.ts"), file("new/b.ts", { status: "R", from: "old/b.ts" })],
    });
    const controller = createDiffController(server.api, THREAD);
    await controller.load();
    expect(await controller.discard("a.ts")).toBe(true);
    expect(server.calls[1]).toEqual({ rpc: "diff.discardFile", payload: { threadId: THREAD, path: "a.ts" } });
    expect(controller.state.files.map((item) => item.path)).toEqual(["new/b.ts"]);
    await controller.discard("new/b.ts");
    expect(
      server.calls.find(
        (call) => call.rpc === "diff.discardFile" && (call.payload as { path: string }).path === "new/b.ts",
      ),
    ).toEqual({ rpc: "diff.discardFile", payload: { threadId: THREAD, path: "new/b.ts", from: "old/b.ts" } });
    expect(controller.state.files).toEqual([]);
  });

  test("a failed discard keeps the file and shows the failure", async () => {
    const server = fakeApi({ "merge-base": [file("a.ts")] });
    const api: DiffApi = {
      ...server.api,
      discard: async () => {
        throw { _tag: "GitError", message: "nope" };
      },
    };
    const controller = createDiffController(api, THREAD);
    await controller.load();
    expect(await controller.discard("a.ts")).toBe(false);
    expect(controller.state.files).toHaveLength(1);
    expect(controller.failure()).toBeDefined();
  });

  test("'Visto' lasts until the file changes, and survives the screen", async () => {
    const storage = memoryStore();
    const server = fakeApi({ "merge-base": [file("a.ts"), file("b.ts")] });
    const controller = createDiffController(server.api, THREAD, { storage, debounceMs: 1 });
    await controller.load();
    await controller.ensurePatch("a.ts");
    controller.toggleSeen("a.ts");
    controller.toggleSeen("b.ts");
    expect(Object.keys(controller.state.seen).sort()).toEqual(["a.ts", "b.ts"]);

    // Same counts, other content: only the patch tells (a.ts had its patch loaded).
    server.patches.set("a.ts", patchOf("a.ts", "other"));
    // b.ts changes its counts.
    server.files["merge-base"] = [file("a.ts"), file("b.ts", { additions: 9 })];
    await controller.load();
    expect(Object.keys(controller.state.seen)).toEqual([]);

    controller.toggleSeen("a.ts");
    const again = createDiffController(server.api, THREAD, { storage });
    expect(Object.keys(again.state.seen)).toEqual(["a.ts"]);
  });

  test("comments pile up in the draft and go as one queued message", async () => {
    const storage = memoryStore();
    const server = fakeApi({ "merge-base": [file("a.ts")] });
    let id = 0;
    const controller = createDiffController(server.api, THREAD, {
      storage,
      newId: () => `c${++id}`,
      now: () => new Date("2026-12-12T10:00:00.000Z"),
    });
    await controller.load();
    controller.addComment({ path: "a.ts", side: "new", start: 1, end: 1, excerpt: "+new", text: "Renomeie." });
    controller.addComment({ path: "a.ts", side: "old", start: 1, end: 1, excerpt: "-old", text: "Volte isso." });
    controller.removeComment("c2");
    controller.addComment({ path: "a.ts", side: "new", start: 1, end: 1, excerpt: "+new", text: "E teste." });
    expect(controller.state.comments.map((comment) => comment.id)).toEqual(["c1", "c3"]);
    // The draft survives leaving the screen.
    expect(createDiffController(server.api, THREAD, { storage }).state.comments).toHaveLength(2);

    const labels = commentLabels(createI18n({ locale: "pt-BR" }));
    expect(await controller.sendComments(labels)).toBe(true);
    const sent = server.calls.find((call) => call.rpc === "message.send");
    expect(sent?.payload).toMatchObject({ threadId: THREAD });
    const text = (sent?.payload as { text?: string } | undefined)?.text ?? "";
    expect(text.startsWith("Comentários da revisão do diff (2):")).toBe(true);
    expect(text).toContain("Renomeie.");
    expect(text).toContain("E teste.");
    expect(controller.state.comments).toEqual([]);
    expect(createDiffController(server.api, THREAD, { storage }).state.comments).toEqual([]);
    // Nothing to send: no call.
    expect(await controller.sendComments(labels)).toBe(false);
    expect(server.calls.filter((call) => call.rpc === "message.send")).toHaveLength(1);
  });

  test("the ade api sends the comments with delivery auto", async () => {
    const { adeDiffApi } = await import("../src/lib/diff/store.ts");
    const seen: unknown[] = [];
    const rpc = {
      "diff.get": (payload: unknown) => {
        seen.push(["diff.get", payload]);
        return { base: "merge-base", baseSha: "x", files: [] };
      },
      "diff.discardFile": (payload: unknown) => {
        seen.push(["diff.discardFile", payload]);
        return {};
      },
      "message.send": (payload: unknown) => {
        seen.push(["message.send", payload]);
        return { messageId: "m1", queued: true };
      },
    };
    const api = adeDiffApi({ run: (async (use: (client: typeof rpc) => unknown) => use(rpc)) as never });
    await api.send(THREAD, "oi");
    await api.discard({ threadId: THREAD, path: "a.ts" });
    expect(seen).toEqual([
      ["message.send", { threadId: THREAD, parts: [{ type: "text", text: "oi" }], delivery: "auto" }],
      ["diff.discardFile", { threadId: THREAD, path: "a.ts" }],
    ]);
  });
});
