import { describe, expect, test } from "bun:test";
import type { AdeEvent, DiffFile, FileEntry, WorkspaceEntry } from "@disruptive/contracts";

import type { FilesApi } from "../src/lib/files/api.ts";
import { ancestorsOf, createFileTree, fileTreeKeyAction, visibleRows } from "../src/lib/files/tree.ts";

const THREAD = "t1";

const dir = (path: string, ignored = false): FileEntry => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  path,
  kind: "dir",
  ...(ignored ? { ignored: true } : {}),
});
const file = (path: string, ignored = false): FileEntry => ({ ...dir(path, ignored), kind: "file" });

/** In-memory folders; `ignored` entries only come with `showIgnored`. */
function fakeApi(
  folders: Record<string, FileEntry[]>,
  changed: DiffFile[] = [],
  search: (query: string) => Promise<ReadonlyArray<WorkspaceEntry>> = async () => [],
) {
  const calls: string[] = [];
  const api: FilesApi = {
    tree: async ({ dir: path, showIgnored }) => {
      calls.push(`tree:${path}:${showIgnored ? 1 : 0}`);
      const entries = folders[path];
      if (entries === undefined) throw { _tag: "NotFound" };
      return { dir: path, entries: entries.filter((entry) => showIgnored || entry.ignored !== true) };
    },
    read: async () => {
      throw new Error("unused");
    },
    write: async () => {
      throw new Error("unused");
    },
    changed: async () => {
      calls.push("changed");
      return changed;
    },
    search: async ({ threadId, query }) => {
      calls.push(`search:${threadId}:${query}`);
      return search(query);
    },
  };
  return { api, calls, folders };
}

const tick = () => new Promise((done) => setTimeout(done, 0));

const FOLDERS = (): Record<string, FileEntry[]> => ({
  "": [dir("node_modules", true), dir("src"), file("README.md")],
  src: [dir("src/lib"), file("src/app.ts"), file("src/new.ts")],
  "src/lib": [file("src/lib/util.ts")],
  node_modules: [dir("node_modules/pkg", true)],
});

describe("file tree store", () => {
  test("loads the root, then folders as they open, with the thread's marks", async () => {
    const { api, calls } = fakeApi(FOLDERS(), [
      { path: "src/app.ts", status: "M", additions: 1, deletions: 0, binary: false },
      { path: "src/new.ts", status: "A", additions: 3, deletions: 0, binary: false },
      { path: "gone.ts", status: "D", additions: 0, deletions: 2, binary: false },
    ]);
    const tree = createFileTree(api, THREAD);
    await tree.load();
    expect(visibleRows(tree.state).map((row) => row.path)).toEqual(["src", "README.md"]);

    await tree.expand("src");
    const rows = visibleRows(tree.state);
    expect(rows.map((row) => `${row.depth}:${row.path}:${row.mark ?? ""}`)).toEqual([
      "0:src:",
      "1:src/lib:",
      "1:src/app.ts:M",
      "1:src/new.ts:A",
      "0:README.md:",
    ]);
    expect(rows[2]).toMatchObject({ size: 3, position: 2, parent: "src" });
    expect(tree.state.marks["gone.ts"]).toBeUndefined();

    tree.collapse("src");
    expect(visibleRows(tree.state).map((row) => row.path)).toEqual(["src", "README.md"]);
    // Opening it again does not ask the server (already loaded).
    const before = calls.length;
    await tree.expand("src");
    expect(calls.length).toBe(before);
  });

  test("reveal opens the folders above a file and focuses it", async () => {
    const { api } = fakeApi(FOLDERS());
    const tree = createFileTree(api, THREAD);
    await tree.reveal("src/lib/util.ts");
    expect(ancestorsOf("src/lib/util.ts")).toEqual(["src", "src/lib"]);
    expect(tree.state.expanded).toEqual({ src: true, "src/lib": true });
    expect(tree.state.focused).toBe("src/lib/util.ts");
    expect(visibleRows(tree.state).some((row) => row.path === "src/lib/util.ts")).toBe(true);
  });

  test("show ignored reloads every open folder in the other mode", async () => {
    const { api, calls } = fakeApi(FOLDERS());
    const tree = createFileTree(api, THREAD);
    await tree.load();
    await tree.expand("src");
    await tree.setShowIgnored(true);
    expect(calls).toContain("tree::1");
    expect(calls).toContain("tree:src:1");
    const root = visibleRows(tree.state);
    expect(root[0]).toMatchObject({ path: "node_modules", ignored: true });
  });

  test("the filter lists the loaded files that contain the text", async () => {
    const { api } = fakeApi(FOLDERS());
    const tree = createFileTree(api, THREAD);
    await tree.load();
    await tree.expand("src");
    tree.setFilter("APP");
    expect(visibleRows(tree.state).map((row) => `${row.depth}:${row.name}`)).toEqual(["0:src/app.ts"]);
    tree.setFilter("");
    expect(visibleRows(tree.state)).toHaveLength(5);
  });

  test("the filter searches the whole worktree (debounced) and lists the files found, best first", async () => {
    const found: WorkspaceEntry[] = [
      { path: "deep/inside/app.config.ts", kind: "file" },
      { path: "deep/inside", kind: "dir" },
      { path: "src/app.ts", kind: "file" },
    ];
    const { api, calls } = fakeApi(
      FOLDERS(),
      [{ path: "src/app.ts", status: "M", additions: 1, deletions: 0, binary: false }],
      async () => found,
    );
    const tree = createFileTree(api, THREAD, { searchDebounceMs: 5 });
    await tree.load();
    tree.setFilter("a");
    tree.setFilter("ap");
    tree.setFilter("app ");
    // Before the answer: the loaded files that match, and the search is pending.
    expect(tree.searching()).toBe(true);
    expect(visibleRows(tree.state)).toEqual([]);
    await new Promise((done) => setTimeout(done, 20));
    // Only the last text went to the server (trimmed), for this thread.
    expect(calls.filter((call) => call.startsWith("search:"))).toEqual(["search:t1:app"]);
    expect(tree.searching()).toBe(false);
    const rows = visibleRows(tree.state);
    expect(rows.map((row) => `${row.depth}:${row.name}:${row.mark ?? ""}`)).toEqual([
      "0:deep/inside/app.config.ts:",
      "0:src/app.ts:M",
    ]);
    expect(rows[0]).toMatchObject({ kind: "file", size: 2, position: 1, parent: "deep/inside" });
    // Enter on a row of the list opens it.
    expect(fileTreeKeyAction(rows, "deep/inside/app.config.ts", { key: "Enter" })).toEqual({
      type: "open",
      path: "deep/inside/app.config.ts",
    });

    tree.setFilter("");
    expect(tree.state.search.status).toBe("idle");
    expect(visibleRows(tree.state).map((row) => row.path)).toEqual(["src", "README.md"]);
  });

  test("a late answer for an older text is dropped; a failed search leaves the loaded files", async () => {
    let release: ((entries: WorkspaceEntry[]) => void) | undefined;
    const { api } = fakeApi(FOLDERS(), [], (query) =>
      query === "slow"
        ? new Promise((done) => {
            release = done;
          })
        : Promise.reject({ _tag: "NotFound" }),
    );
    const tree = createFileTree(api, THREAD, { searchDebounceMs: 0 });
    await tree.load();
    await tree.expand("src");
    tree.setFilter("slow");
    await tick();
    tree.setFilter("app");
    await tick();
    await tick();
    release?.([{ path: "slow.ts", kind: "file" }]);
    await tick();
    expect(tree.state.search).toMatchObject({ query: "app", status: "error" });
    expect(visibleRows(tree.state).map((row) => row.path)).toEqual(["src/app.ts"]);
  });

  test("git.changed of the thread reloads the open folders after the debounce; others are ignored", async () => {
    const { api, calls, folders } = fakeApi(FOLDERS());
    const tree = createFileTree(api, THREAD, { debounceMs: 5 });
    await tree.load();
    await tree.expand("src");
    folders.src = [...(folders.src ?? []), file("src/zeta.ts")];
    const event = (threadId: string): AdeEvent =>
      ({ seq: null, at: "", type: "git.changed", payload: { threadId } }) as AdeEvent;
    tree.handleEvent(event("other"));
    await new Promise((done) => setTimeout(done, 20));
    expect(visibleRows(tree.state).some((row) => row.path === "src/zeta.ts")).toBe(false);
    const before = calls.length;
    tree.handleEvent(event(THREAD));
    tree.handleEvent(event(THREAD));
    await new Promise((done) => setTimeout(done, 30));
    await tick();
    expect(calls.slice(before).filter((call) => call.startsWith("tree:src")).length).toBe(1);
    expect(visibleRows(tree.state).some((row) => row.path === "src/zeta.ts")).toBe(true);
    tree.dispose();
  });

  test("a failed root shows the failure; a folder that is gone closes", async () => {
    const { api, folders } = fakeApi({});
    const tree = createFileTree(api, THREAD);
    await tree.load();
    expect(tree.state.dirs[""]?.status).toBe("error");
    expect(tree.failure()?.key).toBe("errors.NotFound");
    folders[""] = [dir("old")];
    await tree.load();
    await tree.expand("old");
    expect(tree.state.expanded.old).toBeUndefined();
  });
});

describe("file tree keyboard", () => {
  const rows = () => {
    const state = {
      threadId: THREAD,
      dirs: {
        "": { status: "ready" as const, entries: [dir("src"), file("README.md")] },
        src: { status: "ready" as const, entries: [file("src/app.ts")] },
      },
      expanded: { src: true as const },
      showIgnored: false,
      filter: "",
      search: { query: "", status: "idle" as const, results: [] },
      focused: undefined,
      marks: {},
    };
    return visibleRows(state);
  };

  test("arrows move, open and close folders; Enter opens files", () => {
    const all = rows();
    expect(fileTreeKeyAction(all, undefined, { key: "ArrowDown" })).toEqual({ type: "focus", path: "src" });
    expect(fileTreeKeyAction(all, "src", { key: "ArrowDown" })).toEqual({ type: "focus", path: "src/app.ts" });
    expect(fileTreeKeyAction(all, "src", { key: "ArrowRight" })).toEqual({ type: "focus", path: "src/app.ts" });
    expect(fileTreeKeyAction(all, "src", { key: "ArrowLeft" })).toEqual({ type: "collapse", path: "src" });
    expect(fileTreeKeyAction(all, "src/app.ts", { key: "ArrowLeft" })).toEqual({ type: "focus", path: "src" });
    expect(fileTreeKeyAction(all, "src/app.ts", { key: "Enter" })).toEqual({ type: "open", path: "src/app.ts" });
    expect(fileTreeKeyAction(all, "src", { key: "Enter" })).toEqual({ type: "collapse", path: "src" });
    expect(fileTreeKeyAction(all, "src", { key: "End" })).toEqual({ type: "focus", path: "README.md" });
    expect(fileTreeKeyAction(all, "README.md", { key: "Home" })).toEqual({ type: "focus", path: "src" });
    expect(fileTreeKeyAction(all, "README.md", { key: "ArrowLeft" })).toBeUndefined();
    expect(fileTreeKeyAction(all, "src", { key: "ArrowDown", ctrlKey: true })).toBeUndefined();
  });
});
