/**
 * The list of changed files (screen 11, left column): a tree collapsible by folder with the status
 * (A, M, D, R), the +/− of each file, "Visto" and the dot of a file that changed since the screen
 * opened. Keyboard: arrows or J/K move, → and ← open and close a folder, Enter or Space shows the file.
 */
import type { DiffFile } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Badge, Icon } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";

import { type TreeRow, treeRows } from "../lib/diff/tree.ts";
import { useDiffScreen } from "./context.ts";

const rowId = (path: string) => `diff-tree-${encodeURIComponent(path)}`;

export function FileDelta(props: { readonly file: DiffFile }): JSX.Element {
  const i18n = useI18n();
  return (
    <span class="delta">
      <Switch>
        <Match when={props.file.binary}>
          <Badge>{i18n.t(`diff.status.${props.file.status}`)}</Badge>
        </Match>
        <Match when={props.file.status === "A"}>
          <Badge tone="success">{i18n.t("diff.status.A")}</Badge>
        </Match>
        <Match when={props.file.status === "D"}>
          <Badge tone="danger">{i18n.t("diff.status.D")}</Badge>
        </Match>
        <Match when={true}>
          <Show when={props.file.status === "R"}>
            <Badge>{i18n.t("diff.status.R")}</Badge>{" "}
          </Show>
          <Show when={props.file.additions > 0}>
            <span class="add">+{props.file.additions}</span>
          </Show>
          <Show when={props.file.additions > 0 && props.file.deletions > 0}> </Show>
          <Show when={props.file.deletions > 0}>
            <span class="del">−{props.file.deletions}</span>
          </Show>
        </Match>
      </Switch>
    </span>
  );
}

export function FileTree(): JSX.Element {
  const i18n = useI18n();
  const screen = useDiffScreen();
  const state = screen.controller.state;
  const files = createMemo(() => new Map(state.files.map((file) => [file.path, file])));
  const rows = createMemo(() => treeRows(state.files, new Set(screen.ui.collapsedFolders)));
  const seenCount = createMemo(() => state.files.filter((file) => state.seen[file.path] !== undefined).length);
  // Row with the keyboard cursor (a folder or a file); follows the selected file.
  const [cursor, setCursor] = createSignal<string | undefined>(undefined);
  const active = createMemo(() => {
    const current = cursor() ?? screen.ui.selected;
    return rows().some((row) => row.path === current) ? current : rows()[0]?.path;
  });

  const toggleFolder = (path: string, open?: boolean) => {
    screen.setUi((draft) => {
      const collapsed = draft.collapsedFolders.includes(path);
      const shouldCollapse = open === undefined ? !collapsed : !open;
      if (shouldCollapse && !collapsed) draft.collapsedFolders.push(path);
      if (!shouldCollapse && collapsed) draft.collapsedFolders = draft.collapsedFolders.filter((item) => item !== path);
    });
  };

  const activate = (row: TreeRow) => {
    setCursor(row.path);
    if (row.kind === "folder") toggleFolder(row.path);
    else screen.revealFile(row.path);
  };

  const move = (step: number) => {
    const list = rows();
    const index = list.findIndex((row) => row.path === active());
    const next = list[Math.min(list.length - 1, Math.max(0, index + step))];
    if (next === undefined) return;
    setCursor(next.path);
    document.getElementById(rowId(next.path))?.scrollIntoView({ block: "nearest" });
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const row = rows().find((candidate) => candidate.path === active());
    switch (event.key) {
      case "ArrowDown":
      case "j":
        move(1);
        break;
      case "ArrowUp":
      case "k":
        move(-1);
        break;
      case "Home":
        move(-rows().length);
        break;
      case "End":
        move(rows().length);
        break;
      case "ArrowRight":
        if (row?.kind === "folder") toggleFolder(row.path, true);
        break;
      case "ArrowLeft":
        if (row?.kind === "folder") toggleFolder(row.path, false);
        break;
      case "Enter":
      case " ":
        if (row !== undefined) activate(row);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  return (
    <nav class="rv-files" aria-label={i18n.t("diff.listLabel")}>
      <div class="p-title">
        <span>{i18n.t("diff.files", { count: state.files.length })}</span>
        <span>{i18n.t("diff.seenCount", { count: seenCount() })}</span>
      </div>
      <div
        class="rv-tree"
        role="tree"
        tabindex={0}
        aria-label={i18n.t("diff.listLabel")}
        aria-activedescendant={active() === undefined ? undefined : rowId(active() ?? "")}
        onKeyDown={onKeyDown}
      >
        <For each={rows()} keyed={(row) => `${row.kind}:${row.path}`}>
          {(row) => (
            <Switch>
              <Match when={row().kind === "folder" ? (row() as Extract<TreeRow, { kind: "folder" }>) : undefined}>
                {(folder) => (
                  // biome-ignore lint/a11y/useKeyWithClickEvents: the tree handles the keys of every row (onKeyDown on role="tree", aria-activedescendant).
                  <div
                    id={rowId(folder().path)}
                    class={["file", "folder", { "is-focus": active() === folder().path }]}
                    role="treeitem"
                    tabindex={-1}
                    aria-level={folder().depth + 1}
                    aria-expanded={folder().collapsed ? "false" : "true"}
                    aria-selected="false"
                    style={{ "--depth": String(folder().depth) }}
                    onClick={() => activate(folder())}
                  >
                    <Icon name={folder().collapsed ? "chevron-right" : "chevron-down"} />
                    <Icon name="folder" />
                    <span class="ellipsis">{folder().name}</span>
                    <Show when={folder().collapsed}>
                      <span class="delta cap">{folder().count}</span>
                    </Show>
                  </div>
                )}
              </Match>
              <Match when={files().get(row().path)}>
                {(file) => (
                  // biome-ignore lint/a11y/useKeyWithClickEvents: the tree handles the keys of every row (onKeyDown on role="tree", aria-activedescendant).
                  <div
                    id={rowId(file().path)}
                    class={[
                      "file",
                      {
                        selected: screen.ui.selected === file().path,
                        done: state.seen[file().path] !== undefined,
                        deleted: file().status === "D",
                        changed: state.changed[file().path] !== undefined,
                        "is-focus": active() === file().path,
                      },
                    ]}
                    role="treeitem"
                    tabindex={-1}
                    aria-level={row().depth + 1}
                    aria-selected={screen.ui.selected === file().path ? "true" : "false"}
                    title={file().from === undefined ? file().path : `${file().from} → ${file().path}`}
                    style={{ "--depth": String(row().depth) }}
                    onClick={() => activate(row())}
                  >
                    <Show when={state.seen[file().path] !== undefined} fallback={<Icon name="file-code" />}>
                      <Icon name="circle-check" class="seen" label={i18n.t("diff.seen")} />
                    </Show>
                    <span class="ellipsis">{row().name}</span>
                    <Show when={state.changed[file().path] !== undefined}>
                      <span class="visually-hidden">{i18n.t("diff.changed")}</span>
                    </Show>
                    <FileDelta file={file()} />
                  </div>
                )}
              </Match>
            </Switch>
          )}
        </For>
      </div>
      <p class="cap rv-hint">{i18n.t("diff.draft.hint")}</p>
      <p class="cap rv-hint">{i18n.t("diff.keys")}</p>
    </nav>
  );
}
