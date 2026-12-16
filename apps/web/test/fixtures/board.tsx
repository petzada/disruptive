import type { BoardColumn, BoardIssue, BoardTask, BotProject } from "@disruptive/contracts";
import type { BotsApiRequest, BotsApiResponse } from "@disruptive/desktop";
import { createI18n, I18nProvider, type Locale } from "@disruptive/i18n";
import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { BoardNavigate, BoardScreen } from "../../src/bots/BoardPage.tsx";
import { boardApi, createBoardController } from "../../src/lib/bots/board.ts";
import { BotProjectsProvider, createBotProjectsController } from "../../src/lib/bots/projects.ts";
import { BotRosterProvider, createBotRosterController } from "../../src/lib/bots/roster.ts";
import { BOT_DEPLOY, BOT_TESS } from "./bots-form.tsx";

export const PROJECT_ID = "b0b0b0b0-0000-4000-8000-000000000001";
export const COL = {
  todo: "c0100000-0000-4000-8000-000000000001",
  in_progress: "c0100000-0000-4000-8000-000000000002",
  in_review: "c0100000-0000-4000-8000-000000000003",
  done: "c0100000-0000-4000-8000-000000000004",
} as const;

export const PROJECT: BotProject = {
  id: PROJECT_ID,
  name: "Loja",
  description: "",
  context: "",
  personal: false,
  botIds: [BOT_TESS.id],
  repos: [{ id: "d0d0d0d0-0000-4000-8000-000000000001", repo: "acme/site", createdAt: "2026-12-15T10:00:00.000Z" }],
  updatedAt: "2026-12-15T10:00:00.000Z",
};

export const COLUMNS: BoardColumn[] = [
  { id: COL.todo, projectId: PROJECT_ID, slug: "todo", name: "A fazer", position: 0, isDone: false },
  { id: COL.in_progress, projectId: PROJECT_ID, slug: "in_progress", name: "Em andamento", position: 1, isDone: false },
  { id: COL.in_review, projectId: PROJECT_ID, slug: "in_review", name: "Em revisão", position: 2, isDone: false },
  { id: COL.done, projectId: PROJECT_ID, slug: "done", name: "Feito", position: 3, isDone: true },
];

export const taskId = (n: number) => `aaaa0000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export function task(n: number, title: string, column: string, position: number, extra: Partial<BoardTask> = {}) {
  return {
    id: taskId(n),
    projectId: PROJECT_ID,
    columnId: column,
    title,
    description: "",
    position,
    assignedBotId: null,
    conversationId: null,
    githubRepo: null,
    githubIssueNumber: null,
    githubIssueUrl: null,
    githubPrNumber: null,
    githubPrUrl: null,
    version: 1,
    createdAt: "2026-12-15T10:00:00.000Z",
    updatedAt: "2026-12-15T10:00:00.000Z",
    ...extra,
  } satisfies BoardTask;
}

export const ISSUES: BoardIssue[] = [
  {
    repo: "acme/site",
    number: 12,
    title: "Login quebra no Safari",
    url: "https://github.com/acme/site/issues/12",
    untrusted: true,
  },
  {
    repo: "acme/site",
    number: 13,
    title: '<img src=x onerror="alert(1)">',
    url: "https://github.com/acme/site/issues/13",
    untrusted: true,
  },
];

type Failure = (request: BotsApiRequest) => unknown;

/**
 * In-memory board server with the rules of `apps/bots-server/src/board/store.ts`: stable order
 * `(columnId, position, id)`, `version` checked on PATCH, the other tasks of a column renumbered (and their version
 * bumped) on a move.
 */
export function boardServer(options: { readonly tasks?: BoardTask[]; readonly pageSize?: number } = {}) {
  const calls: BotsApiRequest[] = [];
  const state = { tasks: [...(options.tasks ?? [])], fail: undefined as Failure | undefined, hang: false };
  let next = 100;
  const ordered = () =>
    [...state.tasks].sort(
      (a, b) => a.columnId.localeCompare(b.columnId) || a.position - b.position || a.id.localeCompare(b.id),
    );
  const siblings = (column: string, except?: string) =>
    ordered().filter((item) => item.columnId === column && item.id !== except);
  const replace = (updated: BoardTask) => {
    state.tasks = state.tasks.map((item) => (item.id === updated.id ? updated : item));
  };

  const transport = async (request: BotsApiRequest): Promise<BotsApiResponse> => {
    calls.push(request);
    const failure = state.fail?.(request);
    if (failure !== undefined) throw failure;
    const url = new URL(`http://board${request.path}`);
    const parts = url.pathname.split("/").filter(Boolean);
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (request.method === "GET" && parts[2] === "board") {
      if (state.hang) return new Promise(() => {});
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 50), options.pageSize ?? 100);
      const after = url.searchParams.get("after");
      const start = after === null ? 0 : Number(after.slice(1));
      const all = ordered();
      const page = all.slice(start, start + limit);
      const more = start + limit < all.length;
      return { status: 200, body: { columns: COLUMNS, tasks: page, nextCursor: more ? `c${start + limit}` : null } };
    }
    if (request.method === "GET" && parts[2] === "github-issues") {
      const query = (url.searchParams.get("query") ?? "").toLowerCase();
      const items = ISSUES.filter((issue) => `#${issue.number} ${issue.title}`.toLowerCase().includes(query));
      return { status: 200, body: { items: url.searchParams.get("page") === "1" ? items : [] } };
    }
    if (request.method === "POST" && parts[2] === "tasks") {
      const github = body.githubIssue as { repo: string; number: number } | undefined;
      const issue = github && ISSUES.find((item) => item.number === github.number);
      const column = body.startBot ? COL.in_progress : ((body.columnId as string | undefined) ?? COL.todo);
      const created = task(
        next++,
        (body.title as string | undefined) ?? issue?.title ?? "",
        column,
        siblings(column).length,
        {
          description: (body.description as string | undefined) ?? "",
          assignedBotId: (body.assignedBotId as string | undefined) ?? null,
          ...(issue ? { githubRepo: issue.repo, githubIssueNumber: issue.number, githubIssueUrl: issue.url } : {}),
        },
      );
      state.tasks.push(created);
      return { status: 201, body: created };
    }
    if (request.method === "PATCH" && parts[2] === "tasks") {
      const old = state.tasks.find((item) => item.id === parts[3]);
      if (!old) throw { code: "not_found" };
      if (old.version !== body.version) throw { code: "conflict" };
      const column = (body.columnId as string | undefined) ?? old.columnId;
      let position = old.position;
      if (column !== old.columnId || body.position !== undefined) {
        const others = siblings(column, old.id);
        position = Math.min((body.position as number | undefined) ?? others.length, others.length);
        for (const [i, sibling] of others.entries()) {
          const at = i >= position ? i + 1 : i;
          if (sibling.position !== at) replace({ ...sibling, position: at, version: sibling.version + 1 });
        }
      }
      const updated: BoardTask = {
        ...old,
        title: (body.title as string | undefined) ?? old.title,
        description: (body.description as string | undefined) ?? old.description,
        columnId: column,
        position,
        assignedBotId: body.assignedBotId === undefined ? old.assignedBotId : (body.assignedBotId as string | null),
        version: old.version + 1,
      };
      replace(updated);
      return { status: 200, body: updated };
    }
    if (request.method === "DELETE" && parts[2] === "tasks") {
      state.tasks = state.tasks.filter((item) => item.id !== parts[3]);
      return { status: 204, body: null };
    }
    throw { code: "not_found" };
  };
  return { calls, state, transport };
}

export function boardController(transport: (request: BotsApiRequest) => Promise<BotsApiResponse>) {
  const call = async <T,>(request: BotsApiRequest, decode: (raw: unknown) => T) =>
    decode((await transport(request)).body);
  let n = 0;
  return createBoardController({
    api: boardApi(call, () => `1c7a2d2f-7d3c-4e2b-8b8f-${String(++n).padStart(12, "0")}`),
  });
}

export function mountBoard(
  controller: ReturnType<typeof boardController>,
  options: { readonly projectId?: string; readonly locale?: Locale; readonly projects?: BotProject[] } = {},
) {
  const visited: string[] = [];
  const roster = createBotRosterController({
    api: undefined,
    initialItems: [BOT_TESS, BOT_DEPLOY],
    initialConnection: "connected",
  });
  const projects = createBotProjectsController({ api: undefined, initialItems: options.projects ?? [PROJECT] });
  const view = mount(() => (
    <I18nProvider i18n={createI18n({ locale: options.locale ?? "pt-BR" })}>
      <BotRosterProvider controller={roster}>
        <BotProjectsProvider controller={projects}>
          <BoardNavigate value={(path) => visited.push(path)}>
            <BoardScreen projectId={options.projectId} board={controller} debounceMs={0} />
          </BoardNavigate>
        </BotProjectsProvider>
      </BotRosterProvider>
    </I18nProvider>
  ));
  return { ...view, visited };
}
