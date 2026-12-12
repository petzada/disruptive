/**
 * The open files of one thread (spec m1/06 §Arquivos, screen 15): tabs, what is on disk, unsaved
 * changes, save (`Ctrl+S`) and what happens when the file changes under the editor.
 *
 * The text being edited lives in the editor (CodeMirror); this controller keeps what is on disk
 * (`saved`, with `\n` line breaks), its `mtime`, encoding and line ending, and tells the view to swap
 * the text in by bumping `version`.
 *
 * - **Save:** `files.write` with the `mtime` of the read, in the file's encoding and line ending. If
 *   the file changed on disk meanwhile, the server refuses (`FileConflict`) and the tab shows the
 *   conflict: Recarregar (drop the edit) or Sobrescrever (save over it).
 * - **Changed on disk** (`git.changed`/`turn.finished` of the thread): each open file is read again.
 *   Without a local edit the new text comes in by itself; with one, the tab shows "o arquivo mudou no
 *   disco" with Recarregar and Manter o meu.
 */
import type { AdeEvent, FileEncoding, FileEol } from "@disruptive/contracts";
import { createStore, type Store } from "solid-js";

import { type Failure, failureOf } from "../projects/store.ts";
import { errorTag, type FilesApi } from "./api.ts";

export const EDITOR_RELOAD_DEBOUNCE_MS = 300;

export type EditorTabStatus = "loading" | "ready" | "binary" | "tooLarge" | "missing" | "error";

export interface EditorTarget {
  readonly line: number;
  readonly column?: number;
}

export interface EditorTab {
  /** Relative to the worktree, with `/`. */
  path: string;
  status: EditorTabStatus;
  size: number;
  mtime: number;
  encoding: FileEncoding;
  eol: FileEol;
  /** The text on disk, with `\n` line breaks (what "not modified" compares with). */
  saved: string;
  /** Bumped whenever `saved` must replace what the editor shows (open, reload, change on disk). */
  version: number;
  dirty: boolean;
  saving: boolean;
  /**
   * `changed`: the file changed on disk under a local edit (or a save found it changed); `deleted`: it
   * is gone. Cleared by `reload`, `keepMine` or a save.
   */
  conflict: "changed" | "deleted" | undefined;
  /** The conflict came from a refused save (the actions are Recarregar / Sobrescrever). */
  conflictOnSave: boolean;
  /** Where the cursor goes once the text is in; the view clears it. */
  target: EditorTarget | undefined;
  failure: Failure | undefined;
}

export interface EditorState {
  threadId: string;
  tabs: EditorTab[];
  active: string | undefined;
}

/** `\r\n` (and a lone `\r`) as `\n`, which is what the editor works with. */
export const toEditorText = (content: string): string => content.replace(/\r\n?/g, "\n");

/** The editor's `\n` back as the file's line ending. */
export const toDiskText = (text: string, eol: FileEol): string => (eol === "crlf" ? text.replace(/\n/g, "\r\n") : text);

export interface FileEditorController {
  readonly state: Store<EditorState>;
  readonly tab: (path: string) => EditorTab | undefined;
  /** Opens (or selects) `path`, putting the cursor at `target` when given. */
  readonly open: (path: string, target?: EditorTarget) => Promise<void>;
  readonly activate: (path: string) => void;
  /** Closes the tab (the caller asks first when it is dirty). */
  readonly close: (path: string) => void;
  /** The view reports whether its text differs from `saved`. */
  readonly setDirty: (path: string, dirty: boolean) => void;
  readonly clearTarget: (path: string) => void;
  /** Saves `text` (with `\n`). Resolves true when it was written. */
  readonly save: (path: string, text: string) => Promise<boolean>;
  /** Drops the local edit and takes what is on disk. */
  readonly reload: (path: string) => Promise<void>;
  /** Keeps the local edit: the next save goes over what is on disk. */
  readonly keepMine: (path: string) => Promise<void>;
  /** Saves `text` over whatever is on disk (after a refused save). */
  readonly overwrite: (path: string, text: string) => Promise<boolean>;
  readonly dismissFailure: (path: string) => void;
  readonly handleEvent: (event: AdeEvent) => void;
  readonly dispose: () => void;
}

const emptyTab = (path: string, target: EditorTarget | undefined): EditorTab => ({
  path,
  status: "loading",
  size: 0,
  mtime: 0,
  encoding: "utf-8",
  eol: "lf",
  saved: "",
  version: 0,
  dirty: false,
  saving: false,
  conflict: undefined,
  conflictOnSave: false,
  target,
  failure: undefined,
});

export function createFileEditor(
  api: FilesApi | undefined,
  threadId: string,
  options: { readonly debounceMs?: number } = {},
): FileEditorController {
  const debounceMs = options.debounceMs ?? EDITOR_RELOAD_DEBOUNCE_MS;
  const [state, setState] = createStore<EditorState>({ threadId, tabs: [], active: undefined });
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Paths whose disk check is running, so a burst of events does not stack reads. */
  const checking = new Set<string>();

  const tab = (path: string) => state.tabs.find((item) => item.path === path);
  const update = (path: string, change: (draft: EditorTab) => void) =>
    setState((draft) => {
      const found = draft.tabs.find((item) => item.path === path);
      if (found !== undefined) change(found);
    });

  /** Reads `path` and puts what is on disk in the tab (status, text, metadata). */
  const fetchInto = async (path: string) => {
    if (api === undefined) {
      update(path, (draft) => {
        draft.status = "error";
        draft.failure = { key: "errors.unknown", vars: {} };
      });
      return;
    }
    try {
      const file = await api.read({ threadId, path });
      update(path, (draft) => {
        draft.size = file.size;
        draft.mtime = file.mtime;
        draft.failure = undefined;
        draft.conflict = undefined;
        draft.conflictOnSave = false;
        draft.dirty = false;
        if (file.kind !== "text") {
          draft.status = file.kind;
          return;
        }
        draft.status = "ready";
        draft.encoding = file.encoding ?? "utf-8";
        draft.eol = file.eol ?? "lf";
        draft.saved = toEditorText(file.content ?? "");
        draft.version++;
      });
    } catch (error) {
      update(path, (draft) => {
        draft.status = errorTag(error) === "NotFound" ? "missing" : "error";
        draft.failure = failureOf(error);
      });
    }
  };

  const open = async (path: string, target?: EditorTarget) => {
    const existing = tab(path);
    if (existing !== undefined) {
      setState((draft) => {
        draft.active = path;
        const found = draft.tabs.find((item) => item.path === path);
        if (found !== undefined && target !== undefined) found.target = target;
      });
      if (existing.status === "error" || existing.status === "missing") await fetchInto(path);
      return;
    }
    setState((draft) => {
      draft.tabs.push(emptyTab(path, target));
      draft.active = path;
    });
    await fetchInto(path);
  };

  const close = (path: string) =>
    setState((draft) => {
      const index = draft.tabs.findIndex((item) => item.path === path);
      if (index === -1) return;
      draft.tabs.splice(index, 1);
      if (draft.active === path) draft.active = (draft.tabs[index] ?? draft.tabs[index - 1])?.path;
    });

  const write = async (path: string, text: string, force: boolean): Promise<boolean> => {
    const current = tab(path);
    if (api === undefined || current === undefined || current.saving) return false;
    update(path, (draft) => {
      draft.saving = true;
    });
    try {
      const written = await api.write({
        threadId,
        path,
        content: toDiskText(text, current.eol),
        encoding: current.encoding,
        ...(force || current.conflict === "deleted" ? {} : { expectedMtime: current.mtime }),
      });
      update(path, (draft) => {
        draft.saving = false;
        draft.saved = text;
        draft.mtime = written.mtime;
        draft.size = written.size;
        draft.dirty = false;
        draft.conflict = undefined;
        draft.conflictOnSave = false;
        draft.failure = undefined;
        draft.status = "ready";
      });
      return true;
    } catch (error) {
      update(path, (draft) => {
        draft.saving = false;
        if (errorTag(error) === "FileConflict") {
          draft.conflict = "changed";
          draft.conflictOnSave = true;
        } else {
          draft.failure = failureOf(error);
        }
      });
      return false;
    }
  };

  /** One open file against the disk, after the thread changed something. */
  const check = async (path: string) => {
    const current = tab(path);
    if (api === undefined || current === undefined || current.status !== "ready" || current.saving) return;
    if (checking.has(path)) return;
    checking.add(path);
    try {
      const file = await api.read({ threadId, path });
      const latest = tab(path);
      if (latest === undefined || latest.saving) return;
      if (file.mtime === latest.mtime) return;
      const text = file.kind === "text" ? toEditorText(file.content ?? "") : undefined;
      if (text !== undefined && text === latest.saved) {
        update(path, (draft) => {
          draft.mtime = file.mtime;
        });
        return;
      }
      if (!latest.dirty) {
        await fetchInto(path);
        return;
      }
      if (latest.conflict === undefined) {
        update(path, (draft) => {
          draft.conflict = "changed";
          draft.conflictOnSave = false;
        });
      }
    } catch (error) {
      if (errorTag(error) !== "NotFound") return;
      const latest = tab(path);
      if (latest === undefined) return;
      update(path, (draft) => {
        if (draft.dirty) {
          draft.conflict = "deleted";
          draft.conflictOnSave = false;
        } else {
          draft.status = "missing";
          draft.failure = failureOf(error);
        }
      });
    } finally {
      checking.delete(path);
    }
  };

  return {
    state,
    tab,
    open,
    activate: (path) =>
      setState((draft) => {
        if (draft.tabs.some((item) => item.path === path)) draft.active = path;
      }),
    close,
    setDirty: (path, dirty) => {
      if (tab(path)?.dirty === dirty) return;
      update(path, (draft) => {
        draft.dirty = dirty;
      });
    },
    clearTarget: (path) =>
      update(path, (draft) => {
        draft.target = undefined;
      }),
    save: (path, text) => write(path, text, false),
    reload: (path) => fetchInto(path),
    keepMine: async (path) => {
      const current = tab(path);
      if (api === undefined || current === undefined) return;
      if (current.conflict === "deleted") {
        update(path, (draft) => {
          draft.conflict = undefined;
          draft.dirty = true;
        });
        return;
      }
      try {
        const file = await api.read({ threadId, path });
        update(path, (draft) => {
          draft.mtime = file.mtime;
          draft.size = file.size;
          if (file.kind === "text") draft.saved = toEditorText(file.content ?? "");
          draft.conflict = undefined;
          draft.conflictOnSave = false;
          draft.dirty = true;
        });
      } catch {
        // Gone in the meantime: the save will create it again.
        update(path, (draft) => {
          draft.conflict = "deleted";
          draft.conflictOnSave = false;
        });
      }
    },
    overwrite: (path, text) => write(path, text, true),
    dismissFailure: (path) =>
      update(path, (draft) => {
        draft.failure = undefined;
      }),
    handleEvent: (event) => {
      if (event.type !== "git.changed" && event.type !== "turn.finished") return;
      const payload = event.payload as { readonly threadId?: unknown } | null;
      if (payload?.threadId !== threadId || state.tabs.length === 0) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        for (const item of state.tabs) void check(item.path);
      }, debounceMs);
    },
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}
