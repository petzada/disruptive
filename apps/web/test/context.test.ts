import { describe, expect, test } from "bun:test";
import type { AdeEvent, DiffFile, DiffResult, PrStatus, Thread, ThreadDetail } from "@disruptive/contracts";
import { createI18n } from "@disruptive/i18n";

import { createNotifier, type SystemNotice } from "../src/lib/context/notify.ts";
import {
  applyContextEvent,
  applyContextSnapshot,
  capOutput,
  ciOf,
  emptyContextState,
  prView,
  threadIdOfPath,
} from "../src/lib/context/state.ts";
import {
  type ContextApi,
  changedFilesCount,
  createContextController,
  createReloadScheduler,
  filesGoneWithArchive,
  followChangedFiles,
  reloadsChangedFiles,
} from "../src/lib/context/store.ts";
import { createDiffController, type DiffApi } from "../src/lib/diff/store.ts";

const THREAD_ID = "t1";
const AT = "2026-12-12T10:00:00.000Z";

const thread = (over: Partial<Thread> = {}): Thread => ({
  id: THREAD_ID,
  projectId: "p1",
  title: "Corrigir o imposto",
  slug: "corrigir-imposto",
  status: "idle",
  workspace: {
    kind: "worktree",
    path: "C:/wt/corrigir-imposto",
    branch: "dsr/corrigir-imposto",
    baseRef: "origin/main",
  },
  provider: "claude",
  model: "default",
  permissionMode: "auto",
  createdAt: AT,
  updatedAt: AT,
  ...over,
});

const prStatus = (over: Partial<PrStatus> = {}): PrStatus => ({
  number: 7,
  url: "https://github.com/o/r/pull/7",
  state: "open",
  draft: false,
  mergeable: true,
  headSha: "abc",
  checks: "failing",
  checkList: [{ name: "check", status: "failed", kind: "checkRun" }],
  reviews: [],
  pendingComments: [],
  pendingReviews: [],
  canFix: true,
  checkedAt: AT,
  ...over,
});

const detail = (over: Partial<Thread> = {}, setupOutput?: string): ThreadDetail => ({
  thread: thread(over),
  messages: [],
  queue: [],
  approvals: [],
  ...(setupOutput === undefined ? {} : { setupOutput }),
});

const event = (type: string, payload: unknown, seq: number | null = null): AdeEvent => ({ seq, at: AT, type, payload });

const PR_SUMMARY = { number: 7, url: "https://github.com/o/r/pull/7", state: "open", checks: "failing" } as const;

/** In-memory server: every call is recorded; `fail` makes the next call of an rpc throw. */
function fakeApi(initial: ThreadDetail) {
  let current = initial;
  let pr = prStatus();
  const calls: Array<{ rpc: string; payload: unknown }> = [];
  const failures = new Map<string, unknown>();
  const maybeFail = (rpc: string) => {
    const error = failures.get(rpc);
    if (error !== undefined) {
      failures.delete(rpc);
      throw error;
    }
  };
  const api: ContextApi = {
    get: async (id) => {
      calls.push({ rpc: "thread.get", payload: { id } });
      maybeFail("thread.get");
      return current;
    },
    prStatus: async (threadId) => {
      calls.push({ rpc: "pr.status", payload: { threadId } });
      maybeFail("pr.status");
      return pr;
    },
    fixFailures: async (threadId) => {
      calls.push({ rpc: "pr.fixFailures", payload: { threadId } });
      maybeFail("pr.fixFailures");
      return { sent: true };
    },
    rerunSetup: async (id) => {
      calls.push({ rpc: "thread.rerunSetup", payload: { id } });
      return current.thread;
    },
    skipSetup: async (id) => {
      calls.push({ rpc: "thread.skipSetup", payload: { id } });
      return current.thread;
    },
    archive: async (payload) => {
      calls.push({ rpc: "thread.archive", payload });
      maybeFail("thread.archive");
    },
    keepWorktree: async (id) => {
      calls.push({ rpc: "thread.keepWorktree", payload: { id } });
      return { ...current.thread, cleanup: "kept" };
    },
    compact: async (threadId) => {
      calls.push({ rpc: "thread.compact", payload: { threadId } });
      maybeFail("thread.compact");
    },
  };
  return {
    api,
    calls,
    of: (rpc: string) => calls.filter((call) => call.rpc === rpc),
    fail: (rpc: string, error: unknown) => failures.set(rpc, error),
    setDetail: (next: ThreadDetail) => {
      current = next;
    },
    setPr: (next: PrStatus) => {
      pr = next;
    },
  };
}

describe("context state", () => {
  test("pr.updated and thread.updated of the thread are applied; other threads are not", () => {
    const state = emptyContextState(THREAD_ID);
    applyContextSnapshot(state, detail({ pr: PR_SUMMARY }, "instalando\n"));
    expect(state.status).toBe("ready");
    expect(state.setupOutput).toBe("instalando\n");

    expect(applyContextEvent(state, event("pr.updated", { threadId: "other", pr: prStatus({ number: 9 }) }))).toBe(
      false,
    );
    expect(state.pr).toBeUndefined();

    expect(
      applyContextEvent(state, event("pr.updated", { threadId: THREAD_ID, pr: prStatus({ checks: "passing" }) })),
    ).toBe(true);
    expect(state.pr?.checks).toBe("passing");
    expect(state.prLoad).toBe("ready");

    const updated = thread({
      pr: { ...PR_SUMMARY, checks: "passing" },
      contextUsage: { usedTokens: 10, windowTokens: 100 },
    });
    expect(applyContextEvent(state, event("thread.updated", { thread: updated }, 5))).toBe(true);
    expect(state.thread?.contextUsage?.usedTokens).toBe(10);
    // Not a type the tab follows.
    expect(applyContextEvent(state, event("message.delta", { threadId: THREAD_ID }))).toBe(false);
  });

  test("a PR with another number drops the old status", () => {
    const state = emptyContextState(THREAD_ID);
    applyContextSnapshot(state, detail({ pr: PR_SUMMARY }));
    applyContextEvent(state, event("pr.updated", { threadId: THREAD_ID, pr: prStatus() }));
    applyContextEvent(state, event("thread.updated", { thread: thread({ pr: { ...PR_SUMMARY, number: 8 } }) }));
    expect(state.pr).toBeUndefined();
    expect(state.prLoad).toBe("idle");
    expect(prView(state.thread, state.pr)?.number).toBe(8);
  });

  test("the setup output streams, is capped, and starts over when the setup runs again", () => {
    const setup = { status: "running", kind: "install", command: "bun install", startedAt: AT } as const;
    const state = emptyContextState(THREAD_ID);
    applyContextSnapshot(state, detail({ setup }, "a"));
    applyContextEvent(state, event("thread.setupOutput", { threadId: THREAD_ID, data: "b" }));
    expect(state.setupOutput).toBe("ab");
    applyContextEvent(state, event("thread.updated", { thread: thread({ setup: { ...setup, status: "failed" } }) }));
    expect(state.setupOutput).toBe("ab");
    applyContextEvent(
      state,
      event("thread.updated", { thread: thread({ setup: { ...setup, startedAt: "2026-12-12T10:05:00.000Z" } }) }),
    );
    expect(state.setupOutput).toBe("");
    expect(capOutput("abcdef", 3)).toBe("def");
  });

  test("CI of the chip: nothing without checks or once the PR is closed", () => {
    expect(ciOf(undefined)).toBeUndefined();
    expect(ciOf({ checks: "none", state: "open" })).toBeUndefined();
    expect(ciOf({ checks: "failing", state: "open" })).toBe("failing");
    expect(ciOf({ checks: "passing", state: "merged" })).toBeUndefined();
  });

  test("the thread id comes from the route", () => {
    expect(threadIdOfPath("/thread/abc")).toBe("abc");
    expect(threadIdOfPath("/thread/a%20b")).toBe("a b");
    expect(threadIdOfPath("/new/p1")).toBeUndefined();
    expect(threadIdOfPath("/")).toBeUndefined();
  });
});

describe("context controller", () => {
  test("loads the thread, then pr.status when it has a PR", async () => {
    const server = fakeApi(detail({ pr: PR_SUMMARY }));
    const controller = createContextController(server.api, THREAD_ID);
    expect(controller.state.status).toBe("loading");
    await controller.load();
    await Promise.resolve();
    expect(controller.state.status).toBe("ready");
    expect(server.of("pr.status")).toEqual([{ rpc: "pr.status", payload: { threadId: THREAD_ID } }]);
    expect(controller.state.pr?.number).toBe(7);
  });

  test("no PR, no pr.status; a PR that appears through thread.updated is read once", async () => {
    const server = fakeApi(detail());
    const controller = createContextController(server.api, THREAD_ID);
    await controller.load();
    expect(server.of("pr.status")).toHaveLength(0);
    controller.handleEvent(event("thread.updated", { thread: thread({ pr: PR_SUMMARY }) }));
    controller.handleEvent(event("thread.updated", { thread: thread({ pr: PR_SUMMARY, title: "outro" }) }));
    await Promise.resolve();
    await Promise.resolve();
    expect(server.of("pr.status")).toHaveLength(1);
    expect(controller.state.pr?.number).toBe(7);
  });

  test("a failed pr.status is shown and can be asked again", async () => {
    const server = fakeApi(detail({ pr: PR_SUMMARY }));
    server.fail("pr.status", { _tag: "GitHubAuthMissing" });
    const controller = createContextController(server.api, THREAD_ID);
    await controller.load();
    await Promise.resolve();
    expect(controller.state.prLoad).toBe("error");
    expect(controller.state.prFailure?.key).toBe("errors.GitHubAuthMissing");
    await controller.loadPr();
    expect(controller.state.prLoad).toBe("ready");
  });

  test("Corrigir calls pr.fixFailures for the thread", async () => {
    const server = fakeApi(detail({ pr: PR_SUMMARY }));
    const controller = createContextController(server.api, THREAD_ID);
    await controller.load();
    expect(await controller.fixFailures()).toBe(true);
    expect(server.of("pr.fixFailures")).toEqual([{ rpc: "pr.fixFailures", payload: { threadId: THREAD_ID } }]);
    expect(controller.fixResult()).toBe("sent");
    expect(controller.pending()).toBeUndefined();

    server.fail("pr.fixFailures", { _tag: "Busy" });
    expect(await controller.fixFailures()).toBe(false);
    expect(controller.failure()?.key).toBe("errors.Busy");
  });

  test("archiving a dirty worktree asks for confirmation, then sends again with force", async () => {
    const server = fakeApi(detail());
    const controller = createContextController(server.api, THREAD_ID);
    await controller.load();
    server.fail("thread.archive", { _tag: "WorktreeDirty" });
    expect(await controller.archive({ removeWorktree: true })).toBe("dirty");
    // Not an error to show: the dialog "Remover mesmo assim" takes over.
    expect(controller.failure()).toBeUndefined();
    expect(await controller.archive({ removeWorktree: true, force: true })).toBe("archived");
    expect(server.of("thread.archive").map((call) => call.payload)).toEqual([
      { id: THREAD_ID, removeWorktree: true },
      { id: THREAD_ID, removeWorktree: true, force: true },
    ]);
  });

  test("another archive failure is shown", async () => {
    const server = fakeApi(detail());
    const controller = createContextController(server.api, THREAD_ID);
    server.fail("thread.archive", { _tag: "GitError", stderr: "boom" });
    expect(await controller.archive({ removeWorktree: false })).toBe("failed");
    expect(controller.failure()?.key).toBe("errors.GitError");
  });

  test("Manter takes the thread the server returns", async () => {
    const server = fakeApi(detail({ cleanup: "notified", pr: { ...PR_SUMMARY, state: "merged" } }));
    const controller = createContextController(server.api, THREAD_ID);
    await controller.load();
    expect(await controller.keepWorktree()).toBe(true);
    expect(controller.state.thread?.cleanup).toBe("kept");
  });

  test("Compactar agora calls thread.compact; the state follows the compaction events", async () => {
    const server = fakeApi(detail());
    const controller = createContextController(server.api, THREAD_ID);
    await controller.load();
    expect(controller.state.compacting).toBe(false);
    expect(await controller.compact()).toBe(true);
    expect(server.of("thread.compact")).toEqual([{ rpc: "thread.compact", payload: { threadId: THREAD_ID } }]);
    controller.handleEvent(event("thread.compacting", { threadId: THREAD_ID, trigger: "manual" }));
    expect(controller.state.compacting).toBe(true);
    controller.handleEvent(event("thread.compactFailed", { threadId: THREAD_ID, message: "x" }));
    expect(controller.state.compacting).toBe(false);

    server.fail("thread.compact", { _tag: "Busy" });
    expect(await controller.compact()).toBe(false);
    expect(controller.failure()?.key).toBe("errors.Busy");
  });

  test("without a server it stays in error", async () => {
    const controller = createContextController(undefined, THREAD_ID);
    await controller.load();
    expect(controller.state.status).toBe("error");
  });
});

describe("changed files of the Context tab", () => {
  const event = (type: string, payload: unknown): AdeEvent => ({ seq: 1, at: AT, type, payload }) as AdeEvent;

  test("archiving, any thread.updated and git.changed of the thread reload the list; others do not", () => {
    expect(reloadsChangedFiles(event("thread.archived", { thread: thread({ status: "archived" }) }), THREAD_ID)).toBe(
      true,
    );
    expect(reloadsChangedFiles(event("thread.updated", { thread: thread() }), THREAD_ID)).toBe(true);
    expect(reloadsChangedFiles(event("git.changed", { threadId: THREAD_ID }), THREAD_ID)).toBe(true);
    expect(reloadsChangedFiles(event("thread.updated", { thread: thread({ id: "t2" }) }), THREAD_ID)).toBe(false);
    expect(reloadsChangedFiles(event("git.changed", { threadId: "t2" }), THREAD_ID)).toBe(false);
    expect(reloadsChangedFiles(event("message.added", { threadId: THREAD_ID }), THREAD_ID)).toBe(false);
    expect(reloadsChangedFiles(event("thread.updated", null), THREAD_ID)).toBe(false);
  });

  test("a burst of events reloads once, after the debounce", async () => {
    let loads = 0;
    const scheduler = createReloadScheduler(() => loads++, 5);
    scheduler.schedule();
    scheduler.schedule();
    scheduler.schedule();
    expect(loads).toBe(0);
    await new Promise((done) => setTimeout(done, 20));
    expect(loads).toBe(1);
    scheduler.schedule();
    scheduler.dispose();
    await new Promise((done) => setTimeout(done, 20));
    expect(loads).toBe(1);
  });
});

describe("changed files count (Context tab and the header's Revisar)", () => {
  const files: DiffFile[] = [
    { path: "a.ts", status: "M", additions: 1, deletions: 1, binary: false },
    { path: "b.ts", status: "A", additions: 2, deletions: 0, binary: false },
  ];
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

  /** `diff.get` answers the list until the worktree is removed, then fails like the server does. */
  const setup = () => {
    let worktree = true;
    const api: DiffApi = {
      get: async (payload) => {
        if (!worktree) throw { _tag: "GitError", message: "worktree removida" };
        return { base: payload.base, baseSha: "abc", files } as DiffResult;
      },
      discard: async () => {},
      send: async () => {},
    };
    const diff = createDiffController(api, THREAD_ID);
    const feed = followChangedFiles(diff, THREAD_ID, 5);
    return {
      diff,
      feed,
      removeWorktree: () => {
        worktree = false;
      },
    };
  };

  test("archiving the thread with its worktree removed makes the count go away", async () => {
    const { diff, feed, removeWorktree } = setup();
    await diff.load();
    await wait(0);
    expect(changedFilesCount(diff, feed.archived())).toBe(2);

    removeWorktree();
    feed.handleEvent(event("thread.archived", { thread: thread({ status: "archived" }) }));
    await wait(30);
    expect(feed.archived()).toBe(true);
    expect(filesGoneWithArchive(diff, feed.archived())).toBe(true);
    expect(changedFilesCount(diff, feed.archived())).toBe(0);
    feed.dispose();
    diff.dispose();
  });

  test("archiving and keeping the worktree keeps the count", async () => {
    const { diff, feed } = setup();
    await diff.load();
    feed.handleEvent(event("thread.archived", { thread: thread({ status: "archived" }) }));
    await wait(30);
    expect(feed.archived()).toBe(true);
    expect(changedFilesCount(diff, feed.archived())).toBe(2);
    feed.dispose();
    diff.dispose();
  });

  test("a failed read of a thread that is not archived keeps the count", async () => {
    const { diff, feed, removeWorktree } = setup();
    await diff.load();
    removeWorktree();
    feed.handleEvent(event("git.changed", { threadId: THREAD_ID }));
    await wait(30);
    expect(feed.archived()).toBe(false);
    expect(changedFilesCount(diff, feed.archived())).toBe(2);
    feed.dispose();
    diff.dispose();
  });
});

describe("system notifications", () => {
  const i18n = createI18n({ locale: "pt-BR" });
  const setup = (focused: boolean) => {
    const shown: SystemNotice[] = [];
    let hasFocus = focused;
    const notifier = createNotifier({
      t: i18n.t,
      focused: () => hasFocus,
      show: (notice) => shown.push(notice),
      threadTitle: (id) => (id === THREAD_ID ? "Corrigir o imposto" : undefined),
    });
    return { notifier, shown, focus: (value: boolean) => (hasFocus = value) };
  };
  const failed = event("pr.updated", {
    threadId: THREAD_ID,
    pr: prStatus(),
    notify: { reasons: ["ciFailed", "review"], failedChecks: ["lint", "test"], reviewers: ["ana"] },
  });

  test("only with the window out of focus", () => {
    const { notifier, shown, focus } = setup(true);
    expect(notifier.handleEvent(failed)).toEqual([]);
    expect(shown).toHaveLength(0);
    focus(false);
    notifier.handleEvent(failed);
    expect(shown.map((notice) => notice.title)).toEqual(["CI falhou na PR #7", "Novo review na PR #7"]);
    expect(shown[0]?.body).toBe("Corrigir o imposto: lint, test falharam.");
    expect(shown[1]?.body).toBe("Corrigir o imposto: review de ana.");
  });

  test("a pr.updated without notify, or another event, shows nothing", () => {
    const { notifier, shown } = setup(false);
    notifier.handleEvent(event("pr.updated", { threadId: THREAD_ID, pr: prStatus() }));
    notifier.handleEvent(event("thread.updated", { thread: thread() }));
    expect(shown).toHaveLength(0);
  });

  test("the server's notification with a known key is translated; unknown keys are ignored", () => {
    const { notifier, shown } = setup(false);
    notifier.handleEvent(
      event("notification", {
        level: "warning",
        titleKey: "notifications.prMergedWithChanges.title",
        bodyKey: "notifications.prMergedWithChanges.body",
        vars: { title: "Corrigir o imposto", files: 1, commits: 0 },
        threadId: THREAD_ID,
      }),
    );
    notifier.handleEvent(event("notification", { titleKey: "x.y", bodyKey: "x.z", vars: {} }));
    expect(shown).toHaveLength(1);
    expect(shown[0]?.title).toBe("PR mergeada; há mudanças locais");
    expect(shown[0]?.threadId).toBe(THREAD_ID);
  });
});
