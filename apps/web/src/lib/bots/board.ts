/**
 * Quadro de tarefas (spec M3-06 [3.6.2], `docs/contracts/bots-rpc.md` § Quadro de tarefas): the HTTP client of
 * `/projects/:id/board`, `/projects/:id/tasks` and `/projects/:id/github-issues`, the store of the board that is
 * open, and the pure rules of keyboard moves.
 *
 * - `GET board` is paginated: the client follows `nextCursor` until `null` to build the whole board.
 * - Every write carries a fresh `Idempotency-Key`; a task PATCH carries its `version`.
 * - A 409 reloads the latest board and leaves a notice: nothing is overwritten silently.
 * - `board.changed` for the open project reloads it.
 * - Issue titles come from GitHub (external content): they are only ever rendered as text.
 */
import {
  type BoardColumn,
  type BoardIssue,
  type BoardTask,
  decodeBoard,
  decodeBoardColumn,
  decodeBoardColumnCreate,
  decodeBoardColumnPatch,
  decodeBoardIssueList,
  decodeBoardTask,
  decodeBoardTaskCreate,
  decodeBoardTaskPatch,
} from "@disruptive/contracts";
import type { BotsCommandError, BotsErrorCode } from "@disruptive/desktop";
import {
  createComponent,
  createContext,
  createStore,
  type Element as SolidElement,
  type Store,
  useContext,
} from "solid-js";

import { decodeEventServerFrame } from "../../../../../packages/contracts/src/bots/events.ts";
import { toBotsError } from "./errors.ts";
import type { BotsApiRequest } from "./native.ts";
import { REPO_PATTERN } from "./projects.ts";

export type { BoardColumn, BoardIssue, BoardTask };

type Call = <T>(request: BotsApiRequest, decode: (raw: unknown) => T) => Promise<T>;

/** Page size of `GET board` (the contract caps it at 100). */
export const BOARD_PAGE_LIMIT = 100;
/** Longest search text sent to `github-issues` (the desktop proxy accepts up to 60 characters). */
export const ISSUE_QUERY_MAX = 60;

export interface TaskCreateInput {
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly columnId?: string | undefined;
  readonly assignedBotId?: string | undefined;
  readonly githubIssue?: { readonly repo: string; readonly number: number } | undefined;
  readonly startBot?: boolean | undefined;
}

export interface TaskPatchInput {
  readonly title?: string;
  readonly description?: string;
  readonly columnId?: string;
  readonly position?: number;
  readonly assignedBotId?: string | null;
}

export interface ColumnCreateInput {
  readonly name: string;
  readonly slug: string;
  readonly position?: number;
}

export interface ColumnPatchInput {
  readonly name?: string;
  readonly position?: number;
}

/** The whole board of a project, already sorted (columns by position; tasks by column, position, id). */
export interface BoardSnapshot {
  readonly columns: BoardColumn[];
  readonly tasks: BoardTask[];
}

/**
 * Search text as the desktop proxy accepts it: letters, digits, `_`, `.`, `-`, with spaces sent as `+` (which
 * the server reads back as spaces). Anything else (`#`, quotes, `<`, `%`) becomes a space. Returns "" when
 * nothing is left.
 */
export function issueSearchTerm(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}_.\- ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, ISSUE_QUERY_MAX)
    .trim()
    .replaceAll(" ", "+");
}

/** A slug for a new column from its name, unique among `taken` (`^[a-z0-9_-]{1,40}$`). */
export function columnSlug(name: string, taken: readonly string[]): string {
  const base =
    name
      .normalize("NFKD")
      .replace(/\p{Diacritic}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "coluna";
  let slug = base;
  for (let n = 2; taken.includes(slug); n += 1) slug = `${base}-${n}`;
  return slug;
}

function strict<T>(decode: (raw: unknown) => T, value: unknown): T {
  try {
    return decode(value);
  } catch {
    throw { code: "invalid_input" } satisfies BotsCommandError;
  }
}

export function sortBoard(columns: readonly BoardColumn[], tasks: readonly BoardTask[]): BoardSnapshot {
  const order = [...columns].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  const sorted = [...tasks].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  return { columns: order, tasks: sorted };
}

/** Client of the board routes. Every mutation carries a fresh `Idempotency-Key`. */
export function boardApi(call: Call, key: () => string) {
  const route = (projectId: string) => `/projects/${encodeURIComponent(projectId)}`;
  const write = <T>(method: "POST" | "PATCH" | "DELETE", path: string, decode: (raw: unknown) => T, body?: unknown) =>
    call({ method, path, idempotencyKey: key(), ...(body === undefined ? {} : { body }) }, decode);
  const none = () => undefined;
  return {
    /** Follows `nextCursor` until `null`; `columns` comes whole in every page, the last one wins. */
    load: async (projectId: string): Promise<BoardSnapshot> => {
      const tasks: BoardTask[] = [];
      const seen = new Set<string>();
      let columns: readonly BoardColumn[] = [];
      let cursor: string | null = null;
      do {
        const suffix: string = cursor ? `&after=${encodeURIComponent(cursor)}` : "";
        const page = await call(
          { method: "GET", path: `${route(projectId)}/board?limit=${BOARD_PAGE_LIMIT}${suffix}` },
          decodeBoard,
        );
        columns = page.columns;
        tasks.push(...page.tasks);
        cursor = page.nextCursor;
        if (cursor && seen.has(cursor)) throw { code: "protocol" } satisfies BotsCommandError;
        if (cursor) seen.add(cursor);
      } while (cursor);
      return sortBoard(columns, tasks);
    },
    createTask: (projectId: string, input: TaskCreateInput) =>
      write("POST", `${route(projectId)}/tasks`, decodeBoardTask, strict(decodeBoardTaskCreate, clean(input))),
    patchTask: (projectId: string, task: Pick<BoardTask, "id" | "version">, patch: TaskPatchInput) =>
      write(
        "PATCH",
        `${route(projectId)}/tasks/${encodeURIComponent(task.id)}`,
        decodeBoardTask,
        strict(decodeBoardTaskPatch, { ...clean(patch), version: task.version }),
      ),
    removeTask: (projectId: string, taskId: string) =>
      write("DELETE", `${route(projectId)}/tasks/${encodeURIComponent(taskId)}`, none),
    createColumn: (projectId: string, input: ColumnCreateInput) =>
      write("POST", `${route(projectId)}/board/columns`, decodeBoardColumn, strict(decodeBoardColumnCreate, input)),
    patchColumn: (projectId: string, columnId: string, patch: ColumnPatchInput) =>
      write(
        "PATCH",
        `${route(projectId)}/board/columns/${encodeURIComponent(columnId)}`,
        decodeBoardColumn,
        strict(decodeBoardColumnPatch, clean(patch)),
      ),
    removeColumn: (projectId: string, columnId: string) =>
      write("DELETE", `${route(projectId)}/board/columns/${encodeURIComponent(columnId)}`, none),
    /** Open issues of one repository of the project. `repo` is `owner/name`; the text is narrowed for the proxy. */
    issues: async (projectId: string, repo: string, text: string, page = 1) => {
      const name = repo.trim().toLowerCase();
      if (!REPO_PATTERN.test(name) || !Number.isInteger(page) || page < 1 || page > 999)
        throw { code: "invalid_input" } satisfies BotsCommandError;
      const term = issueSearchTerm(text);
      // `repo` goes raw: `owner/name` has nothing to escape and the desktop proxy refuses `%`.
      const path = `${route(projectId)}/github-issues?repo=${name}&page=${page}${term ? `&query=${term}` : ""}`;
      return (await call({ method: "GET", path }, decodeBoardIssueList)).items;
    },
  };
}
export type BoardApi = ReturnType<typeof boardApi>;

/** Drops `undefined` keys: the server schemas are strict about what they accept. */
function clean<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/** The tasks of one column, in order. */
export function tasksOf(tasks: readonly BoardTask[], columnId: string): BoardTask[] {
  return tasks.filter((task) => task.columnId === columnId);
}

export type MoveDirection = "left" | "right" | "up" | "down";

/** Alt + arrow → direction; anything else → undefined. */
export function moveKey(event: Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">) {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return undefined;
  const map: Record<string, MoveDirection> = {
    ArrowLeft: "left",
    ArrowRight: "right",
    ArrowUp: "up",
    ArrowDown: "down",
  };
  return map[event.key];
}

/**
 * What a keyboard move sends to `PATCH`: another column (to its end) or a new place in the same column.
 * `position` is the index among the other tasks of the column, as the server reads it. `undefined` when the
 * task is already at that edge.
 */
export function moveTarget(
  board: BoardSnapshot,
  task: BoardTask,
  direction: MoveDirection,
): { columnId?: string; position?: number } | undefined {
  if (direction === "left" || direction === "right") {
    const index = board.columns.findIndex((column) => column.id === task.columnId);
    const next = board.columns[index + (direction === "left" ? -1 : 1)];
    return index === -1 || next === undefined ? undefined : { columnId: next.id };
  }
  const siblings = tasksOf(board.tasks, task.columnId);
  const index = siblings.findIndex((item) => item.id === task.id);
  if (index === -1) return undefined;
  if (direction === "up") return index === 0 ? undefined : { position: index - 1 };
  return index === siblings.length - 1 ? undefined : { position: index + 1 };
}

/** Only links to the issue or PR on github.com become `href`; anything else is not a link. */
export function githubHref(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  return /^https:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/(issues|pull)\/[1-9]\d{0,9}$/i.test(url)
    ? url
    : undefined;
}

export type BoardStatus = "idle" | "loading" | "ready" | "error";

export interface BoardState {
  projectId: string | undefined;
  columns: BoardColumn[];
  tasks: BoardTask[];
  status: BoardStatus;
  error: BotsErrorCode | undefined;
  /** Set when a 409 reloaded the board: the screen says so until the next action. */
  conflict: boolean;
}

export type BoardResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: BotsCommandError };

export interface BoardController {
  readonly api: BoardApi | undefined;
  readonly state: Store<BoardState>;
  /** Shows the board of `projectId` (loads it when it is another project or not loaded yet). */
  readonly open: (projectId: string) => Promise<void>;
  readonly load: () => Promise<void>;
  /**
   * Runs a write on the open project, then reloads the board (moves renumber and bump the version of the other
   * tasks of the column). A 409 reloads too and sets `conflict`.
   */
  readonly mutate: <T>(run: (api: BoardApi, projectId: string) => Promise<T>) => Promise<BoardResult<T>>;
  readonly dismissConflict: () => void;
  readonly applyEvent: (raw: unknown) => void;
  readonly clear: () => void;
}

export interface BoardOptions {
  readonly api: BoardApi | undefined;
  readonly online?: (() => boolean) | undefined;
}

const initial = (): BoardState => ({
  projectId: undefined,
  columns: [],
  tasks: [],
  status: "idle",
  error: undefined,
  conflict: false,
});

export function createBoardController(options: BoardOptions): BoardController {
  const [state, setState] = createStore<BoardState>(initial());
  let seq = 0;
  // Plain copies of what the async flow reads right after writing: store writes only show after a flush.
  let current: string | undefined;
  let shown = false;

  const load = async (): Promise<void> => {
    const api = options.api;
    const projectId = current;
    if (api === undefined || projectId === undefined) return;
    const mine = ++seq;
    // A reload of the board on screen keeps it visible; only the first load shows "carregando".
    if (!shown) {
      setState((draft) => {
        draft.status = "loading";
        draft.error = undefined;
      });
    }
    try {
      const board = await api.load(projectId);
      if (mine !== seq) return;
      shown = true;
      setState((draft) => {
        draft.columns = board.columns;
        draft.tasks = board.tasks;
        draft.status = "ready";
        draft.error = undefined;
      });
    } catch (cause) {
      if (mine !== seq) return;
      shown = false;
      const error = toBotsError(cause);
      setState((draft) => {
        draft.status = "error";
        draft.error = error.code;
      });
    }
  };

  const open = async (projectId: string): Promise<void> => {
    const id = projectId.toLowerCase();
    if (current !== id) {
      current = id;
      shown = false;
      seq += 1;
      setState((draft) => {
        Object.assign(draft, initial(), { projectId: id });
      });
    }
    await load();
  };

  const mutate = async <T>(run: (api: BoardApi, projectId: string) => Promise<T>): Promise<BoardResult<T>> => {
    const api = options.api;
    const projectId = current;
    if (api === undefined || projectId === undefined || options.online?.() === false) {
      return { ok: false, error: { code: "unavailable" } };
    }
    setState((draft) => {
      draft.conflict = false;
    });
    try {
      const data = await run(api, projectId);
      await load();
      return { ok: true, data };
    } catch (cause) {
      const error = toBotsError(cause);
      if (error.code === "conflict" || error.code === "not_found") {
        await load();
        if (error.code === "conflict") {
          setState((draft) => {
            draft.conflict = true;
          });
        }
      }
      return { ok: false, error };
    }
  };

  const applyEvent = (raw: unknown) => {
    let frame: ReturnType<typeof decodeEventServerFrame>;
    try {
      frame = decodeEventServerFrame(raw);
    } catch {
      return;
    }
    if (current === undefined) return;
    if (frame.type === "resync.required") void load();
    else if (frame.type === "board.changed" && frame.data.projectId.toLowerCase() === current) void load();
  };

  return {
    api: options.api,
    state,
    open,
    load,
    mutate,
    dismissConflict: () =>
      setState((draft) => {
        draft.conflict = false;
      }),
    applyEvent,
    clear: () => {
      seq += 1;
      current = undefined;
      shown = false;
      setState((draft) => {
        Object.assign(draft, initial());
      });
    },
  };
}

export const BoardContext = createContext<BoardController>();

export function BoardProvider(props: {
  readonly controller: BoardController;
  readonly children?: SolidElement;
}): SolidElement {
  return createComponent(BoardContext, {
    value: props.controller,
    get children() {
      return props.children;
    },
  });
}

export function useBoard(): BoardController | undefined {
  try {
    return useContext(BoardContext);
  } catch {
    return undefined;
  }
}
