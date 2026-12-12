/**
 * The Files screen of a thread (spec m1/06 §Arquivos, screen 15 states "arquivos", "editando",
 * "conflito", "grande"): the tree on the left and, on the right, the open files as tabs over the
 * CodeMirror editor. It takes the place of the conversation (like the diff), with "← Voltar à
 * conversa"; the right panel's Arquivos tab opens it too.
 *
 * - `Ctrl+S` saves; the tab shows a dot while there are unsaved changes, and closing it asks first.
 * - A file the agent changes reloads by itself when there is no local edit; with one, the notice
 *   "o arquivo mudou no disco" offers Recarregar and Manter o meu. A save refused because the file
 *   changed offers Recarregar and Sobrescrever.
 * - Binary and large files show what they are instead of the text.
 */
import type { Thread } from "@disruptive/contracts";
import { type I18n, type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Dialog, Icon, IconButton, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js";

import type { EditorTab } from "../lib/files/editor.ts";
import { useFilesHub } from "../lib/files/hub.ts";
import { languageFor } from "../lib/files/language.ts";
import { useProjects } from "../lib/projects/store.ts";
import { CodeEditor } from "./CodeEditor.tsx";
import { FileTreeView } from "./FileTreeView.tsx";
import "./files.css";

export interface FilesEditorProps {
  readonly threadId: string;
  /** "← Voltar à conversa". */
  readonly onBack: () => void;
  /** "Ver no diff". */
  readonly onViewDiff: () => void;
  /** Bumped by `Ctrl+P`: focus the filter of the tree. */
  readonly filterRequest: number;
}

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** "12 KB", "48 MB". */
export function formatSize(i18n: Pick<I18n, "t">, bytes: number): string {
  if (bytes < 1024) return i18n.t("files.size.bytes", { n: bytes });
  if (bytes < 1024 * 1024) return i18n.t("files.size.kb", { n: Math.round(bytes / 1024) });
  return i18n.t("files.size.mb", { n: Math.round((bytes / (1024 * 1024)) * 10) / 10 });
}

/** CodeMirror's phrases in the UI language (search panel). */
function editorPhrases(i18n: Pick<I18n, "t">): Record<string, string> {
  return {
    Find: i18n.t("files.cm.find"),
    Replace: i18n.t("files.cm.replace"),
    next: i18n.t("files.cm.next"),
    previous: i18n.t("files.cm.previous"),
    all: i18n.t("files.cm.all"),
    "match case": i18n.t("files.cm.matchCase"),
    regexp: i18n.t("files.cm.regexp"),
    "by word": i18n.t("files.cm.byWord"),
    replace: i18n.t("files.cm.replaceOne"),
    "replace all": i18n.t("files.cm.replaceAll"),
    close: i18n.t("files.cm.close"),
    "Go to line": i18n.t("files.cm.goToLine"),
    go: i18n.t("files.cm.go"),
    "current match": i18n.t("files.cm.currentMatch"),
    "on line": i18n.t("files.cm.onLine"),
    "replaced match on line $": i18n.t("files.cm.replacedOne"),
    "replaced $ matches": i18n.t("files.cm.replacedMany"),
    "Folded lines": i18n.t("files.cm.foldedLines"),
    "Unfolded lines": i18n.t("files.cm.unfoldedLines"),
    "Fold line": i18n.t("files.cm.foldLine"),
    "Unfold line": i18n.t("files.cm.unfoldLine"),
  };
}

export function FilesEditor(props: FilesEditorProps): JSX.Element {
  const i18n = useI18n();
  const hub = useFilesHub();
  const projects = useProjects();
  const files = createMemo(() => hub?.forThread(props.threadId));
  const editor = () => files()?.editor;
  const tree = () => files()?.tree;
  const [closing, setClosing] = createSignal<string | undefined>(undefined);
  const [announcement, setAnnouncement] = createSignal("");
  let filterInput: HTMLInputElement | undefined;

  const thread = createMemo((): Thread | undefined => {
    for (const list of Object.values(projects.state.threads)) {
      const found = list.find((candidate) => candidate.id === props.threadId);
      if (found !== undefined) return found;
    }
    return undefined;
  });
  const branch = () => {
    const workspace = thread()?.workspace;
    return workspace?.kind === "worktree" ? workspace.branch : undefined;
  };

  const active = createMemo((): EditorTab | undefined => {
    const current = editor();
    const path = current?.state.active;
    return path === undefined ? undefined : current?.tab(path);
  });

  onSettled(() => {
    const current = tree();
    if (current !== undefined && current.state.dirs[""] === undefined) void current.load();
  });

  // `Ctrl+P` (and opening the screen with it): the filter of the tree.
  createEffect(
    () => props.filterRequest,
    (request) => {
      if (request > 0) queueMicrotask(() => filterInput?.focus());
    },
  );

  // The open file shows in the tree.
  createEffect(
    () => editor()?.state.active,
    (path) => {
      if (path !== undefined) void tree()?.reveal(path);
    },
  );

  const open = (path: string) => void editor()?.open(path);

  const save = async (path: string, text: string) => {
    const ok = await editor()?.save(path, text);
    if (ok === true) setAnnouncement(i18n.t("files.editor.saved", { path }));
  };

  const requestClose = (path: string) => {
    if (editor()?.tab(path)?.dirty === true) setClosing(path);
    else editor()?.close(path);
  };

  /** The text in the editor right now, for "Sobrescrever". */
  let currentText: (() => string | undefined) | undefined;

  const stateText = (tab: EditorTab) =>
    tab.saving
      ? i18n.t("files.editor.state.saving")
      : tab.dirty
        ? i18n.t("files.editor.state.dirty")
        : i18n.t("files.editor.state.saved");

  const encodingText = (tab: EditorTab) => i18n.t(`files.encoding.${tab.encoding}`);

  const phrases = createMemo(() => editorPhrases(i18n));

  const onTabsKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    const current = editor();
    if (current === undefined) return;
    const tabs = current.state.tabs;
    const index = tabs.findIndex((tab) => tab.path === current.state.active);
    const next = tabs[(index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
    if (next === undefined) return;
    event.preventDefault();
    current.activate(next.path);
    queueMicrotask(() =>
      (document.querySelector(`[data-etab="${CSS.escape(next.path)}"]`) as HTMLElement | null)?.focus(),
    );
  };

  return (
    <div class="feditor">
      <nav class="ftree-pane" aria-label={i18n.t("files.tree.label")}>
        <Show when={tree()}>
          {(current) => (
            <FileTreeView
              tree={current()}
              idPrefix="feditor"
              selected={editor()?.state.active}
              caption={branch()}
              onOpen={open}
              filterRef={(element) => (filterInput = element)}
            />
          )}
        </Show>
      </nav>
      <section class="ed-main" aria-label={i18n.t("files.editor.region")}>
        <div class="ed-tabs">
          <IconButton
            size="sm"
            variant="ghost"
            icon="arrow-left"
            label={i18n.t("files.editor.back")}
            onClick={() => props.onBack()}
          />
          <div class="ed-tablist" role="tablist" aria-label={i18n.t("files.editor.tabs")} onKeyDown={onTabsKeyDown}>
            <For each={editor()?.state.tabs ?? []} keyed={(tab) => tab.path}>
              {(tab) => (
                <div
                  class={["etab", { selected: editor()?.state.active === tab().path, dirty: tab().dirty }]}
                  role="presentation"
                >
                  <button
                    type="button"
                    role="tab"
                    class="etab-name"
                    data-etab={tab().path}
                    aria-selected={editor()?.state.active === tab().path ? "true" : "false"}
                    aria-controls="feditor-body"
                    tabindex={editor()?.state.active === tab().path ? 0 : -1}
                    title={tab().path}
                    onClick={() => editor()?.activate(tab().path)}
                    onAuxClick={(event) => {
                      if (event.button === 1) requestClose(tab().path);
                    }}
                  >
                    <Icon name={languageFor(tab().path).load === undefined ? "file" : "file-code"} />
                    <span class="ellipsis">{nameOf(tab().path)}</span>
                    <Show when={tab().dirty}>
                      <span class="etab-dot" aria-hidden="true" />
                      <span class="visually-hidden">{`, ${i18n.t("files.editor.state.unsaved")}`}</span>
                    </Show>
                  </button>
                  <button
                    type="button"
                    class="x"
                    tabindex={-1}
                    aria-label={i18n.t("files.editor.close", { path: tab().path })}
                    title={i18n.t("files.editor.close", { path: tab().path })}
                    onClick={() => requestClose(tab().path)}
                  >
                    <Icon name="x" />
                  </button>
                </div>
              )}
            </For>
          </div>
          <span class="ed-spacer" />
          <Show when={active()?.status === "ready" ? active() : undefined}>
            {(tab) => (
              <span class="cap ed-state" aria-hidden="true">
                {stateText(tab())}
              </span>
            )}
          </Show>
          <Show when={active()?.status === "ready" && active()?.dirty === true}>
            <Button
              size="sm"
              variant="ghost"
              icon="device-floppy"
              loading={active()?.saving === true}
              onClick={() => {
                const tab = active();
                const text = currentText?.();
                if (tab !== undefined && text !== undefined) void save(tab.path, text);
              }}
            >
              {i18n.t("files.editor.save")}
            </Button>
          </Show>
          <Button size="sm" variant="ghost" icon="git-compare" onClick={() => props.onViewDiff()}>
            {i18n.t("files.editor.viewDiff")}
          </Button>
        </div>
        <Show when={active()}>
          {(tab) => (
            <div class="ed-path">
              <span class="mono ellipsis">
                <For each={tab().path.split("/").slice(0, -1)}>{(segment) => <>{`${segment} / `}</>}</For>
                <b>{nameOf(tab().path)}</b>
              </span>
              <span class="ed-spacer" />
              <Show when={tab().status === "ready"}>
                <span class="cap">
                  {[languageFor(tab().path).name, encodingText(tab()), tab().eol.toUpperCase()]
                    .filter((part) => part !== "")
                    .join(" · ")}
                </span>
              </Show>
              <Show when={tab().status === "tooLarge" || tab().status === "binary"}>
                <span class="cap">{formatSize(i18n, tab().size)}</span>
              </Show>
            </div>
          )}
        </Show>
        <Show when={active()?.conflict !== undefined ? active() : undefined}>
          {(tab) => (
            <div class="notice warn ed-note" role="alert">
              <Icon name="alert-triangle" />
              <span class="notice-text">
                {tab().conflict === "deleted"
                  ? i18n.t("files.editor.deleted.text")
                  : tab().conflictOnSave
                    ? i18n.t("files.editor.conflict.text")
                    : i18n.t("files.editor.changed.text")}
              </span>
              <Button size="sm" variant="secondary" onClick={() => void editor()?.reload(tab().path)}>
                {i18n.t("files.editor.changed.reload")}
              </Button>
              <Show
                when={tab().conflictOnSave}
                fallback={
                  <Button size="sm" variant="ghost" onClick={() => void editor()?.keepMine(tab().path)}>
                    {i18n.t("files.editor.changed.keep")}
                  </Button>
                }
              >
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    const text = currentText?.();
                    if (text !== undefined) void editor()?.overwrite(tab().path, text);
                  }}
                >
                  {i18n.t("files.editor.conflict.overwrite")}
                </Button>
              </Show>
            </div>
          )}
        </Show>
        <Show when={active()?.status === "ready" && active()?.failure !== undefined ? active() : undefined}>
          {(tab) => (
            <div class="notice danger ed-note" role="alert">
              <Icon name="alert-circle" />
              <span class="notice-text">
                {i18n.t((tab().failure?.key ?? "errors.unknown") as TranslationKey, tab().failure?.vars)}
              </span>
              <IconButton
                size="sm"
                variant="ghost"
                icon="x"
                label={i18n.t("files.editor.dismiss")}
                onClick={() => editor()?.dismissFailure(tab().path)}
              />
            </div>
          )}
        </Show>
        <div id="feditor-body" class="ed-body" role="tabpanel">
          <Show when={editor()}>
            {(current) => (
              <div class="ed-code-wrap" hidden={active()?.status !== "ready"}>
                <CodeEditor
                  controller={current()}
                  path={active()?.path ?? ""}
                  phrases={phrases()}
                  labelFor={(file) => i18n.t("files.editor.label", { path: file })}
                  onSave={(file, text) => void save(file, text)}
                  controls={(controls) => (currentText = controls.text)}
                />
              </div>
            )}
          </Show>
          <Switch>
            <Match when={active() === undefined}>
              <div class="ed-empty">
                <div class="empty">
                  <div class="empty-ico">
                    <Icon name="file-code" />
                  </div>
                  <h2 class="empty-title">{i18n.t("files.editor.empty.title")}</h2>
                  <p class="empty-text">{i18n.t("files.editor.empty.text")}</p>
                </div>
              </div>
            </Match>
            <Match when={active()?.status === "loading"}>
              <div class="ed-empty">
                <Spinner label={i18n.t("files.editor.loading")} />
              </div>
            </Match>
            <Match when={active()?.status === "binary" || active()?.status === "tooLarge" ? active() : undefined}>
              {(tab) => (
                <div class="ed-empty">
                  <div class="empty">
                    <div class="empty-ico">
                      <Icon name="file-alert" />
                    </div>
                    <h2 class="empty-title">
                      {tab().status === "binary"
                        ? i18n.t("files.editor.binary.title")
                        : i18n.t("files.editor.tooLarge.title")}
                    </h2>
                    <p class="empty-text">
                      {i18n.t(tab().status === "binary" ? "files.editor.binary.text" : "files.editor.tooLarge.text", {
                        name: nameOf(tab().path),
                        size: formatSize(i18n, tab().size),
                      })}
                    </p>
                  </div>
                </div>
              )}
            </Match>
            <Match when={active()?.status === "missing" || active()?.status === "error" ? active() : undefined}>
              {(tab) => (
                <div class="ed-empty">
                  <div class="empty" role="alert">
                    <div class="empty-ico">
                      <Icon name="alert-triangle" />
                    </div>
                    <h2 class="empty-title">
                      {tab().status === "missing"
                        ? i18n.t("files.editor.missing.title")
                        : i18n.t("files.editor.error.title")}
                    </h2>
                    <p class="empty-text">
                      {tab().status === "missing"
                        ? i18n.t("files.editor.missing.text", { path: tab().path })
                        : i18n.t((tab().failure?.key ?? "errors.unknown") as TranslationKey, tab().failure?.vars)}
                    </p>
                    <p>
                      <Button size="sm" variant="secondary" onClick={() => void editor()?.reload(tab().path)}>
                        {i18n.t("files.editor.retry")}
                      </Button>
                    </p>
                  </div>
                </div>
              )}
            </Match>
          </Switch>
        </div>
        <p class="visually-hidden" aria-live="polite">
          {announcement()}
        </p>
      </section>
      <Dialog
        open={closing() !== undefined}
        onOpenChange={(open) => {
          if (!open) setClosing(undefined);
        }}
        title={i18n.t("files.editor.discard.title", { path: closing() ?? "" })}
        description={i18n.t("files.editor.discard.text")}
        actions={
          <>
            <Button variant="ghost" onClick={() => setClosing(undefined)}>
              {i18n.t("files.editor.discard.cancel")}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                const path = closing();
                setClosing(undefined);
                if (path !== undefined) editor()?.close(path);
              }}
            >
              {i18n.t("files.editor.discard.confirm")}
            </Button>
          </>
        }
      />
    </div>
  );
}
