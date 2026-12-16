/**
 * Create or edit a task of the board (spec M3-06 [3.6.2]): title, description, column, the bot it is assigned to
 * (only bots linked to the project), "Iniciar com o bot" and, when creating, the GitHub issue it is linked to.
 *
 * The dialog is mounted while open: the draft starts from the task (or empty) and stays when the save fails, so a
 * 409 never loses what was typed. Focus stays inside; Esc closes; the page gives focus back to the trigger.
 */
import { useI18n } from "@disruptive/i18n";
import { Badge, Button, Checkbox, Dialog, Icon, Input, Textarea } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createStore, createUniqueId, For, Show } from "solid-js";
import { type BoardColumn, type BoardIssue, type BoardTask, githubHref } from "../lib/bots/board.ts";
import { IssueLinkPicker } from "./IssueLinkPicker.tsx";

export interface TaskDraft {
  title: string;
  description: string;
  columnId: string;
  botId: string;
  startBot: boolean;
  issue: BoardIssue | undefined;
}

export interface TaskDialogProps {
  /** `undefined` creates a task. */
  readonly task?: BoardTask | undefined;
  readonly columns: readonly BoardColumn[];
  readonly columnName: (column: BoardColumn) => string;
  readonly defaultColumnId?: string | undefined;
  readonly bots: readonly { readonly id: string; readonly name: string }[];
  readonly repos: readonly string[];
  readonly busy: boolean;
  readonly disabled: boolean;
  /** Message of the last failed save (already translated), shown inside the dialog. */
  readonly error?: string | undefined;
  /** Neutral notice: the task changed elsewhere and the dialog now edits the latest version. */
  readonly notice?: string | undefined;
  readonly loadIssues: (repo: string, query: string, page: number) => Promise<readonly BoardIssue[]>;
  readonly onSubmit: (draft: TaskDraft) => void;
  readonly onClose: () => void;
  readonly debounceMs?: number | undefined;
}

export const TASK_TITLE_MAX = 200;
export const TASK_DESCRIPTION_MAX = 16000;

export function TaskDialog(props: TaskDialogProps): JSX.Element {
  const i18n = useI18n();
  const uid = createUniqueId();
  const columnId = `bd-task-col-${uid}`;
  const botId = `bd-task-bot-${uid}`;
  const editing = () => props.task !== undefined;
  const [draft, setDraft] = createStore<TaskDraft>({
    title: props.task?.title ?? "",
    description: props.task?.description ?? "",
    columnId: props.task?.columnId ?? props.defaultColumnId ?? props.columns[0]?.id ?? "",
    botId: props.task?.assignedBotId ?? "",
    startBot: false,
    issue: undefined,
  });
  const [tried, setTried] = createSignal(false);
  const missingTitle = createMemo(() => draft.title.trim() === "" && (editing() || draft.issue === undefined));
  const knownBot = createMemo(() => draft.botId === "" || props.bots.some((bot) => bot.id === draft.botId));

  const set = <K extends keyof TaskDraft>(key: K, value: TaskDraft[K]) =>
    setDraft((current) => {
      current[key] = value;
      if (key === "botId" && value === "") current.startBot = false;
    });

  const submit = () => {
    setTried(true);
    if (props.busy || props.disabled || missingTitle()) return;
    props.onSubmit({ ...draft });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      dismissible={!props.busy}
      class="bd-dialog"
      title={i18n.t(editing() ? "board.dialog.editTitle" : "board.dialog.createTitle")}
      actions={
        <>
          <Button variant="ghost" disabled={props.busy} onClick={() => props.onClose()}>
            {i18n.t("board.dialog.cancel")}
          </Button>
          <Button variant="primary" loading={props.busy} disabled={props.disabled} onClick={submit}>
            {i18n.t(editing() ? "board.dialog.save" : "board.dialog.create")}
          </Button>
        </>
      }
    >
      <form
        class="bd-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Show when={props.notice}>
          {(text) => (
            <div class="notice" role="status">
              <Icon name="refresh" />
              <span class="notice-text">{text()}</span>
            </div>
          )}
        </Show>
        <Input
          label={i18n.t("board.dialog.title")}
          help={editing() ? undefined : i18n.t("board.dialog.titleHelp")}
          value={draft.title}
          maxlength={TASK_TITLE_MAX}
          error={tried() && missingTitle() ? i18n.t("board.dialog.titleRequired") : undefined}
          onInput={(event) => set("title", event.currentTarget.value)}
        />
        <Textarea
          label={i18n.t("board.dialog.description")}
          value={draft.description}
          maxlength={TASK_DESCRIPTION_MAX}
          onInput={(event) => set("description", event.currentTarget.value)}
        />
        <div class="bd-form-row">
          <label class="bd-field">
            <span class="bd-field-label">{i18n.t("board.dialog.column")}</span>
            <select
              id={columnId}
              class="text"
              value={draft.columnId}
              disabled={draft.startBot}
              onChange={(event) => set("columnId", event.currentTarget.value)}
            >
              <For each={props.columns}>
                {(column) => <option value={column.id}>{props.columnName(column)}</option>}
              </For>
            </select>
          </label>
          <label class="bd-field">
            <span class="bd-field-label">{i18n.t("board.dialog.bot")}</span>
            <select
              id={botId}
              class="text"
              value={draft.botId}
              onChange={(event) => set("botId", event.currentTarget.value)}
            >
              <option value="">{i18n.t("board.dialog.noBot")}</option>
              <Show when={!knownBot()}>
                <option value={draft.botId}>{i18n.t("board.card.unknownBot")}</option>
              </Show>
              <For each={props.bots}>{(bot) => <option value={bot.id}>{bot.name}</option>}</For>
            </select>
          </label>
        </div>
        <Show when={props.bots.length === 0}>
          <p class="cap">{i18n.t("board.dialog.noBots")}</p>
        </Show>
        <Show when={!editing()}>
          <Checkbox
            checked={draft.startBot}
            disabled={draft.botId === "" || !knownBot()}
            label={i18n.t("board.dialog.startBot")}
            description={i18n.t("board.dialog.startBotHelp")}
            onChange={(checked) => set("startBot", checked)}
          />
          <IssueLinkPicker
            repos={props.repos}
            value={draft.issue}
            onChange={(issue) => set("issue", issue)}
            load={props.loadIssues}
            disabled={props.busy}
            debounceMs={props.debounceMs}
          />
        </Show>
        <Show when={props.task}>
          {(task) => (
            <div class="bd-links">
              <Show when={task().githubIssueNumber}>
                {(number) => (
                  <span class="bd-link-row">
                    <Icon name="circle-dot" />
                    <LinkOut href={githubHref(task().githubIssueUrl)}>
                      {i18n.t("board.card.issue", { number: number(), repo: task().githubRepo ?? "" })}
                    </LinkOut>
                    <Badge tone="warn">{i18n.t("board.card.external")}</Badge>
                  </span>
                )}
              </Show>
              <Show when={task().githubPrNumber}>
                {(number) => (
                  <span class="bd-link-row">
                    <Icon name="git-pull-request" />
                    <LinkOut href={githubHref(task().githubPrUrl)}>
                      {i18n.t("board.card.pr", { number: number() })}
                    </LinkOut>
                  </span>
                )}
              </Show>
            </div>
          )}
        </Show>
        <Show when={props.error}>
          {(text) => (
            <div class="notice danger" role="alert">
              <Icon name="alert-circle" />
              <span class="notice-text">{text()}</span>
            </div>
          )}
        </Show>
      </form>
    </Dialog>
  );
}

/** Link to GitHub that opens outside the app; without a valid GitHub URL, just the text. */
export function LinkOut(props: { readonly href: string | undefined; readonly children: JSX.Element }): JSX.Element {
  const i18n = useI18n();
  return (
    <Show when={props.href} fallback={<span>{props.children}</span>}>
      {(href) => (
        <a
          class="bd-out"
          href={href()}
          target="_blank"
          rel="noopener noreferrer"
          title={i18n.t("board.card.opensOutside")}
        >
          {props.children}
          <Icon name="external-link" />
        </a>
      )}
    </Show>
  );
}
