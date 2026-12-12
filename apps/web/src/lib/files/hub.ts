/**
 * The Files tab across the app (spec m1/06 §Arquivos): one tree and one editor per thread, kept while
 * the app runs (so tabs and unsaved edits survive going back to the conversation or to another
 * thread), fed by one `events.subscribe`, and the entry points that open a file:
 *
 * - the tree (right panel and editor screen) and `Ctrl+P`;
 * - `path:line` links of the terminal (`lib/terminal/open.ts`), resolved against the worktree of the
 *   active thread, or of the thread whose worktree holds the path;
 * - "Abrir no editor" of the diff screen.
 *
 * Opening navigates to `/thread/<id>?file=<path>&line=<n>`; the thread page shows the editor screen.
 */
import type { Thread } from "@disruptive/contracts";
import type { AdeClient } from "@disruptive/contracts/client";
import { createComponent, createContext, onCleanup, type Element as SolidElement, useContext } from "solid-js";

import { followEvents } from "../ade/events.ts";
import { type FileLinkRequest, setFileLinkHandler } from "../terminal/open.ts";
import { adeFilesApi, type FilesApi } from "./api.ts";
import { createFileEditor, type EditorTarget, type FileEditorController } from "./editor.ts";
import { createFileTree, type FileTreeController } from "./tree.ts";

/** Threads whose files stay in memory; the least recently used goes first (unless it has unsaved edits). */
export const MAX_THREADS = 8;

export interface ThreadFiles {
  readonly tree: FileTreeController;
  readonly editor: FileEditorController;
}

export interface FileRequest {
  readonly threadId: string;
  readonly path: string;
  readonly target?: EditorTarget;
}

/**
 * The route that opens `request` in the editor screen: `/thread/<id>?files=1&open=<path>&line=<n>&col=<n>`.
 * The thread page takes `open`, `line` and `col` and drops them from the URL.
 */
export function fileUrl(request: FileRequest): string {
  const params = new URLSearchParams({ files: "1", open: request.path });
  if (request.target !== undefined) {
    params.set("line", String(request.target.line));
    if (request.target.column !== undefined) params.set("col", String(request.target.column));
  }
  return `/thread/${encodeURIComponent(request.threadId)}?${params.toString()}`;
}

export interface FilesHub {
  /** The tree and editor of `threadId` (created on first use). */
  readonly forThread: (threadId: string) => ThreadFiles;
  /** Opens `path` of `threadId` in the editor screen. */
  readonly open: (request: FileRequest) => void;
}

/** `absolute` relative to `root` (with `/`), or `undefined` when it is not inside it. Case-insensitive on Windows paths. */
export function relativeInside(root: string, absolute: string): string | undefined {
  const norm = (path: string) => path.replaceAll("\\", "/").replace(/\/+$/, "");
  const base = norm(root);
  const path = norm(absolute);
  const windows = /^[A-Za-z]:\//.test(base) || base.startsWith("//");
  const same = (a: string, b: string) => (windows ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (path.length <= base.length + 1 || !same(path.slice(0, base.length), base) || path[base.length] !== "/") {
    return undefined;
  }
  const rest = path.slice(base.length + 1);
  return rest.split("/").includes("..") ? undefined : rest;
}

export interface FilesHubOptions {
  readonly client: (Pick<AdeClient, "run" | "client" | "state"> & Partial<AdeClient>) | undefined;
  /** Opens the editor screen (navigation). */
  readonly navigate: (request: FileRequest) => void;
  /** The thread on screen, if any. */
  readonly activeThreadId: () => string | undefined;
  /** Every known thread, to place a terminal path in a worktree. */
  readonly threads: () => ReadonlyArray<Thread>;
  /** Tests pass their own api. */
  readonly api?: FilesApi;
}

/** Thread and relative path of a terminal link, or `undefined` when no worktree holds it. */
export function placeFileLink(
  request: FileLinkRequest,
  threads: ReadonlyArray<Thread>,
  activeThreadId: string | undefined,
): FileRequest | undefined {
  const active = threads.find((thread) => thread.id === activeThreadId);
  const ordered = active === undefined ? threads : [active, ...threads.filter((thread) => thread !== active)];
  for (const thread of ordered) {
    const path = relativeInside(thread.workspace.path, request.path);
    if (path === undefined) continue;
    return {
      threadId: thread.id,
      path,
      ...(request.line === undefined
        ? {}
        : { target: { line: request.line, ...(request.column === undefined ? {} : { column: request.column }) } }),
    };
  }
  return undefined;
}

/** Builds the hub. Call inside an owner: the subscription and the link handler stop on cleanup. */
export function createFilesHub(options: FilesHubOptions): FilesHub {
  const api = options.api ?? (options.client === undefined ? undefined : adeFilesApi(options.client));
  const threads = new Map<string, ThreadFiles>();

  const forThread = (threadId: string): ThreadFiles => {
    const existing = threads.get(threadId);
    if (existing !== undefined) {
      threads.delete(threadId);
      threads.set(threadId, existing);
      return existing;
    }
    const created: ThreadFiles = { tree: createFileTree(api, threadId), editor: createFileEditor(api, threadId) };
    threads.set(threadId, created);
    for (const [id, files] of threads) {
      if (threads.size <= MAX_THREADS) break;
      if (id === threadId || files.editor.state.tabs.some((tab) => tab.dirty)) continue;
      files.tree.dispose();
      files.editor.dispose();
      threads.delete(id);
    }
    return created;
  };

  const open = (request: FileRequest) => {
    options.navigate(request);
  };

  if (options.client !== undefined) {
    const follower = followEvents(options.client, {
      resyncOnReconnect: true,
      resync: async () => {
        await Promise.all([...threads.values()].map((files) => files.tree.load()));
      },
      onEvent: (event) => {
        for (const files of threads.values()) {
          files.tree.handleEvent(event);
          files.editor.handleEvent(event);
        }
      },
    });
    onCleanup(() => follower.stop());
  }

  const unregister = setFileLinkHandler((request) => {
    const placed = placeFileLink(request, options.threads(), options.activeThreadId());
    if (placed !== undefined) open(placed);
  });
  onCleanup(() => {
    unregister();
    for (const files of threads.values()) {
      files.tree.dispose();
      files.editor.dispose();
    }
    threads.clear();
  });

  return { forThread, open };
}

export const FilesHubContext = createContext<FilesHub>();

export function FilesHubProvider(props: { readonly hub: FilesHub; readonly children?: SolidElement }): SolidElement {
  return createComponent(FilesHubContext, {
    value: props.hub,
    get children() {
      return props.children;
    },
  });
}

/** The hub, or `undefined` outside a provider (the diff and thread screens still work without it). */
export function useFilesHub(): FilesHub | undefined {
  try {
    return useContext(FilesHubContext);
  } catch {
    return undefined;
  }
}
