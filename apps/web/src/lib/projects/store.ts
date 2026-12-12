/**
 * Projects and threads in Solid: a store fed by `project.list`/`thread.list` and kept current by
 * `events.subscribe` (through `followEvents`), plus the actions of the sidebar. Shared with
 * `<ProjectsProvider>` / `useProjects()`.
 */
import {
  type AdeError,
  type AdeErrorTag,
  adeErrorTags,
  type CloneProgress,
  errorMessageKey,
  type PermissionMode,
  type Project,
  type Thread,
} from "@disruptive/contracts";
import type { AdeClient } from "@disruptive/contracts/client";
import {
  type Accessor,
  createComponent,
  createContext,
  createMemo,
  createSignal,
  createStore,
  onCleanup,
  type Element as SolidElement,
  type Store,
  useContext,
} from "solid-js";

import { useAde } from "../ade/context.ts";
import { followEvents } from "../ade/events.ts";
import { loadShowAllThreads, saveShowAllThreads } from "../prefs/sidebar.ts";
import { browserStore, type KeyValueStore } from "../prefs/storage.ts";
import { applyEvent, applySnapshot, emptyProjectsState, orderProjects, type ProjectsState } from "./state.ts";

/** A failure to show: an i18n key (`errors.*`) and its variables. */
export interface Failure {
  readonly key: string;
  readonly vars: Readonly<Record<string, string | number>>;
}

export interface ProjectUpdate {
  readonly pinned?: boolean;
  readonly collapsed?: boolean;
  readonly name?: string;
  readonly permissionModeDefault?: PermissionMode;
}

export interface Projects {
  readonly state: Store<ProjectsState>;
  /** Fixed first, then by activity. */
  readonly ordered: Accessor<ReadonlyArray<Project>>;
  readonly threadsOf: (projectId: string) => ReadonlyArray<Thread>;
  /** "ver mais": the project shows all its threads. Persisted locally. */
  readonly showsAll: (projectId: string) => boolean;
  readonly setShowsAll: (projectId: string, showAll: boolean) => void;
  /** Last action that failed, until dismissed or another action succeeds. */
  readonly failure: Accessor<Failure | undefined>;
  readonly dismissFailure: () => void;
  readonly reload: () => Promise<void>;
  readonly update: (id: string, change: ProjectUpdate) => Promise<void>;
  readonly remove: (id: string) => Promise<void>;
  readonly renameThread: (id: string, title: string) => Promise<void>;
  /** A project just added by this window (`project.addFolder`/`project.clone`): shown before its event. */
  readonly added: (project: Project) => void;
  /** Calls `listener` with every `clone.progress` (ephemeral, live only). Returns the unsubscribe. */
  readonly onCloneProgress: (listener: (progress: CloneProgress) => void) => () => void;
}

const isAdeError = (error: unknown): error is AdeError =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  adeErrorTags.includes((error as { _tag: unknown })._tag as AdeErrorTag);

export function failureOf(error: unknown): Failure {
  return isAdeError(error) ? errorMessageKey(error) : { key: "errors.unknown", vars: {} };
}

type RpcClient = Pick<AdeClient, "run" | "client" | "state">;

/**
 * Creates the store. Without a client (web dev without `VITE_ADE_URL`) it stays empty and ready.
 * Call inside an owner: the event subscription stops on cleanup.
 */
export function createProjects(
  client: RpcClient | undefined,
  prefs: KeyValueStore | undefined = browserStore(),
): Projects {
  // Without a server there is nothing to load: empty and ready from the start.
  const [state, setState] = createStore<ProjectsState>({
    ...emptyProjectsState(),
    status: client === undefined ? "ready" : "idle",
  });
  let showAllIds = loadShowAllThreads(prefs);
  const [showAll, setShowAll] = createStore<{ ids: string[] }>({ ids: showAllIds.slice() });
  const [failure, setFailure] = createSignal<Failure | undefined>(undefined);

  const ordered = createMemo(() => orderProjects(state));
  const cloneListeners = new Set<(progress: CloneProgress) => void>();

  const call = async <A>(run: () => Promise<A>, onSuccess?: (value: A) => void): Promise<void> => {
    try {
      const value = await run();
      setFailure(undefined);
      onSuccess?.(value);
    } catch (error) {
      setFailure(failureOf(error));
    }
  };

  const loadSnapshot = async (): Promise<void> => {
    if (client === undefined) return;
    setState((draft) => {
      if (draft.status !== "ready") draft.status = "loading";
    });
    try {
      const projects = await client.run((rpc) => rpc["project.list"]({}));
      const lists = await Promise.all(
        projects.map((project) =>
          client
            .run((rpc) => rpc["thread.list"]({ projectId: project.id }))
            .then((threads) => [project.id, threads] as const),
        ),
      );
      const threads = Object.fromEntries(lists);
      setState((draft) => applySnapshot(draft, projects, threads));
    } catch (error) {
      setState((draft) => {
        if (draft.status !== "ready") draft.status = "error";
      });
      throw error;
    }
  };

  if (client !== undefined) {
    const follower = followEvents(client, {
      onEvent: (event) => {
        if (event.type === "clone.progress") {
          for (const listener of cloneListeners) listener(event.payload as CloneProgress);
          return;
        }
        setState((draft) => {
          applyEvent(draft, event);
        });
      },
      resync: loadSnapshot,
    });
    onCleanup(() => follower.stop());
  }

  const upsertProject = (project: Project) =>
    setState((draft) => {
      applyEvent(draft, { seq: null, at: project.lastActivityAt, type: "project.updated", payload: { project } });
    });

  return {
    state,
    ordered,
    threadsOf: (projectId) => state.threads[projectId] ?? [],
    showsAll: (projectId) => showAll.ids.includes(projectId),
    setShowsAll: (projectId, on) => {
      showAllIds = on
        ? [...showAllIds.filter((id) => id !== projectId), projectId]
        : showAllIds.filter((id) => id !== projectId);
      saveShowAllThreads(prefs, showAllIds);
      setShowAll((draft) => {
        draft.ids = showAllIds.slice();
      });
    },
    failure,
    dismissFailure: () => setFailure(undefined),
    reload: () => call(loadSnapshot),
    update: (id, change) =>
      call(() => {
        if (client === undefined) return Promise.reject(new Error("no server"));
        return client.run((rpc) => rpc["project.update"]({ id, ...change }));
      }, upsertProject),
    remove: (id) =>
      call(
        () => {
          if (client === undefined) return Promise.reject(new Error("no server"));
          return client.run((rpc) => rpc["project.remove"]({ id }));
        },
        () =>
          setState((draft) => {
            applyEvent(draft, { seq: null, at: "", type: "project.removed", payload: { id } });
          }),
      ),
    renameThread: (id, title) =>
      call(
        () => {
          if (client === undefined) return Promise.reject(new Error("no server"));
          return client.run((rpc) => rpc["thread.rename"]({ id, title }));
        },
        (thread) =>
          setState((draft) => {
            applyEvent(draft, { seq: null, at: thread.updatedAt, type: "thread.updated", payload: { thread } });
          }),
      ),
    added: upsertProject,
    onCloneProgress: (listener) => {
      cloneListeners.add(listener);
      return () => cloneListeners.delete(listener);
    },
  };
}

export const ProjectsContext = createContext<Projects>();

export interface ProjectsProviderProps {
  /** A store to share (tests). By default one is created over `useAde().client`. */
  readonly projects?: Projects;
  readonly children?: SolidElement;
}

export function ProjectsProvider(props: ProjectsProviderProps): SolidElement {
  const projects = props.projects ?? createProjects(useAde().client);
  return createComponent(ProjectsContext, {
    value: projects,
    get children() {
      return props.children;
    },
  });
}

export function useProjects(): Projects {
  try {
    return useContext(ProjectsContext);
  } catch (cause) {
    throw new Error("useProjects() must be called inside a <ProjectsProvider>.", { cause });
  }
}
