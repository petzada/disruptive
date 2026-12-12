/**
 * The file tree of one thread (spec m1/06 §Arquivos, screen 15): folders load one at a time when they
 * open (`files.tree`), `.gitignore` is respected unless "mostrar ignorados" is on, and the files the
 * thread touched get their mark (`M`, `A`, from the list of `diff.get`).
 *
 * - **Reload:** `git.changed` and `turn.finished` of the thread reload the folders already loaded and
 *   the marks, after a short debounce (the server already batches `git.changed`).
 * - **Filter (`Ctrl+P`):** searches the whole worktree with `workspace.searchFiles` (debounced, best
 *   first). Until the answer comes (or if the search fails), the loaded files that contain the text.
 * - **Keyboard:** WAI-ARIA tree with a roving focus, as a pure function (`fileTreeKeyAction`).
 */
import type { AdeEvent, DiffFileStatus, FileEntry } from "@disruptive/contracts";
import { type Accessor, createSignal, createStore, type Store } from "solid-js";

import { type Failure, failureOf } from "../projects/store.ts";
import type { FilesApi } from "./api.ts";

export const TREE_RELOAD_DEBOUNCE_MS = 300;
/** Wait after the last keystroke of the filter before `workspace.searchFiles`. */
export const SEARCH_DEBOUNCE_MS = 150;
/** Rows of a filtered list, at most (the server answers up to 50; the local fallback is capped here). */
export const FILTER_LIMIT = 200;

/** The worktree search of the filter: the query it answers, and the files it found (best first). */
export interface FileSearch {
  query: string;
  status: "idle" | "loading" | "ready" | "error";
  results: FileEntry[];
}

export interface DirNode {
  status: "loading" | "ready" | "error";
  entries: FileEntry[];
}

export interface FileTreeState {
  threadId: string;
  /** Folders asked for so far, by path (`""` is the root). */
  dirs: Record<string, DirNode>;
  expanded: Record<string, true>;
  showIgnored: boolean;
  filter: string;
  search: FileSearch;
  /** The row with the roving focus (a file or folder path). */
  focused: string | undefined;
  /** What the thread changed, by path. */
  marks: Record<string, DiffFileStatus>;
}

export interface FileTreeRow {
  readonly path: string;
  readonly name: string;
  readonly kind: "file" | "dir";
  /** 0 at the root (and for every row of a filtered list). */
  readonly depth: number;
  readonly expanded: boolean;
  readonly loading: boolean;
  readonly ignored: boolean;
  readonly mark: DiffFileStatus | undefined;
  /** `aria-setsize` / `aria-posinset`. */
  readonly size: number;
  readonly position: number;
  /** Folder of the row (`""` at the root), for ArrowLeft. */
  readonly parent: string;
}

const parentOf = (path: string): string => {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
};

/** Folders above `path`, outermost first (`a/b/c.ts` → `a`, `a/b`). */
export const ancestorsOf = (path: string): string[] => {
  const parts = path.split("/");
  parts.pop();
  return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
};

/** The rows on screen: the open folders depth first, or the matches of the filter as a flat list. */
export function visibleRows(state: FileTreeState): FileTreeRow[] {
  const rows: FileTreeRow[] = [];
  const row = (entry: FileEntry, depth: number, size: number, position: number): FileTreeRow => ({
    path: entry.path,
    name: entry.name,
    kind: entry.kind,
    depth,
    expanded: entry.kind === "dir" && state.expanded[entry.path] === true,
    loading: entry.kind === "dir" && state.dirs[entry.path]?.status === "loading",
    ignored: entry.ignored === true,
    mark: entry.kind === "file" ? state.marks[entry.path] : undefined,
    size,
    position,
    parent: parentOf(entry.path),
  });

  const typed = state.filter.trim();
  const query = typed.toLowerCase();
  if (query !== "" && state.search.status === "ready" && state.search.query === typed) {
    const shown = state.search.results.slice(0, FILTER_LIMIT);
    shown.forEach((entry, index) => {
      rows.push({ ...row(entry, 0, shown.length, index + 1), name: entry.path });
    });
    return rows;
  }
  if (query !== "") {
    const matches: FileEntry[] = [];
    for (const node of Object.values(state.dirs)) {
      for (const entry of node.entries) {
        if (entry.kind === "file" && entry.path.toLowerCase().includes(query)) matches.push(entry);
      }
    }
    matches.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" }));
    const shown = matches.slice(0, FILTER_LIMIT);
    shown.forEach((entry, index) => {
      rows.push({ ...row(entry, 0, shown.length, index + 1), name: entry.path });
    });
    return rows;
  }

  const walk = (dir: string, depth: number) => {
    const entries = state.dirs[dir]?.entries ?? [];
    entries.forEach((entry, index) => {
      const current = row(entry, depth, entries.length, index + 1);
      rows.push(current);
      if (current.expanded) walk(entry.path, depth + 1);
    });
  };
  walk("", 0);
  return rows;
}

export type FileTreeAction =
  | { readonly type: "focus"; readonly path: string }
  | { readonly type: "open"; readonly path: string }
  | { readonly type: "expand"; readonly path: string }
  | { readonly type: "collapse"; readonly path: string };

/** What `key` does on the row `focused` (WAI-ARIA tree), or `undefined` when the tree ignores it. */
export function fileTreeKeyAction(
  rows: ReadonlyArray<FileTreeRow>,
  focused: string | undefined,
  key: { readonly key: string; readonly ctrlKey?: boolean; readonly altKey?: boolean; readonly metaKey?: boolean },
): FileTreeAction | undefined {
  if (rows.length === 0 || key.ctrlKey === true || key.altKey === true || key.metaKey === true) return undefined;
  const index = rows.findIndex((row) => row.path === focused);
  const current = rows[index];
  const focus = (row: FileTreeRow | undefined): FileTreeAction | undefined =>
    row === undefined ? undefined : { type: "focus", path: row.path };
  switch (key.key) {
    case "ArrowDown":
      return focus(current === undefined ? rows[0] : rows[index + 1]);
    case "ArrowUp":
      return focus(current === undefined ? rows[rows.length - 1] : rows[index - 1]);
    case "Home":
      return focus(rows[0]);
    case "End":
      return focus(rows[rows.length - 1]);
  }
  if (current === undefined) return undefined;
  switch (key.key) {
    case "ArrowRight":
      if (current.kind !== "dir") return undefined;
      if (!current.expanded) return { type: "expand", path: current.path };
      return rows[index + 1]?.parent === current.path ? focus(rows[index + 1]) : undefined;
    case "ArrowLeft":
      if (current.kind === "dir" && current.expanded) return { type: "collapse", path: current.path };
      return current.parent === "" ? undefined : focus(rows.find((row) => row.path === current.parent));
    case "Enter":
    case " ":
      if (current.kind === "file") return { type: "open", path: current.path };
      return current.expanded ? { type: "collapse", path: current.path } : { type: "expand", path: current.path };
  }
  return undefined;
}

export interface FileTreeController {
  readonly state: Store<FileTreeState>;
  readonly failure: Accessor<Failure | undefined>;
  /** Loads the root (and refreshes every folder already loaded, and the marks). */
  readonly load: () => Promise<void>;
  readonly expand: (dir: string) => Promise<void>;
  readonly collapse: (dir: string) => void;
  readonly toggle: (dir: string) => Promise<void>;
  readonly focus: (path: string | undefined) => void;
  /** Opens the folders above `path` (loading them) and focuses it. */
  readonly reveal: (path: string) => Promise<void>;
  readonly setShowIgnored: (show: boolean) => Promise<void>;
  /** Sets the text of the filter and, after the debounce, searches the worktree for it. */
  readonly setFilter: (filter: string) => void;
  /** The filter has text whose worktree search has not answered yet. */
  readonly searching: () => boolean;
  /** `git.changed` and `turn.finished` of the thread schedule a reload. */
  readonly handleEvent: (event: AdeEvent) => void;
  readonly dispose: () => void;
}

export function createFileTree(
  api: FilesApi | undefined,
  threadId: string,
  options: { readonly debounceMs?: number; readonly searchDebounceMs?: number } = {},
): FileTreeController {
  const debounceMs = options.debounceMs ?? TREE_RELOAD_DEBOUNCE_MS;
  const searchDebounceMs = options.searchDebounceMs ?? SEARCH_DEBOUNCE_MS;
  const [state, setState] = createStore<FileTreeState>({
    threadId,
    dirs: {},
    expanded: {},
    showIgnored: false,
    filter: "",
    search: { query: "", status: "idle", results: [] },
    focused: undefined,
    marks: {},
  });
  const [failure, setFailure] = createSignal<Failure | undefined>(undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  /** The query asked last: answers to an older one are dropped. */
  let searchQuery = "";
  let showIgnored = false;
  /** Bumped by `setShowIgnored`: answers of the previous mode are dropped. */
  let generation = 0;

  const loadDir = async (dir: string) => {
    if (api === undefined) return;
    const mine = generation;
    setState((draft) => {
      const node = draft.dirs[dir];
      if (node === undefined) draft.dirs[dir] = { status: "loading", entries: [] };
      else if (node.status === "error") node.status = "loading";
    });
    try {
      const result = await api.tree({ threadId, dir, showIgnored });
      if (mine !== generation) return;
      setState((draft) => {
        draft.dirs[dir] = { status: "ready", entries: [...result.entries] };
      });
      setFailure(undefined);
    } catch (error) {
      if (mine !== generation) return;
      setState((draft) => {
        // A folder that is gone (deleted, renamed) leaves the tree.
        if (draft.dirs[dir] !== undefined) draft.dirs[dir].status = "error";
        delete draft.expanded[dir];
      });
      if (dir === "") setFailure(failureOf(error));
    }
  };

  const loadMarks = async () => {
    if (api === undefined) return;
    try {
      const files = await api.changed(threadId);
      setState((draft) => {
        const marks: Record<string, DiffFileStatus> = {};
        for (const file of files) if (file.status !== "D") marks[file.path] = file.status;
        draft.marks = marks;
      });
    } catch {
      // A folder thread without git has no marks; the tree still works.
    }
  };

  const load = async () => {
    const loaded = Object.keys(state.dirs).filter((dir) => dir === "" || state.expanded[dir] === true);
    const dirs = loaded.includes("") ? loaded : ["", ...loaded];
    await Promise.all([...dirs.map(loadDir), loadMarks()]);
  };

  const expand = async (dir: string) => {
    setState((draft) => {
      draft.expanded[dir] = true;
    });
    if (state.dirs[dir]?.status !== "ready") await loadDir(dir);
  };

  const collapse = (dir: string) =>
    setState((draft) => {
      delete draft.expanded[dir];
    });

  const reveal = async (path: string) => {
    if (state.dirs[""] === undefined) await loadDir("");
    for (const dir of ancestorsOf(path)) await expand(dir);
    setState((draft) => {
      draft.focused = path;
    });
  };

  const search = async (query: string) => {
    if (api === undefined) return;
    try {
      const found = await api.search({ threadId, query });
      if (query !== searchQuery) return;
      const results: FileEntry[] = [];
      for (const entry of found) {
        if (entry.kind !== "file") continue;
        results.push({ name: entry.path.slice(entry.path.lastIndexOf("/") + 1), path: entry.path, kind: "file" });
      }
      setState((draft) => {
        draft.search = { query, status: "ready", results };
      });
    } catch {
      if (query !== searchQuery) return;
      // The loaded files stay as the list (the fallback of `visibleRows`).
      setState((draft) => {
        draft.search = { query, status: "error", results: [] };
      });
    }
  };

  const setFilter = (filter: string) => {
    const query = filter.trim();
    if (searchTimer !== undefined) clearTimeout(searchTimer);
    searchTimer = undefined;
    const changed = query !== searchQuery;
    searchQuery = query;
    setState((draft) => {
      draft.filter = filter;
      if (query === "") draft.search = { query: "", status: "idle", results: [] };
      else if (changed) draft.search = { query, status: "loading", results: [] };
    });
    if (query === "" || !changed || api === undefined) return;
    searchTimer = setTimeout(() => {
      searchTimer = undefined;
      void search(query);
    }, searchDebounceMs);
  };

  return {
    state,
    failure,
    load,
    expand,
    collapse,
    toggle: (dir) => (state.expanded[dir] === true ? Promise.resolve(collapse(dir)) : expand(dir)),
    focus: (path) =>
      setState((draft) => {
        draft.focused = path;
      }),
    reveal,
    setShowIgnored: async (show) => {
      showIgnored = show;
      generation++;
      setState((draft) => {
        draft.showIgnored = show;
      });
      await load();
    },
    setFilter,
    searching: () => state.filter.trim() !== "" && state.search.status === "loading",
    handleEvent: (event) => {
      if (event.type !== "git.changed" && event.type !== "turn.finished") return;
      const payload = event.payload as { readonly threadId?: unknown } | null;
      if (payload?.threadId !== threadId) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void load();
      }, debounceMs);
    },
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer);
      if (searchTimer !== undefined) clearTimeout(searchTimer);
      timer = undefined;
      searchTimer = undefined;
    },
  };
}
