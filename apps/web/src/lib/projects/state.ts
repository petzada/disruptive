/**
 * Projects and threads of the sidebar, as plain data: the snapshot from `project.list`/`thread.list`
 * and the changes from `events.subscribe` (docs/contracts/ade-rpc.md §Eventos). No Solid here: the
 * store (`store.ts`) runs these functions on its draft, and the tests run them on plain objects.
 */
import type { AdeEvent, CloneProgress, Project, Thread } from "@disruptive/contracts";

export interface ProjectsState {
  /** `idle` before the first load, `loading` while (re)loading the snapshot, `error` when it failed. */
  status: "idle" | "loading" | "ready" | "error";
  projects: Record<string, Project>;
  /**
   * Ids of the pinned projects, in the order they were pinned. The server sorts them that way
   * (`pinned_at`, which the contract does not carry), so the order of `project.list` is kept and a
   * project pinned later goes to the end.
   */
  pinnedOrder: string[];
  /** Threads of each project (archived ones left out), most recently updated first. */
  threads: Record<string, Thread[]>;
  /** Running clones (`clone.progress`), by `owner/name`. */
  clones: Record<string, CloneProgress>;
}

export function emptyProjectsState(): ProjectsState {
  return { status: "idle", projects: {}, pinnedOrder: [], threads: {}, clones: {} };
}

/** Threads shown before "ver mais". */
export const VISIBLE_THREADS = 5;

const byUpdatedAtDesc = (a: Thread, b: Thread): number =>
  a.updatedAt === b.updatedAt ? 0 : a.updatedAt < b.updatedAt ? 1 : -1;

/** Replaces everything with a fresh snapshot (`project.list` order + `thread.list` per project). */
export function applySnapshot(
  draft: ProjectsState,
  projects: ReadonlyArray<Project>,
  threads: Readonly<Record<string, ReadonlyArray<Thread>>>,
): void {
  draft.projects = Object.fromEntries(projects.map((project) => [project.id, project]));
  draft.pinnedOrder = projects.filter((project) => project.pinned).map((project) => project.id);
  draft.threads = Object.fromEntries(
    projects.map((project) => [
      project.id,
      [...(threads[project.id] ?? [])].filter((thread) => thread.status !== "archived").sort(byUpdatedAtDesc),
    ]),
  );
  draft.status = "ready";
}

/**
 * Copies `source` into `target` key by key (and drops keys `source` lacks), so a store only notifies
 * the readers of what changed instead of every reader of the whole object.
 */
function assignInto<T extends object>(target: T, source: T): void {
  const into = target as Record<string, unknown>;
  const from = source as Record<string, unknown>;
  for (const key of Object.keys(into)) if (!(key in from)) delete into[key];
  for (const [key, value] of Object.entries(from)) {
    if (JSON.stringify(into[key]) !== JSON.stringify(value)) into[key] = value;
  }
}

function upsertProject(draft: ProjectsState, project: Project): void {
  const existing = draft.projects[project.id];
  if (existing === undefined) draft.projects[project.id] = project;
  else assignInto(existing, project);
  const pinnedAt = draft.pinnedOrder.indexOf(project.id);
  if (project.pinned && pinnedAt === -1) draft.pinnedOrder.push(project.id);
  if (!project.pinned && pinnedAt !== -1) draft.pinnedOrder.splice(pinnedAt, 1);
  if (draft.threads[project.id] === undefined) draft.threads[project.id] = [];
}

function removeProject(draft: ProjectsState, id: string): void {
  delete draft.projects[id];
  delete draft.threads[id];
  const pinnedAt = draft.pinnedOrder.indexOf(id);
  if (pinnedAt !== -1) draft.pinnedOrder.splice(pinnedAt, 1);
}

function upsertThread(draft: ProjectsState, thread: Thread): void {
  const list = draft.threads[thread.projectId] ?? [];
  const index = list.findIndex((existing) => existing.id === thread.id);
  if (thread.status === "archived") {
    if (index !== -1) list.splice(index, 1);
  } else {
    const existing = list[index];
    if (existing === undefined) list.push(thread);
    else assignInto(existing, thread);
    list.sort(byUpdatedAtDesc);
  }
  draft.threads[thread.projectId] = list;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The `project` of a `project.*` payload, when it looks like one. */
function projectOf(payload: unknown): Project | undefined {
  const project = isRecord(payload) ? payload.project : undefined;
  return isRecord(project) && typeof project.id === "string" ? (project as unknown as Project) : undefined;
}

function threadOf(payload: unknown): Thread | undefined {
  const thread = isRecord(payload) ? payload.thread : undefined;
  return isRecord(thread) && typeof thread.id === "string" && typeof thread.projectId === "string"
    ? (thread as unknown as Thread)
    : undefined;
}

/**
 * Applies one event. Returns `false` for types this state does not follow (messages, turns...), so
 * the caller can tell. Payloads come from our own server; only their shape is checked.
 */
export function applyEvent(draft: ProjectsState, event: AdeEvent): boolean {
  switch (event.type) {
    case "project.added":
    case "project.updated": {
      const project = projectOf(event.payload);
      if (project !== undefined) upsertProject(draft, project);
      return true;
    }
    case "project.removed": {
      const id = isRecord(event.payload) ? event.payload.id : undefined;
      if (typeof id === "string") removeProject(draft, id);
      return true;
    }
    case "thread.created":
    case "thread.updated": {
      const thread = threadOf(event.payload);
      // A thread of a project this client does not know yet waits for the project (snapshot/replay).
      if (thread !== undefined && draft.projects[thread.projectId] !== undefined) upsertThread(draft, thread);
      return true;
    }
    case "clone.progress": {
      const progress = event.payload as CloneProgress;
      if (!isRecord(progress) || typeof progress.repo !== "string") return true;
      if (progress.phase === "done" || progress.phase === "failed") delete draft.clones[progress.repo];
      else draft.clones[progress.repo] = progress;
      return true;
    }
    default:
      return false;
  }
}

/** Pinned first (in the order they were pinned), then the others by latest activity. */
export function orderProjects(state: Pick<ProjectsState, "projects" | "pinnedOrder">): Project[] {
  const pinned = state.pinnedOrder
    .map((id) => state.projects[id])
    .filter((project): project is Project => project?.pinned === true);
  const others = Object.values(state.projects)
    .filter((project) => !project.pinned)
    .sort((a, b) =>
      a.lastActivityAt === b.lastActivityAt
        ? a.name.localeCompare(b.name)
        : a.lastActivityAt < b.lastActivityAt
          ? 1
          : -1,
    );
  return [...pinned, ...others];
}

/** Threads in "rodando". */
export function runningCount(threads: ReadonlyArray<Thread>): number {
  return threads.filter((thread) => thread.status === "running").length;
}

export interface ThreadsView {
  readonly visible: ReadonlyArray<Thread>;
  /** How many stay behind "ver mais". 0 when all are visible. */
  readonly hidden: number;
}

/** The first `VISIBLE_THREADS` threads, or all of them when the project was expanded with "ver mais". */
export function threadsView(threads: ReadonlyArray<Thread>, showAll: boolean, limit = VISIBLE_THREADS): ThreadsView {
  if (showAll || threads.length <= limit) return { visible: threads, hidden: 0 };
  return { visible: threads.slice(0, limit), hidden: threads.length - limit };
}

/** Lowercase, without accents, so "acao" finds "Ação". */
export function normalizeQuery(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim();
}

export interface SearchResult {
  readonly project: Project;
  /** The project's own name matched. */
  readonly projectMatches: boolean;
  /** Threads whose title matched (all of them when only the project name matched). */
  readonly threads: ReadonlyArray<Thread>;
}

/**
 * Search of the sidebar (`Ctrl+K`, M1: only projects and threads). A project shows up when its name
 * or one of its threads matches; in the first case with all its threads, else with the matching ones.
 */
export function searchProjects(
  projects: ReadonlyArray<Project>,
  threads: Readonly<Record<string, ReadonlyArray<Thread>>>,
  query: string,
): SearchResult[] {
  const needle = normalizeQuery(query);
  if (needle === "")
    return projects.map((project) => ({ project, projectMatches: false, threads: threads[project.id] ?? [] }));
  const results: SearchResult[] = [];
  for (const project of projects) {
    const all = threads[project.id] ?? [];
    const projectMatches = normalizeQuery(project.name).includes(needle);
    const matching = all.filter((thread) => normalizeQuery(thread.title).includes(needle));
    if (projectMatches) results.push({ project, projectMatches, threads: all });
    else if (matching.length > 0) results.push({ project, projectMatches, threads: matching });
  }
  return results;
}

/** A project outside git (no default branch): threads run straight in the folder. */
export function isGitProject(project: Project): boolean {
  return project.defaultBranch !== undefined;
}
