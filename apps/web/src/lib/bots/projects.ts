/**
 * Bot projects (spec M3-04 [3.4.3], `docs/contracts/bots-rpc.md` § Projetos de bots): HTTP client over the
 * bots transport, the shared store with the workspace's projects and the pure grouping used by the sidebar.
 * Bot projects are separate from the ADE projects in `lib/projects/`.
 */
import {
  type Bot,
  type BotProject,
  type BotProjectCreateRequest,
  type BotProjectPatchRequest,
  decodeBotProject,
  decodeBotProjectBotLink,
  decodeBotProjectCreateRequest,
  decodeBotProjectList,
  decodeBotProjectPatchRequest,
  decodeProjectMemoryCreateRequest,
  decodeProjectMemoryItem,
  decodeProjectMemoryList,
  decodeProjectRepo,
  decodeProjectRepoCreateRequest,
  type ProjectMemoryItem,
} from "@disruptive/contracts";
import type { BotsCommandError, BotsErrorCode } from "@disruptive/desktop";
import type { Element as SolidElement } from "solid-js";
import { createComponent, createContext, createStore, type Store, useContext } from "solid-js";

import { decodeEventServerFrame } from "../../../../../packages/contracts/src/bots/events.ts";
import { toBotsError } from "./errors.ts";
import type { BotsApiRequest } from "./native.ts";

export type { BotProject, ProjectMemoryItem };

type Call = <T>(request: BotsApiRequest, decode: (raw: unknown) => T) => Promise<T>;

/** `owner/name`, the same rule the server applies to `project_repo`. */
export const REPO_PATTERN = /^(?!.*[.][.])(?![.]\/)(?!.*\/[.]$)(?!.*[.]git$)[a-z0-9_.-]+\/[a-z0-9_.-]+$/i;

/** Client of `/projects*` (and `/projects/:id/repos*`). Every mutation carries a fresh `Idempotency-Key`. */
export function projectApi(call: Call, key: () => string) {
  async function pages<T>(path: string, decode: (raw: unknown) => { items: readonly T[]; nextCursor: string | null }) {
    const items: T[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const suffix: string = cursor ? `${path.includes("?") ? "&" : "?"}after=${encodeURIComponent(cursor)}` : "";
      const page = await call({ method: "GET", path: path + suffix }, decode);
      items.push(...page.items);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw { code: "protocol" } satisfies BotsCommandError;
      if (cursor) seen.add(cursor);
    } while (cursor);
    return items;
  }
  const route = (id: string) => `/projects/${encodeURIComponent(id)}`;
  const write = <T>(method: "POST" | "PATCH" | "DELETE", path: string, decode: (raw: unknown) => T, body?: unknown) =>
    call({ method, path, idempotencyKey: key(), ...(body === undefined ? {} : { body }) }, decode);
  const none = () => undefined;
  return {
    list: (includeArchived = false) =>
      pages(includeArchived ? "/projects?includeArchived=true" : "/projects", decodeBotProjectList),
    get: (id: string) => call({ method: "GET", path: route(id) }, decodeBotProject),
    create: (input: BotProjectCreateRequest) =>
      write("POST", "/projects", decodeBotProject, decodeBotProjectCreateRequest(input)),
    patch: (id: string, patch: BotProjectPatchRequest) =>
      write("PATCH", route(id), decodeBotProject, decodeBotProjectPatchRequest(patch)),
    archive: (id: string) => write("POST", `${route(id)}/archive`, decodeBotProject),
    unarchive: (id: string) => write("POST", `${route(id)}/unarchive`, decodeBotProject),
    linkBot: (id: string, botId: string) => write("POST", `${route(id)}/bots`, decodeBotProjectBotLink, { botId }),
    unlinkBot: (id: string, botId: string) => write("DELETE", `${route(id)}/bots/${encodeURIComponent(botId)}`, none),
    memory: (id: string) => pages(`${route(id)}/memory`, decodeProjectMemoryList),
    addMemory: (id: string, content: string) =>
      write("POST", `${route(id)}/memory`, decodeProjectMemoryItem, decodeProjectMemoryCreateRequest({ content })),
    removeMemory: (id: string, memoryId: string) =>
      write("DELETE", `${route(id)}/memory/${encodeURIComponent(memoryId)}`, none),
    addRepo: (id: string, repo: string) =>
      write("POST", `${route(id)}/repos`, decodeProjectRepo, decodeProjectRepoCreateRequest({ repo })),
    removeRepo: (id: string, repoId: string) =>
      write("DELETE", `${route(id)}/repos/${encodeURIComponent(repoId)}`, none),
  };
}
export type ProjectApi = ReturnType<typeof projectApi>;

/** One collapsible section of the sidebar: a bot project and the bots linked to it. */
export interface BotProjectGroup {
  readonly project: BotProject;
  readonly bots: readonly Bot[];
}

/**
 * Groups the bots by active project: named projects by name (A→Z), "Pessoal" always last. A bot in two
 * projects shows in both. A bot no active project lists (for example only in archived ones) goes to Pessoal,
 * the same rule the server keeps (§F2).
 */
export function groupBotsByProject(
  projects: readonly BotProject[],
  bots: readonly Bot[],
  collator: Intl.Collator = new Intl.Collator(undefined, { sensitivity: "base" }),
): BotProjectGroup[] {
  const active = projects.filter((project) => project.archivedAt === undefined);
  const named = active
    .filter((project) => !project.personal)
    .sort((a, b) => collator.compare(a.name, b.name) || a.id.localeCompare(b.id));
  const personal = active.find((project) => project.personal);
  const placed = new Set<string>();
  const groups: BotProjectGroup[] = named.map((project) => {
    const members = bots.filter((bot) => project.botIds.includes(bot.id));
    for (const bot of members) placed.add(bot.id);
    return { project, bots: members };
  });
  if (personal !== undefined) {
    groups.push({
      project: personal,
      bots: bots.filter((bot) => personal.botIds.includes(bot.id) || !placed.has(bot.id)),
    });
  }
  return groups;
}

export type BotProjectsStatus = "idle" | "loading" | "ready" | "error";

export interface BotProjectsState {
  items: BotProject[];
  status: BotProjectsStatus;
  error: BotsErrorCode | undefined;
}

export type ProjectResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: BotsCommandError };

export interface BotProjectsController {
  readonly api: ProjectApi | undefined;
  readonly state: Store<BotProjectsState>;
  readonly load: () => Promise<void>;
  readonly byId: (id: string) => BotProject | undefined;
  /** Runs a mutation, keeps the store in step and turns failures into contract codes. */
  readonly mutate: <T>(run: (api: ProjectApi) => Promise<T>, refresh?: "list" | string) => Promise<ProjectResult<T>>;
  readonly applyEvent: (raw: unknown) => void;
  readonly clear: () => void;
}

export interface BotProjectsOptions {
  readonly api: ProjectApi | undefined;
  readonly online?: (() => boolean) | undefined;
  readonly initialItems?: readonly BotProject[] | undefined;
}

export function createBotProjectsController(options: BotProjectsOptions): BotProjectsController {
  const [state, setState] = createStore<BotProjectsState>({
    items: options.initialItems === undefined ? [] : [...options.initialItems],
    status: options.initialItems === undefined ? "idle" : "ready",
    error: undefined,
  });
  let seq = 0;

  const upsert = (project: BotProject) =>
    setState((draft) => {
      const index = draft.items.findIndex((item) => item.id === project.id);
      if (index === -1) draft.items.push(project);
      else draft.items[index] = project;
    });

  const load = async (): Promise<void> => {
    const api = options.api;
    if (api === undefined) return;
    const mine = ++seq;
    setState((draft) => {
      draft.status = "loading";
      draft.error = undefined;
    });
    try {
      // Archived projects come too: the project page shows them; the sidebar hides them.
      const items = await api.list(true);
      if (mine !== seq) return;
      setState((draft) => {
        draft.items = items;
        draft.status = "ready";
      });
    } catch (cause) {
      if (mine !== seq) return;
      const error = toBotsError(cause);
      setState((draft) => {
        draft.status = "error";
        draft.error = error.code;
      });
    }
  };

  const mutate = async <T>(run: (api: ProjectApi) => Promise<T>, refresh?: "list" | string) => {
    const api = options.api;
    if (api === undefined || options.online?.() === false) {
      return { ok: false, error: { code: "unavailable" } } as const;
    }
    try {
      const data = await run(api);
      if (data !== null && typeof data === "object" && "botIds" in data) upsert(data as unknown as BotProject);
      if (refresh === "list") void load();
      else if (refresh !== undefined) void api.get(refresh).then(upsert, () => load());
      return { ok: true, data } as const;
    } catch (cause) {
      return { ok: false, error: toBotsError(cause) } as const;
    }
  };

  const applyEvent = (raw: unknown) => {
    let frame: ReturnType<typeof decodeEventServerFrame>;
    try {
      frame = decodeEventServerFrame(raw);
    } catch {
      return;
    }
    if (state.status === "idle") return;
    if (frame.type === "resync.required" || frame.type === "project.changed") void load();
  };

  return {
    api: options.api,
    state,
    load,
    byId: (id) => state.items.find((item) => item.id === id),
    mutate,
    applyEvent,
    clear: () => {
      seq += 1;
      setState((draft) => {
        draft.items = [];
        draft.status = "idle";
        draft.error = undefined;
      });
    },
  };
}

export const BotProjectsContext = createContext<BotProjectsController>();

export function BotProjectsProvider(props: {
  readonly controller: BotProjectsController;
  readonly children?: SolidElement;
}): SolidElement {
  return createComponent(BotProjectsContext, {
    value: props.controller,
    get children() {
      return props.children;
    },
  });
}

export function useBotProjects(): BotProjectsController | undefined {
  try {
    return useContext(BotProjectsContext);
  } catch {
    return undefined;
  }
}
