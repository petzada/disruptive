/**
 * The composer (spec m1/04 §Composer; design/guide-composer.html, screen 01): a text box that grows
 * up to 40% of the height, the `@` chips above it, and a bar with the tools (left), the model and the
 * send button (right). Under it, the footer of the thread; above it, the queue.
 *
 * - `Enter` sends; `Shift+Enter` breaks the line; while the agent works the message goes to the queue
 *   and `Ctrl+Enter` sends it now (steer). `Esc` twice or `Ctrl+.` stop the agent.
 * - `@` opens the list of files and folders of the worktree (`FileMentionList`): `↑`/`↓` move,
 *   `Enter`/`Tab` pick (a chip `@caminho`), `Esc` closes. The text box is its combobox.
 * - `/` at the very start opens the commands (`CommandList`, 1.4.3, with `commands`): the same keys. A
 *   built-in (`builtinActions`) runs here and leaves the text; a Claude Code command or skill becomes
 *   `/name ` at the start of the text, and the message carries it to the agent, which runs it.
 * - The draft is kept per thread (`lib/composer/drafts.ts`).
 * - Images and files (1.4.2, with `attachments`): `Ctrl+V` of an image, dropping files on the box, or
 *   the paperclip (the file picker). Each one goes up at once (`attachment.upload`); images become
 *   removable thumbnails, other files a chip `@caminho` of their copy. What cannot be attached (type,
 *   over 10 MB, more than 10 images) is said above the box. Sending waits for the uploads.
 *
 * Extension points: `tools` (left of the bar, after the paperclip), `actions` (right of the bar),
 * `sendOptions` (the ▾ of Enviar).
 */
import {
  ATTACHMENT_MAX_PER_MESSAGE,
  BUILTIN_COMMANDS,
  type BuiltinCommand,
  type MessageDelivery,
  type Part,
  type SlashCommand,
  type WorkspaceEntry,
} from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import {
  Button,
  Icon,
  IconButton,
  type IconName,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Spinner,
} from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";

import {
  type AttachmentApi,
  fileToBase64,
  planFiles,
  type Rejection,
  rememberLocal,
} from "../lib/composer/attachments.ts";
import { filterCommands, insertCommand } from "../lib/composer/commands.ts";
import {
  addImage,
  addMention,
  composerKey,
  type Draft,
  draftToParts,
  findTrigger,
  isEmptyDraft,
  mentionLabel,
  moveActive,
  removeImage,
  removeMention,
  removeTrigger,
  type Trigger,
  type TriggerChar,
} from "../lib/composer/draft.ts";
import { type DraftScope, loadDraft, saveDraft } from "../lib/composer/drafts.ts";
import { browserStore, type KeyValueStore } from "../lib/prefs/storage.ts";
import { AttachmentThumb } from "./AttachmentThumb.tsx";
import { CommandList, type CommandListState } from "./CommandList.tsx";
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
  readonly onHandoff?: () => void;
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
  /** Uploads and loads attachments. Without it there is no paperclip, and pasting or dropping files does nothing. */
  readonly attachments?: AttachmentApi | undefined;
  /** Searches the worktree for `@`. Without it, `@` is plain text. */
  readonly search?: ((query: string) => Promise<ReadonlyArray<WorkspaceEntry>>) | undefined;
  /** Lists the commands for `/` (`commands.list`). Without it, `/` is plain text. */
  readonly commands?: (() => Promise<ReadonlyArray<SlashCommand>>) | undefined;
  /** What each built-in does here. A built-in without an action is not listed. */
  readonly builtinActions?: Partial<Record<BuiltinCommand, () => void>> | undefined;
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

/** A file on its way to the server, or one that did not go (its chip says so until removed). */
interface Upload {
  readonly key: number;
  readonly name: string;
  readonly kind: "image" | "file";
  readonly failed: boolean;
}

const REJECTION: Readonly<Record<Rejection, TranslationKey>> = {
  type: "thread.attach.rejectedType",
  size: "thread.attach.rejectedSize",
  count: "thread.attach.rejectedCount",
};

/** Files of a paste or drop (`DataTransfer.files`), as an array. */
const filesOf = (transfer: DataTransfer | null): File[] => (transfer === null ? [] : [...transfer.files]);

const hasFiles = (transfer: DataTransfer | null): boolean => transfer !== null && [...transfer.types].includes("Files");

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
  let uploadList: ReadonlyArray<Upload> = [];
  const [uploads, setUploadsSignal] = createSignal<ReadonlyArray<Upload>>(uploadList);
  const setUploads = (next: ReadonlyArray<Upload>) => {
    uploadList = next;
    setUploadsSignal(next);
  };
  const [notice, setNotice] = createSignal<string | undefined>(undefined);
  const [dragging, setDragging] = createSignal(false);
  let uploadKey = 0;
  let picker: HTMLInputElement | undefined;

  const closedList: MentionListState = { open: false, query: "", items: [], active: -1, loading: false, failed: false };
  let list: MentionListState = closedList;
  const [listState, setListSignal] = createSignal<MentionListState>(closedList);
  const setList = (next: MentionListState) => {
    list = next;
    setListSignal(next);
  };
  const closedCommands: CommandListState = {
    open: false,
    query: "",
    items: [],
    active: -1,
    loading: false,
    failed: false,
  };
  let commandList: CommandListState = closedCommands;
  const [commandState, setCommandSignal] = createSignal<CommandListState>(closedCommands);
  const setCommands = (next: CommandListState) => {
    commandList = next;
    setCommandSignal(next);
  };
  /** Every command of the last `commands.list` (filtered locally while typing). */
  let allCommands: ReadonlyArray<SlashCommand> = [];
  let commandsFailed = false;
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
  const listOpen = createMemo(() => listState().open || commandState().open);
  const activeIndex = createMemo(() => (commandState().open ? commandState().active : listState().active));
  const uploading = createMemo(() => uploads().some((upload) => !upload.failed));
  const isUploading = () => uploadList.some((upload) => !upload.failed);
  const canAttach = () => props.attachments !== undefined && props.disabled !== true;

  /** Sends the files up, in order; the refused ones are said in the notice. */
  const addFiles = (files: ReadonlyArray<File>) => {
    const api = props.attachments;
    if (api === undefined || files.length === 0 || props.disabled === true) return;
    const pendingImages = uploadList.filter((upload) => !upload.failed && upload.kind === "image").length;
    const plan = planFiles(files, current.images.length + pendingImages);
    const first = plan.rejected[0];
    setNotice(
      first === undefined
        ? undefined
        : i18n.t(REJECTION[first.reason], {
            name: first.file.name,
            max: ATTACHMENT_MAX_PER_MESSAGE,
            count: plan.rejected.length,
          }),
    );
    for (const { file, kind } of plan.accepted) {
      const key = ++uploadKey;
      setUploads([...uploadList, { key, name: file.name, kind, failed: false }]);
      const done = (failed: boolean) =>
        setUploads(
          failed
            ? uploadList.map((upload) => (upload.key === key ? { ...upload, failed: true } : upload))
            : uploadList.filter((upload) => upload.key !== key),
        );
      void fileToBase64(file)
        .then((bytesBase64) => api.upload({ mime: file.type, bytesBase64, name: file.name }))
        .then(
          (uploaded) => {
            // Removed while it went up: nothing to add.
            if (!uploadList.some((upload) => upload.key === key)) return;
            if (uploaded.kind === "image") {
              rememberLocal(uploaded.attachmentId, file);
              setDraft(
                addImage(current, { attachmentId: uploaded.attachmentId, mime: uploaded.mime, name: file.name }),
              );
            } else if (uploaded.path !== undefined) {
              setDraft(addMention(current, { path: uploaded.path, kind: "file" }));
            }
            done(false);
          },
          (error: unknown) => {
            const tag = (error as { _tag?: unknown } | undefined)?._tag;
            const reason = (error as { reason?: unknown } | undefined)?.reason;
            if (tag === "AttachmentRejected" && (reason === "type" || reason === "size"))
              setNotice(i18n.t(REJECTION[reason], { name: file.name, max: ATTACHMENT_MAX_PER_MESSAGE, count: 1 }));
            done(true);
          },
        );
    }
  };

  const dropUpload = (key: number) => {
    setUploads(uploadList.filter((upload) => upload.key !== key));
    input?.focus();
  };
  const listId = `${id}-list`;
  const optionId = (index: number) => `${id}-opt-${index}`;

  const closeList = () => {
    clearTimeout(searchTimer);
    request++;
    trigger = undefined;
    if (list.open) setList(closedList);
    if (commandList.open) setCommands(closedCommands);
  };

  const hasBuiltin = (name: BuiltinCommand) => props.builtinActions?.[name] !== undefined;
  /** The `/` list for `query`, from what is loaded; the active option is the best match. */
  const showCommands = (query: string, loading: boolean) => {
    const filtered = filterCommands(allCommands, query, hasBuiltin);
    setCommands({
      open: true,
      query,
      items: filtered.items,
      active: filtered.best,
      loading,
      failed: commandsFailed,
    });
  };
  /** Built-ins known here, while (or if) the server's list does not come. */
  const localBuiltins = (): SlashCommand[] =>
    BUILTIN_COMMANDS.map((name) => ({ name, description: "", source: "builtin" as const, kind: "command" as const }));

  const loadCommands = () => {
    const load = props.commands;
    if (load === undefined) return;
    const ticket = ++request;
    void load().then(
      (items) => {
        allCommands = items;
        commandsFailed = false;
        if (ticket !== request || !commandList.open) return;
        showCommands(commandList.query, false);
      },
      () => {
        commandsFailed = true;
        if (allCommands.length === 0) allCommands = localBuiltins();
        if (ticket !== request || !commandList.open) return;
        showCommands(commandList.query, false);
      },
    );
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

  /** Opens, updates or closes the `@` or `/` list from where the caret is. */
  const syncTrigger = () => {
    const chars: TriggerChar[] = [];
    if (props.search !== undefined) chars.push("@");
    if (props.commands !== undefined) chars.push("/");
    if (input === undefined || chars.length === 0 || props.disabled === true) return closeList();
    const caret = input.selectionStart ?? input.value.length;
    if (input.selectionEnd !== caret) return closeList();
    const found = findTrigger(input.value, caret, chars);
    if (found === undefined) {
      dismissedAt = undefined;
      return closeList();
    }
    if (dismissedAt === found.start) return;
    dismissedAt = undefined;
    const same = trigger !== undefined && trigger.start === found.start && trigger.query === found.query;
    const sameStart = trigger !== undefined && trigger.start === found.start && trigger.char === found.char;
    trigger = found;
    if (found.char === "/") {
      if (list.open) setList(closedList);
      if (same && commandList.open) return;
      // A new `/` asks the server again (the skills may have changed); typing after it filters locally.
      const fresh = !(sameStart && commandList.open);
      showCommands(found.query, fresh || commandList.loading);
      if (fresh) loadCommands();
      return;
    }
    if (commandList.open) setCommands(closedCommands);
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

  const pickCommand = (command: SlashCommand) => {
    if (input === undefined || trigger === undefined) return;
    const removed = removeTrigger(input.value, trigger);
    const action = command.source === "builtin" ? props.builtinActions?.[command.name as BuiltinCommand] : undefined;
    if (command.source === "builtin") {
      // A built-in runs here: its `/word` leaves the text.
      input.value = removed.text;
      input.setSelectionRange(removed.caret, removed.caret);
      setDraft({ ...current, text: removed.text });
      closeList();
      action?.();
      return;
    }
    const next = insertCommand(removed.text, command.name);
    input.value = next.text;
    input.setSelectionRange(next.caret, next.caret);
    setDraft({ ...current, text: next.text });
    closeList();
    input.focus();
  };

  const send = async (delivery: MessageDelivery, option?: string) => {
    const value = current;
    if (isEmptyDraft(value) || sending() || isUploading() || props.disabled === true) return;
    closeList();
    setSending(true);
    try {
      const accepted = await props.onSend(draftToParts(value), delivery, option);
      // Only what was sent is cleared: text typed while it went stays.
      if (accepted && current === value) {
        setDraft({ text: "", mentions: [], images: [] });
        setUploads(uploadList.filter((upload) => !upload.failed));
        setNotice(undefined);
        if (input !== undefined) input.value = "";
      }
    } finally {
      setSending(false);
      input?.focus();
    }
  };

  const commandKey = (event: KeyboardEvent): boolean => {
    if (!commandList.open) return false;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp":
        setCommands({
          ...commandList,
          active: moveActive(commandList.active, commandList.items.length, event.key === "ArrowDown" ? 1 : -1),
        });
        return true;
      case "Enter":
      case "Tab": {
        if (event.shiftKey || event.isComposing) return false;
        const command = commandList.items[commandList.active];
        if (command === undefined) return event.key === "Enter" && commandList.loading;
        pickCommand(command);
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

  const listKey = (event: KeyboardEvent): boolean => {
    if (commandKey(event)) return true;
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
    if (
      props.onHandoff &&
      input &&
      !event.isComposing &&
      !event.shiftKey &&
      event.key === "Enter" &&
      /(?:^|\s)@bot$/.test(input.value.slice(0, input.selectionStart)) &&
      !/\S/.test(input.value.charAt(input.selectionStart))
    ) {
      event.preventDefault();
      const caret = input.selectionStart - 4;
      input.setRangeText("", caret, input.selectionStart, "start");
      setDraft({ ...current, text: input.value });
      closeList();
      props.onHandoff();
      return;
    }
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

  /** A name for an image without one (a restored queue item). */
  const imageName = (name: string) => (name === "" ? i18n.t("thread.attach.image") : name);

  const sendLabel = () =>
    props.busy === true ? i18n.t("thread.composer.queueHint") : i18n.t("thread.composer.sendHint");

  return (
    <div class="composer-wrap">
      <div class="inner">
        {props.header}
        <Show when={notice()}>
          {(text) => (
            <div class="notice warn att-notice" role="alert">
              <Icon name="alert-triangle" />
              <span class="notice-text">{text()}</span>
              <IconButton size="sm" icon="x" label={i18n.t("ui.close")} onClick={() => setNotice(undefined)} />
            </div>
          )}
        </Show>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: a drop target; the paperclip is the keyboard way. */}
        <div
          class={["composer", { disabled: props.disabled === true, drop: dragging() }]}
          onDragEnter={(event) => {
            if (!canAttach() || !hasFiles(event.dataTransfer)) return;
            event.preventDefault();
            setDragging(true);
          }}
          onDragOver={(event) => {
            if (!canAttach() || !hasFiles(event.dataTransfer)) return;
            event.preventDefault();
            if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "copy";
            if (!dragging()) setDragging(true);
          }}
          onDragLeave={(event) => {
            const next = event.relatedTarget;
            if (next instanceof Node && event.currentTarget.contains(next)) return;
            setDragging(false);
          }}
          onDrop={(event) => {
            if (!canAttach() || !hasFiles(event.dataTransfer)) return;
            event.preventDefault();
            setDragging(false);
            addFiles(filesOf(event.dataTransfer));
            input?.focus();
          }}
        >
          <Show when={dragging()}>
            <div class="drop-hint" aria-hidden="true">
              {i18n.t("thread.attach.drop")}
            </div>
          </Show>
          <Show when={commandState().open}>
            <CommandList
              id={listId}
              optionId={optionId}
              state={commandState()}
              onPick={pickCommand}
              onHover={(index) => setCommands({ ...commandList, active: index })}
            />
          </Show>
          <Show when={listState().open}>
            <FileMentionList
              id={listId}
              optionId={optionId}
              state={listState()}
              onPick={pick}
              onHover={(index) => setList({ ...list, active: index })}
            />
          </Show>
          <Show when={draft().images.length > 0 || uploads().length > 0}>
            <ul class="atts" aria-label={i18n.t("thread.attach.chips")}>
              <For each={draft().images}>
                {(image) => (
                  <li class="chip att img" title={image.name} data-attachment={image.attachmentId}>
                    <AttachmentThumb
                      class="thumb"
                      attachmentId={image.attachmentId}
                      load={props.attachments?.load}
                      alt={imageName(image.name)}
                    />
                    <span class="nm">{imageName(image.name)}</span>
                    <button
                      type="button"
                      class="x"
                      aria-label={i18n.t("thread.attach.remove", { name: imageName(image.name) })}
                      disabled={props.disabled === true}
                      onClick={() => {
                        setDraft(removeImage(current, image.attachmentId));
                        input?.focus();
                      }}
                    >
                      <Icon name="x" />
                    </button>
                  </li>
                )}
              </For>
              <For each={uploads()}>
                {(upload) => (
                  <li class={["chip att", upload.failed ? "err" : "up"]} title={upload.name}>
                    <Show when={upload.failed} fallback={<Spinner />}>
                      <Icon name="alert-triangle" />
                    </Show>
                    <span class="nm">
                      {upload.failed
                        ? i18n.t("thread.attach.failed", { name: upload.name })
                        : i18n.t("thread.attach.uploading", { name: upload.name })}
                    </span>
                    <button
                      type="button"
                      class="x"
                      aria-label={i18n.t("thread.attach.remove", { name: upload.name })}
                      onClick={() => dropUpload(upload.key)}
                    >
                      <Icon name="x" />
                    </button>
                  </li>
                )}
              </For>
            </ul>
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
            aria-expanded={listOpen() ? "true" : "false"}
            aria-controls={listOpen() ? listId : undefined}
            aria-activedescendant={listOpen() && activeIndex() >= 0 ? optionId(activeIndex()) : undefined}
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
            onPaste={(event) => {
              if (!canAttach()) return;
              const files = filesOf(event.clipboardData);
              if (files.length === 0) return;
              event.preventDefault();
              addFiles(files);
            }}
          />
          <div class="bar">
            <Show when={props.attachments !== undefined}>
              <IconButton
                size="sm"
                icon="paperclip"
                label={i18n.t("thread.attach.button")}
                disabled={props.disabled === true}
                onClick={() => picker?.click()}
              />
              <input
                ref={(element) => {
                  picker = element;
                }}
                type="file"
                multiple
                class="visually-hidden"
                tabindex={-1}
                aria-hidden="true"
                onChange={(event) => {
                  addFiles([...(event.currentTarget.files ?? [])]);
                  event.currentTarget.value = "";
                  input?.focus();
                }}
              />
            </Show>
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
              label={uploading() ? i18n.t("thread.attach.waiting") : sendLabel()}
              disabled={empty() || uploading() || props.disabled === true}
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
                  disabled={empty() || props.disabled === true || sending() || uploading()}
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
