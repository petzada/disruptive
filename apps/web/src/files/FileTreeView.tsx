/**
 * The file tree (screen 15, `.ftree`): an ARIA `tree` with one roving `treeitem` focus. Arrows move
 * and open or close folders, Enter opens a file, Home/End jump. Folders load when they open; the
 * files the thread touched carry their mark (A, M, R). The filter searches the whole worktree
 * (`workspace.searchFiles`) and shows the files found as a flat list (`Ctrl+P` focuses it).
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, IconButton, Kbd, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, For, Match, Show, Switch } from "solid-js";

import { isCodeFile } from "../lib/files/language.ts";
import { type FileTreeController, type FileTreeRow, fileTreeKeyAction, visibleRows } from "../lib/files/tree.ts";

export interface FileTreeViewProps {
  readonly tree: FileTreeController;
  /** Unique per place the tree is shown (ids of the rows). */
  readonly idPrefix: string;
  /** The file open in the editor, highlighted. */
  readonly selected?: string | undefined;
  readonly onOpen: (path: string) => void;
  /** Receives the filter input, for `Ctrl+P`. */
  readonly filterRef?: (element: HTMLInputElement) => void;
  /** Extra line under the title (the branch). */
  readonly caption?: string | undefined;
}

const MARK_LABEL: Readonly<Record<string, TranslationKey>> = {
  A: "files.tree.markA",
  M: "files.tree.markM",
  R: "files.tree.markR",
};

export function FileTreeView(props: FileTreeViewProps): JSX.Element {
  const i18n = useI18n();
  const tree = () => props.tree;
  const rows = createMemo(() => visibleRows(tree().state));
  const rowId = (path: string) => `${props.idPrefix}-${encodeURIComponent(path).replaceAll("%", "_")}`;

  /** The row that takes Tab: the focused one, else the open file, else the first. */
  const tabStop = createMemo(() => {
    const all = rows();
    const focused = tree().state.focused;
    if (focused !== undefined && all.some((row) => row.path === focused)) return focused;
    if (props.selected !== undefined && all.some((row) => row.path === props.selected)) return props.selected;
    return all[0]?.path;
  });

  const focusRow = (path: string) => {
    tree().focus(path);
    queueMicrotask(() => document.getElementById(rowId(path))?.focus());
  };

  const activate = (row: FileTreeRow) => {
    tree().focus(row.path);
    if (row.kind === "file") props.onOpen(row.path);
    else void tree().toggle(row.path);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const action = fileTreeKeyAction(rows(), tabStop(), event);
    if (action === undefined) return;
    event.preventDefault();
    switch (action.type) {
      case "focus":
        focusRow(action.path);
        break;
      case "open":
        props.onOpen(action.path);
        break;
      case "expand":
        void tree().expand(action.path);
        break;
      case "collapse":
        tree().collapse(action.path);
        break;
    }
  };

  const onFilterKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowDown") {
      const first = rows()[0];
      if (first === undefined) return;
      event.preventDefault();
      focusRow(first.path);
    } else if (event.key === "Enter") {
      const first = rows()[0];
      if (first?.kind === "file") {
        event.preventDefault();
        props.onOpen(first.path);
      }
    } else if (event.key === "Escape" && tree().state.filter !== "") {
      event.preventDefault();
      tree().setFilter("");
    }
  };

  const root = () => tree().state.dirs[""];

  return (
    <div class="ftree">
      <div class="ftree-head">
        <span class="ftree-title">{i18n.t("files.tree.title")}</span>
        <Show when={props.caption}>{(caption) => <span class="cap ellipsis">{caption()}</span>}</Show>
        <span class="ftree-spacer" />
        <IconButton
          variant="ghost"
          size="sm"
          icon={tree().state.showIgnored ? "eye" : "eye-off"}
          pressed={tree().state.showIgnored}
          label={i18n.t("files.tree.showIgnored")}
          onClick={() => void tree().setShowIgnored(!tree().state.showIgnored)}
        />
      </div>
      <label class="ftree-filter">
        <Icon name="search" />
        <input
          type="search"
          value={tree().state.filter}
          placeholder={i18n.t("files.tree.filter")}
          aria-label={i18n.t("files.tree.filterLabel")}
          aria-controls={`${props.idPrefix}-tree`}
          onInput={(event) => tree().setFilter(event.currentTarget.value)}
          onKeyDown={onFilterKeyDown}
          ref={(element) => props.filterRef?.(element)}
        />
        <Kbd>Ctrl P</Kbd>
      </label>
      <Switch>
        <Match when={root() === undefined || (root()?.status === "loading" && rows().length === 0)}>
          <div class="ftree-note">
            <Spinner label={i18n.t("files.tree.loading")} />
          </div>
        </Match>
        <Match when={root()?.status === "error"}>
          <div class="ftree-note" role="alert">
            <p class="cap">
              {i18n.t((tree().failure()?.key ?? "files.tree.error") as TranslationKey, tree().failure()?.vars)}
            </p>
            <Button size="sm" variant="secondary" onClick={() => void tree().load()}>
              {i18n.t("files.tree.retry")}
            </Button>
          </div>
        </Match>
        <Match when={rows().length === 0 && tree().searching()}>
          <div class="ftree-note">
            <Spinner label={i18n.t("files.tree.searching")} />
          </div>
        </Match>
        <Match when={rows().length === 0}>
          <p class="ftree-note cap">
            {tree().state.filter.trim() === ""
              ? i18n.t("files.tree.empty")
              : i18n.t("files.tree.noMatch", { query: tree().state.filter.trim() })}
          </p>
        </Match>
        <Match when={true}>
          <div
            id={`${props.idPrefix}-tree`}
            class="ftree-list"
            role="tree"
            aria-label={i18n.t("files.tree.label")}
            aria-busy={tree().searching() ? "true" : undefined}
          >
            <For each={rows()} keyed={(row) => row.path}>
              {(row) => (
                <div
                  id={rowId(row().path)}
                  role="treeitem"
                  class={[
                    "tnode",
                    {
                      selected: props.selected === row().path,
                      ignored: row().ignored,
                    },
                  ]}
                  style={{ "--d": String(row().depth) }}
                  tabindex={tabStop() === row().path ? 0 : -1}
                  aria-level={row().depth + 1}
                  aria-setsize={row().size}
                  aria-posinset={row().position}
                  aria-expanded={row().kind === "dir" ? (row().expanded ? "true" : "false") : undefined}
                  aria-selected={props.selected === row().path ? "true" : "false"}
                  aria-busy={row().loading ? "true" : undefined}
                  title={row().path}
                  onFocus={() => {
                    if (tree().state.focused !== row().path) tree().focus(row().path);
                  }}
                  onClick={() => activate(row())}
                  onKeyDown={onKeyDown}
                >
                  <Icon
                    name={
                      row().kind === "dir"
                        ? row().expanded
                          ? "folder-open"
                          : "folder"
                        : isCodeFile(row().path)
                          ? "file-code"
                          : "file"
                    }
                  />
                  <span class="ellipsis">{row().name}</span>
                  <Show when={row().mark}>
                    {(mark) => (
                      <span
                        class={["tm", mark() === "A" ? "a" : "m"]}
                        title={i18n.t(MARK_LABEL[mark()] ?? "files.tree.markM")}
                      >
                        {mark()}
                        <span class="visually-hidden">{`, ${i18n.t(MARK_LABEL[mark()] ?? "files.tree.markM")}`}</span>
                      </span>
                    )}
                  </Show>
                  <Show when={row().ignored}>
                    <span class="visually-hidden">{`, ${i18n.t("files.tree.ignored")}`}</span>
                  </Show>
                </div>
              )}
            </For>
          </div>
        </Match>
      </Switch>
    </div>
  );
}
