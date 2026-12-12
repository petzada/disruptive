/**
 * The Context tab of one thread in Solid: `thread.get` (thread and setup output), `pr.status` when
 * the thread has a PR, kept current by the feed (`thread.updated`, `thread.setupOutput`,
 * `pr.updated`), and the actions of the tab:
 * - "Corrigir" (`pr.fixFailures`): the failures and the reviews go to the agent through the queue;
 * - "Tentar de novo" / "Continuar mesmo assim" of a failed setup (`thread.rerunSetup`/`skipSetup`);
 * - "Arquivar" (`thread.archive`): with uncommitted changes the server answers `WorktreeDirty` and
 *   the UI confirms "Remover mesmo assim", which sends the same call again with `force`;
 * - "Manter" of the card "PR mergeada com mudanças locais" (`thread.keepWorktree`);
 * - "Compactar agora" (`thread.compact`): the state follows `thread.compacting`/`compacted`/`compactFailed`.
 *
 * Wire the feed with `handleEvent` and call `load` once (and on every reconnection).
 */
import type { AdeEvent, PrStatus, Thread, ThreadDetail } from "@disruptive/contracts";
import type { AdeClient } from "@disruptive/contracts/client";
import { type Accessor, createSignal, createStore, type Store } from "solid-js";

import type { DiffController } from "../diff/store.ts";
import { type Failure, failureOf } from "../projects/store.ts";
import { applyContextEvent, applyContextSnapshot, type ContextState, emptyContextState } from "./state.ts";

/** What the tab needs from the server. `adeContextApi` binds it to the ade client. */
export interface ContextApi {
  readonly get: (threadId: string) => Promise<ThreadDetail>;
  readonly prStatus: (threadId: string) => Promise<PrStatus>;
  readonly fixFailures: (threadId: string) => Promise<{ readonly sent: boolean }>;
  readonly rerunSetup: (threadId: string) => Promise<Thread>;
  readonly skipSetup: (threadId: string) => Promise<Thread>;
  readonly archive: (payload: { id: string; removeWorktree: boolean; force?: boolean }) => Promise<void>;
  readonly keepWorktree: (threadId: string) => Promise<Thread>;
  readonly compact: (threadId: string) => Promise<void>;
}

export function adeContextApi(client: Pick<AdeClient, "run">): ContextApi {
  return {
    get: (id) => client.run((rpc) => rpc["thread.get"]({ id })),
    prStatus: (threadId) => client.run((rpc) => rpc["pr.status"]({ threadId })),
    fixFailures: (threadId) => client.run((rpc) => rpc["pr.fixFailures"]({ threadId })),
    rerunSetup: (id) => client.run((rpc) => rpc["thread.rerunSetup"]({ id })),
    skipSetup: (id) => client.run((rpc) => rpc["thread.skipSetup"]({ id })),
    archive: async (payload) => {
      await client.run((rpc) => rpc["thread.archive"](payload));
    },
    keepWorktree: (id) => client.run((rpc) => rpc["thread.keepWorktree"]({ id })),
    compact: async (threadId) => {
      await client.run((rpc) => rpc["thread.compact"]({ threadId }));
    },
  };
}

/** Wait after the last event before the changed files are read again (events come in bursts). */
export const FILES_RELOAD_DEBOUNCE_MS = 250;

/**
 * Whether `event` makes the Context tab read the files the thread changed again (`diff.get`): any
 * `thread.updated`/`thread.archived` of the thread (archiving, reopening, a merge cleanup move or
 * remove the worktree) and any `git.changed` of its worktree.
 */
export function reloadsChangedFiles(event: AdeEvent, threadId: string): boolean {
  const payload = event.payload as { readonly threadId?: unknown; readonly thread?: { readonly id?: unknown } } | null;
  if (typeof payload !== "object" || payload === null) return false;
  switch (event.type) {
    case "git.changed":
      return payload.threadId === threadId;
    case "thread.updated":
    case "thread.archived":
      return typeof payload.thread === "object" && payload.thread !== null && payload.thread.id === threadId;
    default:
      return false;
  }
}

export interface ReloadScheduler {
  /** Runs `load` after the debounce (a new call restarts the wait). */
  readonly schedule: () => void;
  readonly dispose: () => void;
}

/** Debounces `load`. Call `dispose` on cleanup. */
export function createReloadScheduler(
  load: () => void,
  debounceMs: number = FILES_RELOAD_DEBOUNCE_MS,
): ReloadScheduler {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    schedule: () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        load();
      }, debounceMs);
    },
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}

/**
 * The feed of the files a thread changed, shared by the Context tab and "Revisar (N arquivos)" in the
 * thread header: `reloadsChangedFiles` events reload the list after the debounce; the rest go to the
 * diff controller. `archived` follows `thread.archived`/`thread.updated` of the thread.
 */
export interface ChangedFilesFollower {
  readonly handleEvent: (event: AdeEvent) => void;
  /** The feed said the thread is archived (false until an event says so). */
  readonly archived: Accessor<boolean>;
  readonly dispose: () => void;
}

export function followChangedFiles(
  files: Pick<DiffController, "load" | "handleEvent">,
  threadId: string,
  debounceMs: number = FILES_RELOAD_DEBOUNCE_MS,
): ChangedFilesFollower {
  const reload = createReloadScheduler(() => void files.load(), debounceMs);
  const [archived, setArchived] = createSignal(false);
  return {
    archived,
    handleEvent: (event) => {
      if (!reloadsChangedFiles(event, threadId)) {
        files.handleEvent(event);
        return;
      }
      if (event.type === "thread.archived") setArchived(true);
      else if (event.type === "thread.updated") {
        const thread = (event.payload as { thread?: Pick<Thread, "status"> } | null)?.thread;
        setArchived(thread?.status === "archived");
      }
      reload.schedule();
    },
    dispose: reload.dispose,
  };
}

/** The thread is archived and its changed files can no longer be read: the worktree went with it. */
export function filesGoneWithArchive(files: Pick<DiffController, "state" | "failure">, archived: boolean): boolean {
  if (!archived) return false;
  const status = files.state.status;
  return status === "error" || status === "notFound" || files.failure() !== undefined;
}

/** How many changed files to show: none once they went with the archive (never the old count). */
export function changedFilesCount(files: Pick<DiffController, "state" | "failure">, archived: boolean): number {
  return filesGoneWithArchive(files, archived) ? 0 : files.state.files.length;
}

/** An action of the tab that is running (its button shows the spinner; the others wait). */
export type ContextAction = "fix" | "rerunSetup" | "skipSetup" | "archive" | "keep" | "compact";

/**
 * How an archive ended: done, `dirty` (the worktree has changes: confirm "Remover mesmo assim" and
 * call again with `force`), or failed (the failure is in `failure()`).
 */
export type ArchiveOutcome = "archived" | "dirty" | "failed";

export interface ContextController {
  readonly state: Store<ContextState>;
  /** Last action that failed, until dismissed or another action succeeds. */
  readonly failure: Accessor<Failure | undefined>;
  readonly dismissFailure: () => void;
  /** The action running now, if any. */
  readonly pending: Accessor<ContextAction | undefined>;
  /** "Corrigir" sent something (`sent: true`) or found nothing to send (`sent: false`), until the next action. */
  readonly fixResult: Accessor<"sent" | "nothing" | undefined>;
  /** Loads `thread.get`, then `pr.status` when the thread has a PR. */
  readonly load: () => Promise<void>;
  /** Asks `pr.status` again ("Tentar de novo" of the PR section). */
  readonly loadPr: () => Promise<void>;
  readonly handleEvent: (event: AdeEvent) => void;
  readonly fixFailures: () => Promise<boolean>;
  readonly rerunSetup: () => Promise<boolean>;
  readonly skipSetup: () => Promise<boolean>;
  readonly archive: (options: { removeWorktree: boolean; force?: boolean }) => Promise<ArchiveOutcome>;
  readonly keepWorktree: () => Promise<boolean>;
  /** "Compactar agora". Resolves true when the server took it (it runs after the turn, if one runs). */
  readonly compact: () => Promise<boolean>;
}

const tagOf = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && typeof (error as { _tag?: unknown })._tag === "string"
    ? (error as { _tag: string })._tag
    : undefined;

/** Creates the controller of `threadId`. Without an api (no server) it stays in `error`. */
export function createContextController(api: ContextApi | undefined, threadId: string): ContextController {
  const [state, setState] = createStore<ContextState>(emptyContextState(threadId));
  const [failure, setFailure] = createSignal<Failure | undefined>(undefined);
  const [pending, setPending] = createSignal<ContextAction | undefined>(undefined);
  const [fixResult, setFixResult] = createSignal<"sent" | "nothing" | undefined>(undefined);
  // Plain mirrors (a store write is seen by reads only after it flushes): the PR of the thread, the
  // PR asked last, and a counter that drops stale answers.
  let prNumber: number | undefined;
  let prAsked: number | undefined;
  let prGeneration = 0;
  let running: ContextAction | undefined;
  const begin = (action: ContextAction): boolean => {
    if (running !== undefined) return false;
    running = action;
    setPending(action);
    setFixResult(undefined);
    return true;
  };
  const end = () => {
    running = undefined;
    setPending(undefined);
  };

  const loadPr = async (): Promise<void> => {
    const number = prNumber;
    if (api === undefined || number === undefined) return;
    prAsked = number;
    const generation = ++prGeneration;
    setState((draft) => {
      draft.prLoad = "loading";
      draft.prFailure = undefined;
    });
    try {
      const pr = await api.prStatus(threadId);
      if (generation !== prGeneration) return;
      setState((draft) => {
        draft.pr = pr;
        draft.prLoad = "ready";
      });
    } catch (error) {
      if (generation !== prGeneration) return;
      setState((draft) => {
        draft.prLoad = "error";
        draft.prFailure = failureOf(error);
      });
    }
  };

  /** A PR that appeared (or changed number) since the last `pr.status`: ask for its details. */
  const followPr = (thread: Pick<Thread, "pr"> | undefined) => {
    prNumber = thread?.pr?.number;
    if (prNumber !== undefined && prNumber !== prAsked) void loadPr();
  };

  const load = async (): Promise<void> => {
    if (api === undefined) {
      setState((draft) => {
        draft.status = "error";
      });
      return;
    }
    let detail: ThreadDetail;
    try {
      detail = await api.get(threadId);
      setState((draft) => applyContextSnapshot(draft, detail));
    } catch (error) {
      setState((draft) => {
        if (draft.status !== "ready") draft.status = tagOf(error) === "NotFound" ? "notFound" : "error";
      });
      return;
    }
    // Every (re)load reads the PR again: `pr.updated` sent while offline is not replayed.
    prAsked = undefined;
    followPr(detail.thread);
  };

  const handleEvent = (event: AdeEvent): void => {
    setState((draft) => {
      applyContextEvent(draft, event);
    });
    if (event.type !== "thread.updated" && event.type !== "thread.created") return;
    const thread = (event.payload as { thread?: Thread } | null)?.thread;
    if (thread?.id === threadId) followPr(thread);
  };

  /** Runs one action at a time; a failure goes to `failure()` (and the result is undefined). */
  const run = async <A>(action: ContextAction, call: (api: ContextApi) => Promise<A>): Promise<A | undefined> => {
    if (api === undefined) {
      setFailure({ key: "errors.unknown", vars: {} });
      return undefined;
    }
    if (!begin(action)) return undefined;
    try {
      const value = await call(api);
      setFailure(undefined);
      return value;
    } catch (error) {
      setFailure(failureOf(error));
      return undefined;
    } finally {
      end();
    }
  };

  const takeThread = (thread: Thread | undefined): boolean => {
    if (thread === undefined) return false;
    setState((draft) => {
      applyContextEvent(draft, { seq: null, at: thread.updatedAt, type: "thread.updated", payload: { thread } });
    });
    return true;
  };

  return {
    state,
    failure,
    dismissFailure: () => setFailure(undefined),
    pending,
    fixResult,
    load,
    loadPr,
    handleEvent,
    fixFailures: async () => {
      const result = await run("fix", (server) => server.fixFailures(threadId));
      if (result === undefined) return false;
      setFixResult(result.sent ? "sent" : "nothing");
      return result.sent;
    },
    rerunSetup: async () => takeThread(await run("rerunSetup", (server) => server.rerunSetup(threadId))),
    skipSetup: async () => takeThread(await run("skipSetup", (server) => server.skipSetup(threadId))),
    keepWorktree: async () => takeThread(await run("keep", (server) => server.keepWorktree(threadId))),
    compact: async () => {
      const done = await run("compact", async (server) => {
        await server.compact(threadId);
        return true;
      });
      return done === true;
    },
    archive: async (options) => {
      if (api === undefined) {
        setFailure({ key: "errors.unknown", vars: {} });
        return "failed";
      }
      if (!begin("archive")) return "failed";
      try {
        await api.archive({
          id: threadId,
          removeWorktree: options.removeWorktree,
          ...(options.force === true ? { force: true } : {}),
        });
        setFailure(undefined);
        return "archived";
      } catch (error) {
        // Not a failure to show: the UI asks "Remover mesmo assim" and calls again with `force`.
        if (tagOf(error) === "WorktreeDirty" && options.force !== true) {
          setFailure(undefined);
          return "dirty";
        }
        setFailure(failureOf(error));
        return "failed";
      } finally {
        end();
      }
    },
  };
}
