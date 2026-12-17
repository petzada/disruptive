/**
 * Quadro de tarefas (spec M3-06 [3.6.2]): the board of a bot project (Pessoal included), at
 * `/bot-projects/:projectId/board` and, with a project picker, at `/board`.
 *
 * - Columns in order, each with its tasks; a card shows the bot it is assigned to, the linked issue and PR (links
 *   open outside the app) and marks a title imported from GitHub as external content.
 * - Create, edit and delete tasks; add, rename, reorder and delete columns.
 * - Moving is 100% keyboard: Alt+←/→ change column, Alt+↑/↓ change the order, and the card menu has
 *   "Mover para…". Dragging a card onto a column also works.
 * - States: loading, empty, network error with "Tentar de novo"; a 409 reloads the latest board and says so.
 * Everything from the server is rendered as text.
 */
import type { Bot } from "@disruptive/contracts";
import type { BotsErrorCode } from "@disruptive/desktop";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import {
  Badge,
  BotFace,
  Button,
  Dialog,
  Icon,
  Input,
  Menu,
  MenuContent,
  MenuGroup,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Spinner,
} from "@disruptive/ui";
import { useNavigate, useParams } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  Match,
  onCleanup,
  Show,
  Switch,
  useContext,
} from "solid-js";
import { botPresence } from "../lib/bots/api.ts";
import {
  type BoardApi,
  type BoardColumn,
  type BoardController,
  type BoardTask,
  columnSlug,
  githubHref,
  type MoveDirection,
  moveKey,
  moveTarget,
  tasksOf,
  useBoard,
} from "../lib/bots/board.ts";
import { type BotProject, useBotProjects } from "../lib/bots/projects.ts";
import { useBotRoster } from "../lib/bots/roster.ts";
import { LinkOut, TaskDialog, type TaskDraft } from "./TaskDialog.tsx";

/** Path of the board of a project. */
export const boardPath = (projectId: string) => `/bot-projects/${encodeURIComponent(projectId)}/board`;

/** The four columns the server creates, by slug, with the name it gives them. */
const DEFAULT_COLUMNS: Readonly<Record<string, { readonly name: string; readonly key: TranslationKey }>> = {
  todo: { name: "A fazer", key: "board.columns.todo" },
  in_progress: { name: "Em andamento", key: "board.columns.in_progress" },
  in_review: { name: "Em revisão", key: "board.columns.in_review" },
  done: { name: "Feito", key: "board.columns.done" },
};

const MOVE_SHORTCUTS = "Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown";

/** Clear message for a failed board request. */
export function boardErrorKey(code: BotsErrorCode): TranslationKey {
  switch (code) {
    case "conflict":
      return "board.conflict";
    case "forbidden":
      return "board.errors.forbidden";
    case "not_found":
      return "board.errors.gone";
    case "invalid_input":
      return "board.errors.invalid";
    case "unavailable":
    case "network":
    case "not_paired":
      return "board.errors.offline";
    default:
      return "board.errors.generic";
  }
}

/** Navigation of the screen, injected so it also renders outside the router (tests). */
export const BoardNavigate = createContext<(path: string) => void>(() => {});

export function BoardPage(): JSX.Element {
  const params = useParams<{ projectId?: string }>();
  const navigate = useNavigate();
  return (
    <BoardNavigate value={(path) => navigate(path)}>
      <BoardScreen projectId={params.projectId === undefined ? undefined : decodeURIComponent(params.projectId)} />
    </BoardNavigate>
  );
}

export interface BoardScreenProps {
  /** Without a project (`/board`), the first active project shows and the picker changes it. */
  readonly projectId?: string | undefined;
  readonly board?: BoardController | undefined;
  /** Wait of the issue search (tests). */
  readonly debounceMs?: number | undefined;
}

type DialogState =
  | { readonly kind: "task"; readonly taskId?: string | undefined; readonly columnId?: string | undefined }
  | { readonly kind: "deleteTask"; readonly taskId: string }
  | { readonly kind: "column"; readonly columnId?: string | undefined }
  | { readonly kind: "deleteColumn"; readonly columnId: string };

/** Projects of the picker: named ones A→Z, Pessoal last, archived out. */
function activeProjects(items: readonly BotProject[]): BotProject[] {
  const collator = new Intl.Collator(undefined, { sensitivity: "base" });
  return items
    .filter((project) => project.archivedAt === undefined)
    .sort(
      (a, b) => Number(a.personal) - Number(b.personal) || collator.compare(a.name, b.name) || a.id.localeCompare(b.id),
    );
}

export function BoardScreen(props: BoardScreenProps): JSX.Element {
  const i18n = useI18n();
  const navigate = useContext(BoardNavigate);
  const projects = useBotProjects();
  const contextBoard = useBoard();
  const board = () => props.board ?? contextBoard;
  const pickerId = `bd-project-${createUniqueId()}`;
  const available = createMemo(() => activeProjects(projects?.state.items ?? []));
  const projectId = createMemo(() => (props.projectId ?? available()[0]?.id)?.toLowerCase());
  const project = createMemo(() => {
    const id = projectId();
    return id === undefined ? undefined : projects?.byId(id);
  });
  const projectName = () => {
    const current = project();
    if (current === undefined) return "";
    return current.personal ? i18n.t("botProjects.personal") : current.name;
  };

  // The board lives on the VPS: fetch it whenever another project shows.
  createEffect(
    () => projectId(),
    (id) => {
      if (id !== undefined) void board()?.open(id);
    },
  );

  const projectsStatus = () => projects?.state.status ?? "ready";

  return (
    <div class="ap-page bd-page">
      <header class="thread-head ap-page-head">
        <Icon name="list-check" />
        <div class="who">
          <b class="ellipsis">
            <Show when={project()} fallback={i18n.t("board.title")}>
              {i18n.t("board.titleIn", { project: projectName() })}
            </Show>
          </b>
          <span class="cap">{i18n.t("board.subtitle", { count: board()?.state.tasks.length ?? 0 })}</span>
        </div>
        <span class="ap-head-spacer" />
        <Show when={available().length > 0}>
          <label class="bd-picker" for={pickerId}>
            <span class="cap">{i18n.t("board.projectLabel")}</span>
            <select
              id={pickerId}
              class="text"
              value={projectId() ?? ""}
              onChange={(event) => navigate(boardPath(event.currentTarget.value))}
            >
              <For each={available()}>
                {(item) => (
                  <option value={item.id}>{item.personal ? i18n.t("botProjects.personal") : item.name}</option>
                )}
              </For>
            </select>
          </label>
        </Show>
        <Show when={project()}>
          {(current) => (
            <Button
              size="sm"
              variant="ghost"
              icon="folder"
              onClick={() => navigate(`/bot-projects/${encodeURIComponent(current().id)}`)}
            >
              {i18n.t("board.openProject")}
            </Button>
          )}
        </Show>
      </header>
      <Switch>
        <Match when={board() === undefined}>
          <div class="bot-empty-page" role="alert">
            <Icon name="plug-x" />
            <h1>{i18n.t("board.unavailable")}</h1>
          </div>
        </Match>
        <Match when={projectId() === undefined && (projectsStatus() === "loading" || projectsStatus() === "idle")}>
          <div class="bot-empty-page" role="status">
            <Spinner label={i18n.t("board.loading")} />
            <span class="muted small">{i18n.t("board.loading")}</span>
          </div>
        </Match>
        <Match when={projectId() === undefined}>
          <div class="bot-empty-page">
            <Icon name="folder" />
            <h1>{i18n.t("board.noProjects")}</h1>
          </div>
        </Match>
        <Match when={board()}>
          {(controller) => <BoardView board={controller()} project={project()} debounceMs={props.debounceMs} />}
        </Match>
      </Switch>
    </div>
  );
}

function BoardView(props: {
  readonly board: BoardController;
  readonly project: BotProject | undefined;
  readonly debounceMs?: number | undefined;
}): JSX.Element {
  const i18n = useI18n();
  const roster = useBotRoster();
  const hintId = `bd-keys-${createUniqueId()}`;
  const [busy, setBusy] = createSignal(false);
  const [feedback, setFeedback] = createSignal<TranslationKey>();
  const [dialogError, setDialogError] = createSignal<TranslationKey>();
  const [dialogNotice, setDialogNotice] = createSignal(false);
  const [announcement, setAnnouncement] = createSignal("");
  const [dialog, setDialog] = createSignal<DialogState>();
  const [columnName, setColumnName] = createSignal("");
  const [columnTried, setColumnTried] = createSignal(false);
  let returnFocus: HTMLElement | undefined;
  /** The task as the dialog opened it: an edit sends only the fields changed since then. */
  let baseline: BoardTask | undefined;
  let dragging: string | undefined;

  const state = () => props.board.state;
  const offline = () => roster !== undefined && roster.state.connection !== "connected";
  const snapshot = () => ({ columns: state().columns, tasks: state().tasks });
  const lanes = createMemo(() =>
    state().columns.map((column) => ({ column, tasks: tasksOf(state().tasks, column.id) })),
  );
  const bots = createMemo(() => {
    const linked = props.project?.botIds ?? [];
    return (roster?.state.items ?? [])
      .filter((bot) => linked.includes(bot.id))
      .map((bot) => ({ id: bot.id, name: bot.name }));
  });
  const repos = createMemo(() => (props.project?.repos ?? []).map((item) => item.repo));
  const nameOf = (column: BoardColumn | undefined) => {
    if (column === undefined) return "";
    const known = DEFAULT_COLUMNS[column.slug];
    return known !== undefined && known.name === column.name ? i18n.t(known.key) : column.name;
  };
  const columnById = (id: string | undefined) => state().columns.find((column) => column.id === id);
  const taskById = (id: string | undefined) => state().tasks.find((task) => task.id === id);

  /**
   * Puts focus on the card of `id` (or on `fallback`) once the board settled: a reload rebuilds the cards and the
   * dialog's focus scope gives focus back on its own after unmounting, so it is placed again a few times.
   * The retries stop when another dialog opens or the page unmounts, so they never pull focus out of it.
   */
  let focusRun = 0;
  const cancelFocus = () => {
    focusRun += 1;
  };
  onCleanup(cancelFocus);
  const placeFocus = (id: string | undefined, fallback?: HTMLElement) => {
    const run = ++focusRun;
    const place = () => {
      if (run !== focusRun) return;
      const card =
        id === undefined
          ? undefined
          : document.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(id)}"] .bd-card-open`);
      const target = card ?? (fallback?.isConnected ? fallback : undefined);
      if (target !== undefined && document.activeElement !== target) target.focus();
    };
    queueMicrotask(place);
    for (const wait of [0, 50, 120]) setTimeout(place, wait);
  };
  const focusTask = (id: string) => placeFocus(id);

  const openDialog = (next: DialogState) => {
    cancelFocus();
    if (document.activeElement instanceof HTMLElement) returnFocus = document.activeElement;
    setDialogError(undefined);
    setDialogNotice(false);
    setColumnTried(false);
    if (next.kind === "column") setColumnName(columnById(next.columnId)?.name ?? "");
    baseline = next.kind === "task" ? taskById(next.taskId) : undefined;
    setDialog(next);
  };
  const closeDialog = (focusId?: string) => {
    const back = returnFocus;
    returnFocus = undefined;
    setDialog(undefined);
    placeFocus(focusId, back);
  };

  /** Runs a write; a failure turns into a message (409 is the board notice, set by the store). */
  async function write<T>(run: (api: BoardApi, projectId: string) => Promise<T>, where: "page" | "dialog" = "page") {
    if (busy()) return undefined;
    setBusy(true);
    setFeedback(undefined);
    setDialogError(undefined);
    try {
      const result = await props.board.mutate(run);
      if (!result.ok && result.error.code !== "conflict") {
        if (where === "dialog") setDialogError(boardErrorKey(result.error.code));
        else setFeedback(boardErrorKey(result.error.code));
      }
      return result;
    } finally {
      setBusy(false);
    }
  }

  async function move(task: BoardTask, to: MoveDirection | { columnId: string }) {
    if (offline() || busy()) return;
    const target: { columnId?: string; position?: number } | undefined =
      typeof to === "string" ? moveTarget(snapshot(), task, to) : to;
    if (target === undefined || (target.columnId === task.columnId && target.position === undefined)) {
      setAnnouncement(i18n.t("board.card.edge", { title: task.title }));
      return;
    }
    const result = await write((api, projectId) => api.patchTask(projectId, task, target));
    if (result?.ok) {
      // The answer of the PATCH says where the task landed (`position` counts from 0).
      setAnnouncement(
        i18n.t("board.card.moved", {
          title: result.data.title,
          column: nameOf(columnById(result.data.columnId)),
          position: result.data.position + 1,
        }),
      );
    }
    if (result !== undefined) focusTask(task.id);
  }

  async function saveTask(draft: TaskDraft, taskId: string | undefined) {
    const current = taskById(taskId);
    if (taskId !== undefined && current === undefined) {
      setDialogError("board.errors.gone");
      return;
    }
    const result =
      current === undefined
        ? await write(
            (api, projectId) =>
              api.createTask(projectId, {
                ...(draft.title.trim() === "" ? {} : { title: draft.title.trim() }),
                ...(draft.description === "" ? {} : { description: draft.description }),
                ...(draft.startBot ? {} : { columnId: draft.columnId }),
                ...(draft.botId === "" ? {} : { assignedBotId: draft.botId }),
                ...(draft.issue === undefined
                  ? {}
                  : { githubIssue: { repo: draft.issue.repo, number: draft.issue.number } }),
                ...(draft.startBot && draft.botId !== "" ? { startBot: true } : {}),
              }),
            "dialog",
          )
        : await (async () => {
            // Compared with the task as it was when the dialog opened, so a field changed elsewhere (by a bot)
            // and left alone here is never sent back over it.
            const base = baseline ?? current;
            const patch = {
              ...(draft.title.trim() !== base.title ? { title: draft.title.trim() } : {}),
              ...(draft.description !== base.description ? { description: draft.description } : {}),
              ...(draft.columnId !== base.columnId ? { columnId: draft.columnId } : {}),
              ...(draft.botId !== (base.assignedBotId ?? "")
                ? { assignedBotId: draft.botId === "" ? null : draft.botId }
                : {}),
            };
            if (Object.keys(patch).length === 0) return { ok: true as const, data: current };
            return write((api, projectId) => api.patchTask(projectId, current, patch), "dialog");
          })();

    if (result === undefined) return;
    if (result.ok) {
      setAnnouncement(i18n.t(current === undefined ? "board.created" : "board.saved", { title: result.data.title }));
      closeDialog(result.data.id);
      return;
    }
    if (result.error.code === "conflict") {
      // The board is the latest now; the draft stays so nothing typed is lost.
      props.board.dismissConflict();
      if (taskById(taskId) === undefined && taskId !== undefined) setDialogError("board.errors.gone");
      else setDialogNotice(true);
    }
  }

  async function removeTask(taskId: string) {
    const result = await write((api, projectId) => api.removeTask(projectId, taskId));
    if (result?.ok || result?.error.code === "not_found") {
      setAnnouncement(i18n.t("board.deleted"));
      closeDialog();
    } else if (result !== undefined) closeDialog(taskId);
  }

  async function saveColumn(columnId: string | undefined) {
    setColumnTried(true);
    const name = columnName().trim();
    if (name === "" || name.length > 60) return;
    const result = await write(
      (api, projectId) =>
        columnId === undefined
          ? api.createColumn(projectId, {
              name,
              slug: columnSlug(
                name,
                state().columns.map((column) => column.slug),
              ),
            })
          : api.patchColumn(projectId, columnId, { name }),
      "dialog",
    );
    if (result?.ok) closeDialog();
    else if (result?.error.code === "conflict") {
      props.board.dismissConflict();
      setDialogError("board.column.taken");
    }
  }

  async function moveColumn(column: BoardColumn, step: -1 | 1) {
    const index = state().columns.findIndex((item) => item.id === column.id);
    const next = index + step;
    if (index === -1 || next < 0 || next >= state().columns.length) return;
    await write((api, projectId) => api.patchColumn(projectId, column.id, { position: next }));
  }

  async function removeColumn(columnId: string) {
    const result = await write((api, projectId) => api.removeColumn(projectId, columnId), "dialog");
    if (result?.ok) closeDialog();
    else if (result?.error.code === "conflict") {
      props.board.dismissConflict();
      setDialogError("board.column.notEmpty");
    }
  }

  const loadIssues = async (repo: string, query: string, page: number) => {
    const api = props.board.api;
    const projectId = state().projectId;
    if (api === undefined || projectId === undefined) throw { code: "unavailable" };
    return api.issues(projectId, repo, query, page);
  };

  return (
    <>
      <div class="bd-toolbar">
        <p class="cap bd-keys" id={hintId}>
          <Icon name="keyboard" /> {i18n.t("board.keysHint")}
        </p>
        <span class="ap-head-spacer" />
        <Button size="sm" variant="ghost" icon="refresh" disabled={busy()} onClick={() => void props.board.load()}>
          {i18n.t("board.refresh")}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          icon="plus"
          disabled={busy() || offline() || state().status !== "ready"}
          onClick={() => openDialog({ kind: "column" })}
        >
          {i18n.t("board.newColumn")}
        </Button>
        <Button
          size="sm"
          variant="primary"
          icon="plus"
          disabled={busy() || offline() || state().status !== "ready" || state().columns.length === 0}
          onClick={() => openDialog({ kind: "task" })}
        >
          {i18n.t("board.newTask")}
        </Button>
      </div>
      <p class="visually-hidden" role="status" aria-live="polite">
        {announcement()}
      </p>
      <Show when={offline()}>
        <div class="notice bd-notice" role="status">
          <Icon name="plug-x" />
          <span class="notice-text">{i18n.t("board.offline")}</span>
        </div>
      </Show>
      <Show when={state().conflict}>
        <div class="notice bd-notice" role="alert">
          <Icon name="refresh" />
          <span class="notice-text">{i18n.t("board.conflict")}</span>
          <Button size="sm" variant="ghost" onClick={() => props.board.dismissConflict()}>
            {i18n.t("board.dismiss")}
          </Button>
        </div>
      </Show>
      <Show when={feedback()}>
        {(key) => (
          <div class="notice danger bd-notice" role="alert">
            <Icon name="alert-circle" />
            <span class="notice-text">{i18n.t(key())}</span>
          </div>
        )}
      </Show>
      <Switch>
        <Match when={state().status === "loading" || state().status === "idle"}>
          <div class="bot-empty-page" role="status">
            <Spinner label={i18n.t("board.loading")} />
            <span class="muted small">{i18n.t("board.loading")}</span>
          </div>
        </Match>
        <Match when={state().status === "error"}>
          <div class="bot-empty-page" role="alert">
            <Icon name="alert-circle" />
            <h1>{i18n.t("board.loadFailed")}</h1>
            <p class="muted">{i18n.t(boardErrorKey(state().error ?? "protocol"))}</p>
            <Button variant="secondary" icon="refresh" onClick={() => void props.board.load()}>
              {i18n.t("board.retry")}
            </Button>
          </div>
        </Match>
        <Match when={true}>
          <Show when={state().tasks.length === 0}>
            <div class="bd-empty" role="status">
              <Icon name="list-check" />
              <span>{i18n.t("board.empty")}</span>
            </div>
          </Show>
          <div class="bd-columns">
            <For each={lanes()}>
              {(lane) => (
                <section
                  class="bd-col"
                  data-column-id={lane.column.id}
                  aria-labelledby={`bd-col-${lane.column.id}`}
                  onDragOver={(event) => {
                    if (dragging !== undefined) event.preventDefault();
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    const task = taskById(dragging);
                    dragging = undefined;
                    if (task !== undefined && task.columnId !== lane.column.id)
                      void move(task, { columnId: lane.column.id });
                  }}
                >
                  <header class="bd-col-head">
                    <h2 class="bd-col-name ellipsis" id={`bd-col-${lane.column.id}`}>
                      {nameOf(lane.column)}
                    </h2>
                    <span class="bd-col-count">{i18n.t("board.columnCount", { count: lane.tasks.length })}</span>
                    <Show when={lane.column.isDone}>
                      <Badge tone="success">{i18n.t("board.column.done")}</Badge>
                    </Show>
                    <span class="ap-head-spacer" />
                    <Menu placement="bottom-end">
                      <MenuTrigger
                        size="sm"
                        variant="ghost"
                        icon="dots"
                        aria-label={i18n.t("board.column.actions", { name: nameOf(lane.column) })}
                        disabled={busy() || offline()}
                      />
                      <MenuContent>
                        <MenuItem icon="plus" onSelect={() => openDialog({ kind: "task", columnId: lane.column.id })}>
                          {i18n.t("board.column.addTask")}
                        </MenuItem>
                        <MenuItem
                          icon="pencil"
                          onSelect={() => openDialog({ kind: "column", columnId: lane.column.id })}
                        >
                          {i18n.t("board.column.rename")}
                        </MenuItem>
                        <MenuItem
                          icon="arrow-left"
                          disabled={state().columns[0]?.id === lane.column.id}
                          onSelect={() => void moveColumn(lane.column, -1)}
                        >
                          {i18n.t("board.column.moveLeft")}
                        </MenuItem>
                        <MenuItem
                          icon="switch-horizontal"
                          disabled={state().columns.at(-1)?.id === lane.column.id}
                          onSelect={() => void moveColumn(lane.column, 1)}
                        >
                          {i18n.t("board.column.moveRight")}
                        </MenuItem>
                        <MenuSeparator />
                        <MenuItem
                          icon="trash"
                          destructive
                          onSelect={() => openDialog({ kind: "deleteColumn", columnId: lane.column.id })}
                        >
                          {i18n.t("board.column.delete")}
                        </MenuItem>
                      </MenuContent>
                    </Menu>
                  </header>
                  <ol class="bd-list" aria-labelledby={`bd-col-${lane.column.id}`}>
                    <For each={lane.tasks} fallback={<li class="bd-col-empty cap">{i18n.t("board.columnEmpty")}</li>}>
                      {(task) => (
                        <TaskCard
                          task={task}
                          columns={state().columns}
                          nameOf={nameOf}
                          bot={(id) => roster?.byId(id)}
                          hintId={hintId}
                          disabled={busy() || offline()}
                          onMove={(to) => void move(task, to)}
                          onEdit={() => openDialog({ kind: "task", taskId: task.id })}
                          onDelete={() => openDialog({ kind: "deleteTask", taskId: task.id })}
                          onDragStart={() => {
                            dragging = task.id;
                          }}
                        />
                      )}
                    </For>
                  </ol>
                </section>
              )}
            </For>
          </div>
        </Match>
      </Switch>

      <Show when={dialog()?.kind === "task" ? (dialog() as Extract<DialogState, { kind: "task" }>) : undefined}>
        {(current) => (
          <TaskDialog
            task={taskById(current().taskId)}
            columns={state().columns}
            columnName={nameOf}
            defaultColumnId={current().columnId}
            bots={bots()}
            repos={repos()}
            busy={busy()}
            disabled={offline()}
            error={dialogError() === undefined ? undefined : i18n.t(dialogError() as TranslationKey)}
            notice={dialogNotice() ? i18n.t("board.dialog.conflict") : undefined}
            loadIssues={loadIssues}
            debounceMs={props.debounceMs}
            onSubmit={(draft) => void saveTask(draft, current().taskId)}
            onClose={() => closeDialog(current().taskId)}
          />
        )}
      </Show>
      <Show
        when={dialog()?.kind === "deleteTask" ? (dialog() as Extract<DialogState, { kind: "deleteTask" }>) : undefined}
      >
        {(current) => (
          <Dialog
            open
            onOpenChange={(open) => {
              if (!open) closeDialog(current().taskId);
            }}
            dismissible={!busy()}
            title={i18n.t("board.delete.title", { title: taskById(current().taskId)?.title ?? "" })}
            description={i18n.t("board.delete.text")}
            actions={
              <>
                <Button disabled={busy()} onClick={() => closeDialog(current().taskId)}>
                  {i18n.t("board.delete.cancel")}
                </Button>
                <Button
                  variant="danger"
                  loading={busy()}
                  disabled={offline()}
                  onClick={() => void removeTask(current().taskId)}
                >
                  {i18n.t("board.delete.confirm")}
                </Button>
              </>
            }
          />
        )}
      </Show>
      <Show when={dialog()?.kind === "column" ? (dialog() as Extract<DialogState, { kind: "column" }>) : undefined}>
        {(current) => (
          <Dialog
            open
            onOpenChange={(open) => {
              if (!open) closeDialog();
            }}
            dismissible={!busy()}
            title={i18n.t(current().columnId === undefined ? "board.column.createTitle" : "board.column.renameTitle")}
            actions={
              <>
                <Button variant="ghost" disabled={busy()} onClick={() => closeDialog()}>
                  {i18n.t("board.column.cancel")}
                </Button>
                <Button
                  variant="primary"
                  loading={busy()}
                  disabled={offline()}
                  onClick={() => void saveColumn(current().columnId)}
                >
                  {i18n.t(current().columnId === undefined ? "board.column.create" : "board.column.save")}
                </Button>
              </>
            }
          >
            <form
              class="bd-form"
              onSubmit={(event) => {
                event.preventDefault();
                void saveColumn(current().columnId);
              }}
            >
              <Input
                label={i18n.t("board.column.name")}
                value={columnName()}
                maxlength={60}
                error={columnTried() && columnName().trim() === "" ? i18n.t("board.column.nameRequired") : undefined}
                onInput={(event) => setColumnName(event.currentTarget.value)}
              />
              <Show when={dialogError()}>
                {(key) => (
                  <div class="notice danger" role="alert">
                    <Icon name="alert-circle" />
                    <span class="notice-text">{i18n.t(key())}</span>
                  </div>
                )}
              </Show>
            </form>
          </Dialog>
        )}
      </Show>
      <Show
        when={
          dialog()?.kind === "deleteColumn" ? (dialog() as Extract<DialogState, { kind: "deleteColumn" }>) : undefined
        }
      >
        {(current) => (
          <Dialog
            open
            onOpenChange={(open) => {
              if (!open) closeDialog();
            }}
            dismissible={!busy()}
            title={i18n.t("board.column.deleteTitle", {
              name: nameOf(columnById(current().columnId)),
            })}
            description={i18n.t("board.column.deleteText")}
            actions={
              <>
                <Button disabled={busy()} onClick={() => closeDialog()}>
                  {i18n.t("board.column.cancel")}
                </Button>
                <Button
                  variant="danger"
                  loading={busy()}
                  disabled={offline()}
                  onClick={() => void removeColumn(current().columnId)}
                >
                  {i18n.t("board.column.delete")}
                </Button>
              </>
            }
          >
            <Show when={dialogError()}>
              {(key) => (
                <div class="notice danger" role="alert">
                  <Icon name="alert-circle" />
                  <span class="notice-text">{i18n.t(key())}</span>
                </div>
              )}
            </Show>
          </Dialog>
        )}
      </Show>
    </>
  );
}

interface TaskCardProps {
  readonly task: BoardTask;
  readonly columns: readonly BoardColumn[];
  readonly nameOf: (column: BoardColumn) => string;
  readonly bot: (id: string) => Bot | undefined;
  readonly hintId: string;
  readonly disabled: boolean;
  readonly onMove: (to: MoveDirection | { columnId: string }) => void;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
  readonly onDragStart: () => void;
}

function TaskCard(props: TaskCardProps): JSX.Element {
  const i18n = useI18n();
  const assigned = () => (props.task.assignedBotId ? props.bot(props.task.assignedBotId) : undefined);
  const external = () => props.task.githubRepo !== null;
  return (
    <li
      class="bd-card"
      data-task-id={props.task.id}
      draggable={props.disabled ? "false" : "true"}
      onDragStart={(event) => {
        event.dataTransfer?.setData("text/plain", props.task.id);
        props.onDragStart();
      }}
      onKeyDown={(event) => {
        const direction = moveKey(event);
        if (direction === undefined) return;
        event.preventDefault();
        if (!props.disabled) props.onMove(direction);
      }}
    >
      <div class="bd-card-top">
        <button
          type="button"
          class="bd-card-open"
          aria-keyshortcuts={MOVE_SHORTCUTS}
          aria-describedby={props.hintId}
          aria-label={i18n.t("board.card.open", { title: props.task.title })}
          onClick={() => props.onEdit()}
        >
          {props.task.title}
        </button>
        <Menu placement="bottom-end">
          <MenuTrigger
            size="sm"
            variant="ghost"
            icon="dots"
            aria-label={i18n.t("board.card.actions", { title: props.task.title })}
            disabled={props.disabled}
          />
          <MenuContent>
            <MenuGroup label={i18n.t("board.card.moveTo")}>
              <For each={props.columns}>
                {(column) => (
                  <MenuItem
                    icon="switch-horizontal"
                    disabled={column.id === props.task.columnId}
                    onSelect={() => props.onMove({ columnId: column.id })}
                  >
                    {props.nameOf(column)}
                  </MenuItem>
                )}
              </For>
            </MenuGroup>
            <MenuSeparator />
            <MenuItem icon="arrow-up" shortcut="Alt ↑" onSelect={() => props.onMove("up")}>
              {i18n.t("board.card.moveUp")}
            </MenuItem>
            <MenuItem icon="arrow-down" shortcut="Alt ↓" onSelect={() => props.onMove("down")}>
              {i18n.t("board.card.moveDown")}
            </MenuItem>
            <MenuSeparator />
            <MenuItem icon="pencil" onSelect={() => props.onEdit()}>
              {i18n.t("board.card.edit")}
            </MenuItem>
            <MenuItem icon="trash" destructive onSelect={() => props.onDelete()}>
              {i18n.t("board.card.delete")}
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
      <div class="bd-card-meta">
        <Show when={props.task.assignedBotId}>
          <Show when={assigned()} fallback={<Badge>{i18n.t("board.card.unknownBot")}</Badge>}>
            {(bot) => (
              <span class="bd-bot" title={i18n.t("board.card.bot", { name: bot().name })}>
                <BotFace
                  color={bot().face.color}
                  accessory={bot().face.accessory}
                  state={botPresence(bot().status)}
                  size="sm"
                  decorative
                />
                <span class="visually-hidden">{i18n.t("board.card.bot", { name: bot().name })}</span>
                <span aria-hidden="true">{bot().name}</span>
              </span>
            )}
          </Show>
        </Show>
        <Show when={props.task.githubIssueNumber}>
          {(number) => (
            <span class="bd-link-row">
              <Icon name="circle-dot" />
              <LinkOut href={githubHref(props.task.githubIssueUrl)}>
                {i18n.t("board.card.issue", { number: number(), repo: props.task.githubRepo ?? "" })}
              </LinkOut>
            </span>
          )}
        </Show>
        <Show when={props.task.githubPrNumber}>
          {(number) => (
            <span class="bd-link-row">
              <Icon name="git-pull-request" />
              <LinkOut href={githubHref(props.task.githubPrUrl)}>
                {i18n.t("board.card.pr", { number: number() })}
              </LinkOut>
            </span>
          )}
        </Show>
        <Show when={external()}>
          <Badge tone="warn" title={i18n.t("board.card.externalHint")}>
            {i18n.t("board.card.external")}
          </Badge>
        </Show>
      </div>
    </li>
  );
}
