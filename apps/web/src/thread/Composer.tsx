/**
 * The composer (spec m1/04 §Composer; design/guide-composer.html, screen 01): a text box that grows
 * up to 40% of the height, the `@` chips above it, and a bar with the tools (left), the model and the
 * send button (right). Under it, the footer of the thread; above it, the queue.
 *
 * - `Enter` sends; `Shift+Enter` breaks the line; while the agent works the message goes to the queue
 *   and `Ctrl+Enter` sends it now (steer). `Esc` twice or `Ctrl+.` stop the agent.
 * - `@` opens the list of files and folders of the worktree (`FileMentionList`): `↑`/`↓` move,
 *   `Enter`/`Tab` pick (a chip `@caminho`), `Esc` closes. The text box is its combobox.
 * - The draft is kept per thread (`lib/composer/drafts.ts`).
 *
 * Extension points: `tools` (left of the bar: "anexar" is the 1.4.2), `actions` (right of the bar),
 * `sendOptions` (the ▾ of Enviar) and `findTrigger` already knows `/` (commands are the 1.4.3).
 */
import type { MessageDelivery, Part, WorkspaceEntry } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Button, Icon, IconButton, type IconName, Menu, MenuContent, MenuItem, MenuTrigger } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";

import {
  addMention,
  composerKey,
  type Draft,
  draftToParts,
  findTrigger,
  isEmptyDraft,
  mentionLabel,
  moveActive,
  removeMention,
  removeTrigger,
  type Trigger,
} from "../lib/composer/draft.ts";
import { type DraftScope, loadDraft, saveDraft } from "../lib/composer/drafts.ts";
import { browserStore, type KeyValueStore } from "../lib/prefs/storage.ts";
import { FileMentionList, type MentionListState } from "./FileMentionList.tsx";

/** Two Esc within this window stop the agent. */
const DOUBLE_ESC_MS = 600;
/** Quiet time before the `@` list asks the server. */
export const SEARCH_DEBOUNCE_MS = 80;

/** Another way to send, in the ▾ of Enviar ("Trabalhar na pasta atual"). */
export interface SendOption {
  readonly id: string;
  readonly label: string;
  readonly icon?: IconName;
}

export interface ComposerProps {
  /** Whose draft this is (kept between threads and restarts). */
  readonly scope: DraftScope;
  /** Where drafts live. Default: `localStorage`. */
  readonly store?: KeyValueStore | undefined;
  readonly placeholder: string;
  readonly disabled?: boolean | undefined;
  /** The agent works: messages go to the queue, Parar appears and `Ctrl+Enter` steers. */
  readonly busy?: boolean | undefined;
  /** Resolves true when the message was accepted (the draft is cleared then). `option`: a `sendOptions` id. */
  readonly onSend: (parts: Part[], delivery: MessageDelivery, option?: string) => Promise<boolean>;
  readonly onStop?: (() => void) | undefined;
  /** Searches the worktree for `@`. Without it, `@` is plain text. */
  readonly search?: ((query: string) => Promise<ReadonlyArray<WorkspaceEntry>>) | undefined;
  readonly sendOptions?: ReadonlyArray<SendOption> | undefined;
  /** Left of the bar. */
  readonly tools?: JSX.Element;
  /** Right of the bar, before Enviar (the model). */
  readonly actions?: JSX.Element;
  /** Above the box (notices and the queue). */
  readonly header?: JSX.Element;
  /** Under the box (`ThreadFooter`). */
  readonly footer?: JSX.Element;
  readonly autofocus?: boolean | undefined;
  /**
   * Text put in the box, editable, each time it changes (the message of an issue, 1.7.4). It
   * replaces the text of the draft and keeps its chips.
   */
  readonly initialText?: string | undefined;
}

let nextId = 0;

export function Composer(props: ComposerProps): JSX.Element {
  const i18n = useI18n();
  const id = `composer-${++nextId}`;
  const store = props.store ?? browserStore();
  let input: HTMLTextAreaElement | undefined;

  // Solid 2 commits writes on flush: the handlers read the mirrors, the view reads the signals.
  let current: Draft = loadDraft(store, props.scope);
  const [draft, setDraftSignal] = createSignal<Draft>(current);
  const setDraft = (next: Draft) => {
    current = next;
    setDraftSignal(next);
  };
  const [sending, setSending] = createSignal(false);

  const closedList: MentionListState = { open: false, query: "", items: [], active: -1, loading: false, failed: false };
  let list: MentionListState = closedList;
  const [listState, setListSignal] = createSignal<MentionListState>(closedList);
  const setList = (next: MentionListState) => {
    list = next;
    setListSignal(next);
  };
  let trigger: Trigger | undefined;
  /** A trigger closed with Esc stays closed until another one starts. */
  let dismissedAt: number | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let request = 0;
  let lastEsc = 0;
  onCleanup(() => clearTimeout(searchTimer));

  // The draft goes to storage on every change.
  createEffect(
    () => draft(),
    (value) => saveDraft(store, props.scope, value),
  );

  // The prop only seeds the draft; the user edits from there. The box is the outside world (focus, caret).
  createEffect(
    () => props.initialText,
    (text) => {
      if (text === undefined) return;
      setDraft({ ...current, text });
      if (input === undefined) return;
      input.value = text;
      input.focus();
      input.setSelectionRange(0, 0);
      input.scrollTop = 0;
    },
  );

  const empty = createMemo(() => isEmptyDraft(draft()));
  const listId = `${id}-list`;
  const optionId = (index: number) => `${id}-opt-${index}`;

  const closeList = () => {
    clearTimeout(searchTimer);
    request++;
    trigger = undefined;
    if (list.open) setList(closedList);
  };

  const runSearch = (query: string) => {
    const search = props.search;
    if (search === undefined) return;
    const ticket = ++request;
    void search(query).then(
      (items) => {
        if (ticket !== request || !list.open) return;
        setList({ ...list, items: [...items], active: items.length > 0 ? 0 : -1, loading: false, failed: false });
      },
      () => {
        if (ticket !== request || !list.open) return;
        setList({ ...list, items: [], active: -1, loading: false, failed: true });
      },
    );
  };

  /** Opens, updates or closes the `@` list from where the caret is. */
  const syncTrigger = () => {
    if (input === undefined || props.search === undefined || props.disabled === true) return closeList();
    const caret = input.selectionStart ?? input.value.length;
    if (input.selectionEnd !== caret) return closeList();
    const found = findTrigger(input.value, caret, ["@"]);
    if (found === undefined) {
      dismissedAt = undefined;
      return closeList();
    }
    if (dismissedAt === found.start) return;
    dismissedAt = undefined;
    const same = trigger !== undefined && trigger.start === found.start && trigger.query === found.query;
    trigger = found;
    if (same && list.open) return;
    setList({
      open: true,
      query: found.query,
      items: list.open ? list.items : [],
      active: list.active,
      loading: true,
      failed: false,
    });
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(found.query), SEARCH_DEBOUNCE_MS);
  };

  const pick = (entry: WorkspaceEntry) => {
    if (input === undefined || trigger === undefined) return;
    const removed = removeTrigger(input.value, trigger);
    input.value = removed.text;
    input.setSelectionRange(removed.caret, removed.caret);
    setDraft(addMention({ ...current, text: removed.text }, entry));
    closeList();
    input.focus();
  };

  const send = async (delivery: MessageDelivery, option?: string) => {
    const value = current;
    if (isEmptyDraft(value) || sending() || props.disabled === true) return;
    closeList();
    setSending(true);
    try {
      const accepted = await props.onSend(draftToParts(value), delivery, option);
      // Only what was sent is cleared: text typed while it went stays.
      if (accepted && current === value) {
        setDraft({ text: "", mentions: [] });
        if (input !== undefined) input.value = "";
      }
    } finally {
      setSending(false);
      input?.focus();
    }
  };

  const listKey = (event: KeyboardEvent): boolean => {
    if (!list.open) return false;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp":
        setList({ ...list, active: moveActive(list.active, list.items.length, event.key === "ArrowDown" ? 1 : -1) });
        return true;
      case "Enter":
      case "Tab": {
        if (event.shiftKey || event.isComposing) return false;
        const entry = list.items[list.active];
        if (entry === undefined) return event.key === "Enter" && list.loading;
        pick(entry);
        return true;
      }
      case "Escape":
        dismissedAt = trigger?.start;
        closeList();
        return true;
      default:
        return false;
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (listKey(event)) {
      event.preventDefault();
      return;
    }
    const action = composerKey(event, props.busy === true);
    if (action !== undefined) {
      event.preventDefault();
      void send(action === "sendNow" ? "now" : "auto");
      return;
    }
    const stop = props.busy === true ? props.onStop : undefined;
    if (stop === undefined) return;
    if (event.key === "." && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      stop();
      return;
    }
    if (event.key === "Escape") {
      const now = Date.now();
      if (now - lastEsc <= DOUBLE_ESC_MS) {
        lastEsc = 0;
        event.preventDefault();
        stop();
      } else lastEsc = now;
    }
  };

  const sendLabel = () =>
    props.busy === true ? i18n.t("thread.composer.queueHint") : i18n.t("thread.composer.sendHint");

  return (
    <div class="composer-wrap">
      <div class="inner">
        {props.header}
        <div class={["composer", { disabled: props.disabled === true }]}>
          <Show when={listState().open}>
            <FileMentionList
              id={listId}
              optionId={optionId}
              state={listState()}
              onPick={pick}
              onHover={(index) => setList({ ...list, active: index })}
            />
          </Show>
          <Show when={draft().mentions.length > 0}>
            <ul class="atts" aria-label={i18n.t("thread.mention.chips")}>
              <For each={draft().mentions}>
                {(entry) => (
                  <li class="chip att" title={mentionLabel(entry)} data-mention={entry.path}>
                    <Icon name={entry.kind === "dir" ? "folder" : "file"} />
                    <span class="nm mono">{mentionLabel(entry)}</span>
                    <button
                      type="button"
                      class="x"
                      aria-label={i18n.t("thread.mention.remove", { path: mentionLabel(entry) })}
                      disabled={props.disabled === true}
                      onClick={() => {
                        setDraft(removeMention(current, entry.path));
                        input?.focus();
                      }}
                    >
                      <Icon name="x" />
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <textarea
            class="composer-input"
            rows={1}
            role="combobox"
            aria-label={i18n.t("thread.composer.label")}
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-expanded={listState().open ? "true" : "false"}
            aria-controls={listState().open ? listId : undefined}
            aria-activedescendant={
              listState().open && listState().active >= 0 ? optionId(listState().active) : undefined
            }
            aria-keyshortcuts="Enter Shift+Enter Control+Enter"
            placeholder={props.placeholder}
            disabled={props.disabled === true}
            autofocus={props.autofocus === true}
            value={draft().text}
            ref={(element) => {
              input = element;
            }}
            onInput={(event) => {
              setDraft({ ...current, text: event.currentTarget.value });
              syncTrigger();
            }}
            onKeyDown={onKeyDown}
            onKeyUp={(event) => {
              if (
                event.key === "ArrowLeft" ||
                event.key === "ArrowRight" ||
                event.key === "Home" ||
                event.key === "End"
              )
                syncTrigger();
            }}
            onClick={syncTrigger}
            onBlur={() => closeList()}
          />
          <div class="bar">
            {props.tools}
            <span class="bar-spacer" />
            {props.actions}
            <Show when={props.busy === true && props.onStop !== undefined}>
              <Button
                variant="secondary"
                size="sm"
                icon="player-stop"
                title={i18n.t("thread.composer.stopHint")}
                onClick={() => props.onStop?.()}
              >
                {i18n.t("thread.composer.stop")}
              </Button>
            </Show>
            <IconButton
              variant="primary"
              size="sm"
              icon="arrow-up"
              label={sendLabel()}
              disabled={empty() || props.disabled === true}
              loading={sending()}
              onClick={() => void send("auto")}
            />
            <Show when={props.sendOptions !== undefined && props.sendOptions.length > 0}>
              <Menu placement="top-end">
                <MenuTrigger
                  variant="ghost"
                  size="sm"
                  icon="chevron-down"
                  class="btn-icon send-more"
                  aria-label={i18n.t("thread.composer.sendOptions")}
                  disabled={empty() || props.disabled === true || sending()}
                />
                <MenuContent>
                  <For each={props.sendOptions ?? []}>
                    {(option) => (
                      <MenuItem icon={option.icon} onSelect={() => void send("auto", option.id)}>
                        {option.label}
                      </MenuItem>
                    )}
                  </For>
                </MenuContent>
              </Menu>
            </Show>
          </div>
        </div>
        {props.footer}
      </div>
    </div>
  );
}
