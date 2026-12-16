/**
 * The diff of one thread in Solid (spec m1/05): the file list of `diff.get`, the patches loaded on
 * demand (one file at a time, when it comes into view), "Visto" per file, the draft of comments and
 * the actions (base, discard, send the comments).
 *
 * - **Reload:** `git.changed` and `turn.finished` of the thread reload the list after a short debounce
 *   (the server already batches `git.changed`; the debounce merges it with the end of the turn). The
 *   patches already on screen are fetched again in the background and swapped in place, so the
 *   scroll stays where it was. Answers of an older load (another base) are dropped.
 * - **"Visto"** lasts until the file changes again: it keeps the file's signature (status and
 *   counts) and the hash of its patch; a reload that changes either clears it.
 * - "Visto" and the comments survive leaving the screen (`localStorage`, per thread).
 */
import type { AdeEvent, DiffBase, DiffFile, DiffResult } from "@disruptive/contracts";
import type { AdeClient } from "@disruptive/contracts/client";
import { type Accessor, createSignal, createStore, type Store } from "solid-js";
import { type KeyValueStore, readString, STORAGE_PREFIX, writeString } from "../prefs/storage.ts";
import { type Failure, failureOf } from "../projects/store.ts";
import { type CommentMessageLabels, type DiffComment, formatCommentsMessage } from "./comments.ts";
import { hashText } from "./patch.ts";

/** Debounce of `git.changed`/`turn.finished` before reloading. */
export const RELOAD_DEBOUNCE_MS = 300;

export interface PatchEntry {
  status: "loading" | "ready" | "error";
  /** Absent for a binary file, or when the size budget left it out. */
  patch: string | undefined;
  truncated: boolean;
}

export interface SeenMark {
  /** `fileSignature` when it was marked. */
  file: string;
  /** A PR mark belongs to the reviewed head, even when the next push has an identical patch. */
  reviewHeadSha?: string;
  /** Hash of the patch, when it was known. */
  patch: string | undefined;
}

export interface DiffState {
  threadId: string;
  status: "loading" | "ready" | "error" | "notFound";
  base: DiffBase;
  baseRef: string | undefined;
  /** Without patches (see `patches`). */
  files: DiffFile[];
  /** Patches loaded so far, by path. */
  patches: Record<string, PatchEntry>;
  seen: Record<string, SeenMark>;
  /** Files that changed since the screen opened (the dot of "o agente ainda está mexendo"). */
  changed: Record<string, true>;
  comments: DiffComment[];
  /** A reload is running with the old list still on screen. */
  refreshing: boolean;
}

type DiffSnapshot = Pick<DiffResult, "base" | "baseRef" | "files"> & { readonly reviewHeadSha?: string };

/** What the controller needs from the server. `adeDiffApi` binds it to the ade client. */
export interface DiffApi {
  readonly get: (payload: { threadId: string; base: DiffBase; path?: string }) => Promise<DiffSnapshot>;
  readonly discard: (payload: { threadId: string; path: string; from?: string }) => Promise<void>;
  readonly send: (threadId: string, text: string) => Promise<void>;
}

export function adeDiffApi(client: Pick<AdeClient, "run">): DiffApi {
  return {
    get: (payload) => client.run((rpc) => rpc["diff.get"](payload)),
    discard: async (payload) => {
      await client.run((rpc) => rpc["diff.discardFile"](payload));
    },
    send: async (threadId, text) => {
      await client.run((rpc) => rpc["message.send"]({ threadId, parts: [{ type: "text", text }], delivery: "auto" }));
    },
  };
}

export interface DiffController {
  readonly state: Store<DiffState>;
  /** Last action that failed (discard, send, load a patch...), until dismissed or another succeeds. */
  readonly failure: Accessor<Failure | undefined>;
  readonly dismissFailure: () => void;
  /** Loads the list (and refreshes the patches already loaded). */
  readonly load: () => Promise<void>;
  readonly setBase: (base: DiffBase) => Promise<void>;
  /** Loads the patch of `path` unless it is loaded or loading. */
  readonly ensurePatch: (path: string) => Promise<void>;
  /** Asks for the patch of `path` again after it failed. */
  readonly retryPatch: (path: string) => Promise<void>;
  /** Feed of the thread: `git.changed` and `turn.finished` schedule a reload. */
  readonly handleEvent: (event: AdeEvent) => void;
  readonly toggleSeen: (path: string) => void;
  readonly clearChanged: (path: string) => void;
  /** `diff.discardFile`, then a reload. Resolves true when it worked. */
  readonly discard: (path: string) => Promise<boolean>;
  readonly addComment: (comment: Omit<DiffComment, "id" | "createdAt">) => void;
  readonly removeComment: (id: string) => void;
  /** Sends every comment as one message; the draft empties when the server took it. */
  readonly sendComments: (labels: CommentMessageLabels) => Promise<boolean>;
  /** Cancels the pending reload. Call on cleanup. */
  readonly dispose: () => void;
}

export interface DiffControllerOptions {
  readonly storage?: KeyValueStore | undefined;
  readonly debounceMs?: number;
  /** Clock and ids, for tests. */
  readonly now?: () => Date;
  readonly newId?: () => string;
}

/** Status, rename and counts: when any of them moves, the file changed. */
export const fileSignature = (file: DiffFile): string =>
  `${file.status}|${file.from ?? ""}|${file.additions}|${file.deletions}|${file.binary ? 1 : 0}`;

const seenKey = (threadId: string) => `${STORAGE_PREFIX}diff.seen.${threadId}`;
const commentsKey = (threadId: string) => `${STORAGE_PREFIX}diff.comments.${threadId}`;

function readJson<T>(
  storage: KeyValueStore | undefined,
  key: string,
  valid: (value: unknown) => value is T,
): T | undefined {
  const raw = readString(storage, key);
  if (raw === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    return valid(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isSeenMap = (value: unknown): value is Record<string, SeenMark> =>
  isRecord(value) && Object.values(value).every((mark) => isRecord(mark) && typeof mark.file === "string");

const isComments = (value: unknown): value is DiffComment[] =>
  Array.isArray(value) &&
  value.every(
    (item) =>
      isRecord(item) &&
      typeof item.id === "string" &&
      typeof item.path === "string" &&
      typeof item.text === "string" &&
      typeof item.excerpt === "string" &&
      typeof item.start === "number" &&
      typeof item.end === "number" &&
      (item.side === "new" || item.side === "old"),
  );

const isNotFound = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { _tag?: unknown })._tag === "NotFound";

const withoutPatch = (file: DiffFile): DiffFile => {
  const { patch: _patch, truncated: _truncated, ...rest } = file;
  return rest;
};

export function emptyDiffState(threadId: string): DiffState {
  return {
    threadId,
    status: "loading",
    base: "merge-base",
    baseRef: undefined,
    files: [],
    patches: {},
    seen: {},
    changed: {},
    comments: [],
    refreshing: false,
  };
}

/**
 * Creates the controller of `threadId`. Without an api (no server) it stays in `error`. Wire the
 * events with `handleEvent` and call `load` once (or on every reconnection).
 */
export function createDiffController(
  api: DiffApi | undefined,
  threadId: string,
  options: DiffControllerOptions = {},
): DiffController {
  const storage = options.storage;
  const debounceMs = options.debounceMs ?? RELOAD_DEBOUNCE_MS;
  const now = options.now ?? (() => new Date());
  let counter = 0;
  const newId = options.newId ?? (() => `c${Date.now().toString(36)}${(counter++).toString(36)}`);

  const initial = emptyDiffState(threadId);
  initial.seen = readJson(storage, seenKey(threadId), isSeenMap) ?? {};
  initial.comments = readJson(storage, commentsKey(threadId), isComments) ?? [];
  const [state, setState] = createStore<DiffState>(initial);
  const [failure, setFailure] = createSignal<Failure | undefined>(undefined);

  // Plain mirrors of what async code compares (never stale inside a batch).
  let base: DiffBase = "merge-base";
  let generation = 0;
  let loaded = false;
  let reviewHeadSha: string | undefined;
  let signatures = new Map<string, string>();
  const patchHashes = new Map<string, string>();
  const patchRequests = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const persistSeen = () => writeString(storage, seenKey(threadId), JSON.stringify(state.seen));
  const persistComments = () => writeString(storage, commentsKey(threadId), JSON.stringify(state.comments));

  const fetchPatch = async (path: string, gen: number): Promise<void> => {
    if (api === undefined) return;
    patchRequests.set(path, gen);
    try {
      const result = await api.get({ threadId, base, path });
      if (gen !== generation || patchRequests.get(path) !== gen) return;
      const file = result.files.find((candidate) => candidate.path === path);
      const patch = file?.patch;
      const hash = patch === undefined ? undefined : hashText(patch);
      if (hash !== undefined) patchHashes.set(path, hash);
      let seenChanged = false;
      setState((draft) => {
        draft.patches[path] = { status: "ready", patch, truncated: file?.truncated === true };
        const mark = draft.seen[path];
        if (mark !== undefined && hash !== undefined) {
          if (mark.patch === undefined) mark.patch = hash;
          else if (mark.patch !== hash) {
            delete draft.seen[path];
            seenChanged = true;
          }
        }
      });
      if (seenChanged) persistSeen();
    } catch (error) {
      if (gen !== generation || patchRequests.get(path) !== gen) return;
      setState((draft) => {
        const entry = draft.patches[path];
        // A patch already on screen stays; only a first load shows the error.
        if (entry === undefined || entry.status !== "ready")
          draft.patches[path] = { status: "error", patch: undefined, truncated: false };
      });
      setFailure(failureOf(error));
    } finally {
      if (patchRequests.get(path) === gen) patchRequests.delete(path);
    }
  };

  const load = async (): Promise<void> => {
    clearTimeout(timer);
    timer = undefined;
    if (api === undefined) {
      setState((draft) => {
        draft.status = "error";
      });
      return;
    }
    const gen = ++generation;
    const requested = base;
    setState((draft) => {
      if (draft.status === "ready") draft.refreshing = true;
      else draft.status = "loading";
    });
    let result: DiffSnapshot;
    try {
      result = await api.get({ threadId, base: requested });
    } catch (error) {
      if (gen !== generation) return;
      setState((draft) => {
        draft.refreshing = false;
        if (draft.status !== "ready") draft.status = isNotFound(error) ? "notFound" : "error";
      });
      if (state.status === "ready") setFailure(failureOf(error));
      return;
    }
    if (gen !== generation) return;

    reviewHeadSha = result.reviewHeadSha;
    const next = new Map(result.files.map((file) => [file.path, fileSignature(file)]));
    const wasLoaded = loaded;
    const previous = signatures;
    signatures = next;
    loaded = true;
    const refresh: string[] = [];
    let seenChanged = false;
    setState((draft) => {
      draft.status = "ready";
      draft.refreshing = false;
      draft.base = result.base;
      draft.baseRef = result.baseRef;
      draft.files = result.files.map(withoutPatch);
      for (const path of Object.keys(draft.patches)) {
        if (!next.has(path)) delete draft.patches[path];
        else refresh.push(path);
      }
      for (const [path, mark] of Object.entries(draft.seen)) {
        const signature = next.get(path);
        if (mark.reviewHeadSha !== reviewHeadSha || (signature !== undefined && signature !== mark.file)) {
          delete draft.seen[path];
          seenChanged = true;
        }
      }
      if (wasLoaded) {
        for (const [path, signature] of next) {
          if (previous.get(path) !== signature) draft.changed[path] = true;
        }
      }
      for (const path of Object.keys(draft.changed)) if (!next.has(path)) delete draft.changed[path];
    });
    if (seenChanged) persistSeen();
    await Promise.all(refresh.map((path) => fetchPatch(path, gen)));
  };

  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void load();
    }, debounceMs);
  };

  const ensurePatch = async (path: string): Promise<void> => {
    if (state.patches[path] !== undefined || patchRequests.has(path)) return;
    const file = state.files.find((candidate) => candidate.path === path);
    if (file === undefined) return;
    if (file.binary) {
      setState((draft) => {
        draft.patches[path] = { status: "ready", patch: undefined, truncated: false };
      });
      return;
    }
    setState((draft) => {
      draft.patches[path] = { status: "loading", patch: undefined, truncated: false };
    });
    await fetchPatch(path, generation);
  };

  return {
    state,
    failure,
    dismissFailure: () => setFailure(undefined),
    load,
    ensurePatch,
    retryPatch: async (path) => {
      if (state.patches[path]?.status !== "error") return;
      setState((draft) => {
        delete draft.patches[path];
      });
      await ensurePatch(path);
    },
    setBase: async (next) => {
      if (next === base) return;
      base = next;
      patchRequests.clear();
      setState((draft) => {
        draft.base = next;
        draft.patches = {};
        draft.changed = {};
      });
      loaded = false;
      signatures = new Map();
      await load();
    },
    handleEvent: (event) => {
      if (event.type !== "git.changed" && event.type !== "turn.finished") return;
      const payload = event.payload;
      if (!isRecord(payload) || payload.threadId !== threadId) return;
      schedule();
    },
    toggleSeen: (path) => {
      const file = state.files.find((candidate) => candidate.path === path);
      if (file === undefined) return;
      setState((draft) => {
        if (draft.seen[path] !== undefined) delete draft.seen[path];
        else
          draft.seen[path] = {
            file: fileSignature(file),
            patch: patchHashes.get(path),
            ...(reviewHeadSha ? { reviewHeadSha } : {}),
          };
      });
      persistSeen();
    },
    clearChanged: (path) => {
      if (state.changed[path] === undefined) return;
      setState((draft) => {
        delete draft.changed[path];
      });
    },
    discard: async (path) => {
      const file = state.files.find((candidate) => candidate.path === path);
      if (api === undefined || file === undefined) return false;
      try {
        await api.discard(file.from === undefined ? { threadId, path } : { threadId, path, from: file.from });
        setFailure(undefined);
      } catch (error) {
        setFailure(failureOf(error));
        return false;
      }
      await load();
      return true;
    },
    addComment: (comment) => {
      setState((draft) => {
        draft.comments.push({ ...comment, id: newId(), createdAt: now().toISOString() });
      });
      persistComments();
    },
    removeComment: (id) => {
      setState((draft) => {
        draft.comments = draft.comments.filter((comment) => comment.id !== id);
      });
      persistComments();
    },
    sendComments: async (labels) => {
      if (api === undefined || state.comments.length === 0) return false;
      const sent = state.comments.map((comment) => comment.id);
      try {
        await api.send(threadId, formatCommentsMessage(state.comments, labels));
        setFailure(undefined);
      } catch (error) {
        setFailure(failureOf(error));
        return false;
      }
      setState((draft) => {
        draft.comments = draft.comments.filter((comment) => !sent.includes(comment.id));
      });
      persistComments();
      return true;
    },
    dispose: () => {
      clearTimeout(timer);
      timer = undefined;
      generation++;
    },
  };
}
