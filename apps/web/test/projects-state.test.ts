import { describe, expect, test } from "bun:test";

import type { AdeEvent, Project, Thread } from "@disruptive/contracts";

import {
  applyEvent,
  applySnapshot,
  emptyProjectsState,
  orderProjects,
  type ProjectsState,
  runningCount,
  searchProjects,
  threadsView,
} from "../src/lib/projects/state.ts";

const project = (id: string, over: Partial<Project> = {}): Project => ({
  id,
  name: id,
  path: `C:\\dev\\${id}`,
  defaultBranch: "main",
  pinned: false,
  collapsed: false,
  permissionModeDefault: "auto",
  lastActivityAt: "2026-12-01T10:00:00.000Z",
  createdAt: "2026-11-01T10:00:00.000Z",
  ...over,
});

const thread = (id: string, projectId: string, over: Partial<Thread> = {}): Thread => ({
  id,
  projectId,
  title: id,
  slug: id,
  status: "idle",
  workspace: { kind: "folder", path: "C:\\dev" },
  provider: "claude",
  model: "default",
  permissionMode: "auto",
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  ...over,
});

let seq = 0;
const event = (type: string, payload: unknown, durable = true): AdeEvent => ({
  seq: durable ? ++seq : null,
  at: "2026-12-12T10:00:00.000Z",
  type,
  payload,
});

const loaded = (projects: Project[], threads: Record<string, Thread[]> = {}): ProjectsState => {
  const state = emptyProjectsState();
  applySnapshot(state, projects, threads);
  return state;
};

describe("projects state: snapshot", () => {
  test("keeps the server order of pinned projects, sorts threads by updatedAt and drops archived ones", () => {
    const state = loaded([project("b", { pinned: true }), project("a", { pinned: true }), project("c")], {
      c: [
        thread("old", "c", { updatedAt: "2026-12-01T00:00:00.000Z" }),
        thread("new", "c", { updatedAt: "2026-12-03T00:00:00.000Z" }),
        thread("gone", "c", { status: "archived" }),
      ],
    });
    expect(state.status).toBe("ready");
    expect(state.pinnedOrder).toEqual(["b", "a"]);
    expect(state.threads.c?.map((t) => t.id)).toEqual(["new", "old"]);
    expect(state.threads.a).toEqual([]);
  });
});

describe("projects state: events", () => {
  test("project.added, project.updated and project.removed", () => {
    const state = loaded([project("a")]);
    expect(applyEvent(state, event("project.added", { project: project("b") }))).toBe(true);
    expect(Object.keys(state.projects).sort()).toEqual(["a", "b"]);
    expect(state.threads.b).toEqual([]);

    applyEvent(state, event("project.updated", { project: project("a", { name: "Loja" }) }));
    expect(state.projects.a?.name).toBe("Loja");

    applyEvent(state, event("project.removed", { id: "a" }));
    expect(state.projects.a).toBeUndefined();
    expect(state.threads.a).toBeUndefined();
  });

  test("pinning appends to the pinned order; unpinning takes the project out of it", () => {
    const state = loaded([project("a", { pinned: true }), project("b"), project("c")]);
    applyEvent(state, event("project.updated", { project: project("c", { pinned: true }) }));
    applyEvent(state, event("project.updated", { project: project("b", { pinned: true }) }));
    expect(state.pinnedOrder).toEqual(["a", "c", "b"]);
    applyEvent(state, event("project.updated", { project: project("a", { pinned: false }) }));
    expect(state.pinnedOrder).toEqual(["c", "b"]);
    expect(orderProjects(state).map((p) => p.id)).toEqual(["c", "b", "a"]);
  });

  test("thread.created and thread.updated keep the list sorted; archived leaves it", () => {
    const state = loaded([project("a")]);
    applyEvent(
      state,
      event("thread.created", { thread: thread("t1", "a", { updatedAt: "2026-12-01T00:00:00.000Z" }) }),
    );
    applyEvent(
      state,
      event("thread.created", { thread: thread("t2", "a", { updatedAt: "2026-12-02T00:00:00.000Z" }) }),
    );
    expect(state.threads.a?.map((t) => t.id)).toEqual(["t2", "t1"]);

    applyEvent(
      state,
      event("thread.updated", {
        thread: thread("t1", "a", { title: "Login", status: "running", updatedAt: "2026-12-03T00:00:00.000Z" }),
      }),
    );
    expect(state.threads.a?.map((t) => [t.id, t.title, t.status])).toEqual([
      ["t1", "Login", "running"],
      ["t2", "t2", "idle"],
    ]);

    applyEvent(state, event("thread.updated", { thread: thread("t2", "a", { status: "archived" }) }));
    expect(state.threads.a?.map((t) => t.id)).toEqual(["t1"]);
  });

  test("a thread of an unknown project is ignored; unknown types are reported as not handled", () => {
    const state = loaded([project("a")]);
    applyEvent(state, event("thread.created", { thread: thread("t1", "zzz") }));
    expect(state.threads.zzz).toBeUndefined();
    expect(applyEvent(state, event("message.delta", { messageId: "m", partIndex: 0, textDelta: "oi" }, false))).toBe(
      false,
    );
  });

  test("clone.progress tracks running clones until done or failed", () => {
    const state = loaded([]);
    applyEvent(state, event("clone.progress", { repo: "petzada/x", percent: 40, phase: "receiving" }, false));
    expect(state.clones["petzada/x"]?.percent).toBe(40);
    applyEvent(state, event("clone.progress", { repo: "petzada/x", percent: 100, phase: "done" }, false));
    expect(state.clones["petzada/x"]).toBeUndefined();
  });
});

describe("projects state: order, ver mais and search", () => {
  test("pinned first in pin order, then the others by latest activity", () => {
    const state = loaded([
      project("p2", { pinned: true }),
      project("p1", { pinned: true }),
      project("old", { lastActivityAt: "2026-11-01T00:00:00.000Z" }),
      project("recent", { lastActivityAt: "2026-12-10T00:00:00.000Z" }),
    ]);
    expect(orderProjects(state).map((p) => p.id)).toEqual(["p2", "p1", "recent", "old"]);
    applyEvent(
      state,
      event("project.updated", { project: project("old", { lastActivityAt: "2026-12-11T00:00:00.000Z" }) }),
    );
    expect(orderProjects(state).map((p) => p.id)).toEqual(["p2", "p1", "old", "recent"]);
  });

  test("5 threads visible and the rest behind 'ver mais', unless expanded", () => {
    const threads = Array.from({ length: 8 }, (_, i) => thread(`t${i}`, "a"));
    expect(threadsView(threads, false).visible.map((t) => t.id)).toEqual(["t0", "t1", "t2", "t3", "t4"]);
    expect(threadsView(threads, false).hidden).toBe(3);
    expect(threadsView(threads, true)).toEqual({ visible: threads, hidden: 0 });
    expect(threadsView(threads.slice(0, 5), false).hidden).toBe(0);
  });

  test("runningCount counts only running threads", () => {
    expect(
      runningCount([
        thread("a", "p", { status: "running" }),
        thread("b", "p", { status: "waiting" }),
        thread("c", "p"),
      ]),
    ).toBe(1);
  });

  test("search matches project names and thread titles, ignoring case and accents", () => {
    const projects = [project("loja-checkout"), project("docs")];
    const threads = {
      "loja-checkout": [thread("t1", "loja-checkout", { title: "Corrigir cálculo de imposto" })],
      docs: [thread("t2", "docs", { title: "Revisar glossário" }), thread("t3", "docs", { title: "Calculadora" })],
    };
    const byThread = searchProjects(projects, threads, "CALCULO");
    expect(byThread.map((r) => [r.project.id, r.threads.map((t) => t.id)])).toEqual([["loja-checkout", ["t1"]]]);
    const byName = searchProjects(projects, threads, "doc");
    expect(byName.map((r) => [r.project.id, r.projectMatches, r.threads.length])).toEqual([["docs", true, 2]]);
    expect(searchProjects(projects, threads, "pagamento")).toEqual([]);
  });
});
