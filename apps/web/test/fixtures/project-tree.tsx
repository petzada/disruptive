import type { Project, Thread } from "@disruptive/contracts";
import type { TranslationKey, TranslationVars } from "@disruptive/i18n";
import { createSignal } from "solid-js";

import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { type ProjectNode, ProjectTree } from "../../src/shell/sidebar/ProjectTree.tsx";

const project = (id: string, over: Partial<Project> = {}, git = true): Project => {
  const base: Project = {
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
  };
  if (git) return base;
  const { defaultBranch: _omit, ...rest } = base;
  return rest;
};

const thread = (id: string, projectId: string, over: Partial<Thread> = {}): Thread => ({
  id,
  projectId,
  title: `Thread ${id}`,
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

/** The key itself plus its variables: enough to assert on without the catalogs. */
const t = (key: TranslationKey, vars?: TranslationVars): string =>
  vars === undefined ? key : `${key} ${JSON.stringify(vars)}`;

export type Call = readonly [string, ...unknown[]];

/**
 * Two projects: "loja" (expanded, threads 1 and 2 visible, 3 hidden behind "ver mais") and "docs"
 * (collapsed, no git). The handlers record what they were asked and apply collapse and "ver mais".
 */
export function mountTree() {
  const calls: Call[] = [];
  const [collapsed, setCollapsed] = createSignal<Record<string, boolean>>({ loja: false, docs: true });
  const [showAll, setShowAll] = createSignal(false);
  const lojaThreads = [
    thread("1", "loja", { status: "running" }),
    thread("2", "loja", { status: "waiting", pr: { number: 42, url: "u", state: "open", checks: "pending" } }),
    thread("3", "loja"),
    thread("4", "loja"),
    thread("5", "loja"),
  ];
  const nodes = (): ProjectNode[] => [
    {
      project: project("loja", { collapsed: collapsed().loja === true }),
      threads: showAll() ? lojaThreads : lojaThreads.slice(0, 2),
      hidden: showAll() ? 0 : 3,
      showingAll: showAll(),
      running: 1,
      expanded: collapsed().loja !== true,
      hasThreads: true,
    },
    {
      project: project("docs", { collapsed: collapsed().docs === true }, false),
      threads: [thread("d1", "docs")],
      hidden: 0,
      showingAll: false,
      running: 0,
      expanded: collapsed().docs !== true,
      hasThreads: true,
    },
  ];
  const mounted = mount(() => (
    <ProjectTree
      nodes={nodes()}
      labelledBy="title"
      t={t}
      handlers={{
        openThread: (id) => calls.push(["openThread", id]),
        setCollapsed: (id, value) => {
          calls.push(["setCollapsed", id, value]);
          setCollapsed((current) => ({ ...current, [id]: value }));
        },
        setShowAll: (id, value) => {
          calls.push(["setShowAll", id, value]);
          setShowAll(value);
        },
        renameProject: (id, name) => calls.push(["renameProject", id, name]),
        renameThread: (id, title) => calls.push(["renameThread", id, title]),
        setPinned: (id, value) => calls.push(["setPinned", id, value]),
        setPermissionDefault: (id, mode) => calls.push(["setPermissionDefault", id, mode]),
        remove: (p) => calls.push(["remove", p.id]),
      }}
    />
  ));
  return { ...mounted, calls };
}
