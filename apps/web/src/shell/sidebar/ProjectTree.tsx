/**
 * The project sections of the sidebar as one ARIA tree (spec m1/01 §Seção de projeto): a header row
 * per project (name, threads running, menu) and its threads, with "ver mais (N)". One row is in the
 * tab order (roving tabindex); arrows move, Enter opens, F2 renames, Shift+F10 opens the menu.
 *
 * Presentational: data comes in through props and every change goes out through `handlers`, so it
 * imports no store, router or i18n context (the text comes from `t`).
 */
import type { PermissionMode, Project, Thread } from "@disruptive/contracts";
import type { TranslationKey, TranslationVars } from "@disruptive/i18n";
import {
  Icon,
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuGroup,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";

import { moreRowId, projectRowId, type TreeAction, type TreeRow, threadRowId, treeKeyAction } from "./treeNav.ts";

export type Translate = (key: TranslationKey, vars?: TranslationVars) => string;

/** A project as the tree shows it. */
export interface ProjectNode {
  readonly project: Project;
  /** Threads on screen (the first 5, all of them, or the search hits). */
  readonly threads: ReadonlyArray<Thread>;
  /** Threads behind "ver mais". */
  readonly hidden: number;
  /** "ver mais" was used: the row offers "ver menos". */
  readonly showingAll: boolean;
  /** Threads in "rodando" (all of them, not only the visible ones). */
  readonly running: number;
  /** The threads are showing (not collapsed, or a search forces them open). */
  readonly expanded: boolean;
  /** The project has threads at all (to tell "no threads yet" from "none visible"). */
  readonly hasThreads: boolean;
}

export interface ProjectTreeHandlers {
  readonly openThread: (threadId: string) => void;
  readonly setCollapsed: (projectId: string, collapsed: boolean) => void;
  readonly setShowAll: (projectId: string, showAll: boolean) => void;
  readonly renameProject: (projectId: string, name: string) => void;
  readonly renameThread: (threadId: string, title: string) => void;
  readonly setPinned: (projectId: string, pinned: boolean) => void;
  readonly setPermissionDefault: (projectId: string, mode: PermissionMode) => void;
  /** Undefined: the item shows up disabled, "em breve". */
  readonly revealFolder?: ((project: Project) => void) | undefined;
  /** Asks for confirmation (the dialog lives with the caller). */
  readonly remove: (project: Project) => void;
  /** "A partir de uma issue". Undefined: the item is not shown. */
  readonly newFromIssue?: ((project: Project) => void) | undefined;
  /** A row got the focus (the "active project" of `Ctrl+N`). */
  readonly focusProject?: (projectId: string) => void;
}

export interface ProjectTreeProps {
  readonly nodes: ReadonlyArray<ProjectNode>;
  readonly selectedThreadId?: string | undefined;
  readonly labelledBy: string;
  readonly t: Translate;
  readonly handlers: ProjectTreeHandlers;
  /** Called with the tree element, so the caller can move focus into it (from the search field). */
  readonly ref?: (element: HTMLElement) => void;
}

const STATUS_CLASS: Partial<Record<Thread["status"], string>> = { running: "busy", waiting: "warn", error: "err" };
const STATUS_KEY: Partial<Record<Thread["status"], TranslationKey>> = {
  running: "sidebar.status.running",
  waiting: "sidebar.status.waiting",
  error: "sidebar.status.error",
};

function rowsOf(nodes: ReadonlyArray<ProjectNode>): TreeRow[] {
  const rows: TreeRow[] = [];
  for (const node of nodes) {
    const projectId = node.project.id;
    rows.push({ id: projectRowId(projectId), kind: "project", projectId, expanded: node.expanded });
    if (!node.expanded) continue;
    for (const thread of node.threads) rows.push({ id: threadRowId(thread.id), kind: "thread", projectId });
    if (node.hidden > 0 || node.showingAll) rows.push({ id: moreRowId(projectId), kind: "more", projectId });
  }
  return rows;
}

/** Inline name editor: Enter saves, Esc cancels, leaving the field saves. */
function RenameField(props: {
  readonly value: string;
  readonly label: string;
  readonly onDone: (value: string | undefined) => void;
}): JSX.Element {
  let done = false;
  const finish = (value: string | undefined) => {
    if (done) return;
    done = true;
    props.onDone(value);
  };
  return (
    <input
      class="tree-rename"
      value={props.value}
      aria-label={props.label}
      ref={(element) => {
        queueMicrotask(() => {
          element.focus();
          element.select();
        });
      }}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") {
          event.preventDefault();
          finish(event.currentTarget.value);
        } else if (event.key === "Escape") {
          event.preventDefault();
          finish(undefined);
        }
      }}
      onBlur={(event) => finish(event.currentTarget.value)}
    />
  );
}

export function ProjectTree(props: ProjectTreeProps): JSX.Element {
  const rows = createMemo(() => rowsOf(props.nodes));
  const [focused, setFocused] = createSignal<string | undefined>(undefined);
  const [renaming, setRenaming] = createSignal<string | undefined>(undefined);
  const [menuFor, setMenuFor] = createSignal<string | undefined>(undefined);
  let tree: HTMLDivElement | undefined;

  /** The row in the tab order: the focused one if still there, else the open thread, else the first. */
  const tabStop = createMemo(() => {
    const all = rows();
    const current = focused();
    if (current !== undefined && all.some((row) => row.id === current)) return current;
    const selected = props.selectedThreadId;
    if (selected !== undefined && all.some((row) => row.id === threadRowId(selected))) return threadRowId(selected);
    return all[0]?.id;
  });

  const rowElement = (id: string): HTMLElement | null =>
    tree?.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(id)}"]`) ?? null;

  const focusRow = (id: string) => {
    setFocused(id);
    // The row may only exist after this update (an expanded project's first thread).
    queueMicrotask(() => rowElement(id)?.focus());
  };

  const nodeOf = (projectId: string) => props.nodes.find((node) => node.project.id === projectId);

  const activate = (id: string) => {
    const row = rows().find((candidate) => candidate.id === id);
    if (row === undefined) return;
    if (row.kind === "thread") props.handlers.openThread(id.slice(2));
    else if (row.kind === "more") {
      const node = nodeOf(row.projectId);
      props.handlers.setShowAll(row.projectId, node?.showingAll !== true);
      if (node?.showingAll === true) focusRow(projectRowId(row.projectId));
    } else props.handlers.setCollapsed(row.projectId, row.expanded === true);
  };

  const run = (action: TreeAction) => {
    switch (action.type) {
      case "focus":
        focusRow(action.id);
        return;
      case "activate":
        activate(action.id);
        return;
      case "expand":
        props.handlers.setCollapsed(action.projectId, false);
        return;
      case "collapse":
        props.handlers.setCollapsed(action.projectId, true);
        return;
      case "rename":
        setRenaming(action.id);
        return;
      case "menu":
        setMenuFor(action.projectId);
        return;
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || renaming() !== undefined) return;
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-row-id]") : null;
    const current = target?.dataset.rowId ?? focused();
    const action = treeKeyAction(rows(), current, event);
    if (action === undefined) return;
    event.preventDefault();
    run(action);
  };

  const finishRename = (id: string, value: string | undefined) => {
    setRenaming(undefined);
    focusRow(id);
    if (value === undefined) return;
    const trimmed = value.trim();
    if (id.startsWith("p:")) {
      const node = nodeOf(id.slice(2));
      if (node !== undefined && trimmed !== node.project.name) props.handlers.renameProject(node.project.id, trimmed);
    } else if (id.startsWith("t:") && trimmed !== "") {
      const threadId = id.slice(2);
      const thread = props.nodes.flatMap((node) => node.threads).find((candidate) => candidate.id === threadId);
      if (thread !== undefined && trimmed !== thread.title) props.handlers.renameThread(threadId, trimmed);
    }
  };

  const onFocusIn = (event: FocusEvent) => {
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-row-id]") : null;
    const id = row?.dataset.rowId;
    if (id === undefined) return;
    setFocused(id);
    const projectId = rows().find((candidate) => candidate.id === id)?.projectId;
    if (projectId !== undefined) props.handlers.focusProject?.(projectId);
  };

  return (
    <div
      class="tree"
      role="tree"
      aria-labelledby={props.labelledBy}
      ref={(element) => {
        tree = element;
        props.ref?.(element);
      }}
      onKeyDown={onKeyDown}
      onFocusIn={onFocusIn}
    >
      <For each={props.nodes} keyed={(node) => node.project.id}>
        {(node) => {
          const projectId = () => node().project.id;
          const rowId = () => projectRowId(projectId());
          const noteId = () => `tree-note-${projectId()}`;
          const noGit = () => node().project.defaultBranch === undefined;
          return (
            <div class="tree-section" role="none">
              {/* biome-ignore lint/a11y/useKeyWithClickEvents: the tree handles the keys of every row (onKeyDown on role="tree", roving tabindex). */}
              <div
                class={["nav-item", "tree-project", { "is-pinned": node().project.pinned }]}
                role="treeitem"
                aria-level={1}
                aria-expanded={node().expanded ? "true" : "false"}
                aria-describedby={noGit() ? noteId() : undefined}
                data-row-id={rowId()}
                tabindex={tabStop() === rowId() ? 0 : -1}
                onClick={(event) => {
                  // Clicks inside the menu (a portal) bubble here through the component tree: not the row.
                  if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
                  if (event.target instanceof Element && event.target.closest(".tree-menu") !== null) return;
                  props.handlers.setCollapsed(projectId(), node().expanded);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setMenuFor(projectId());
                }}
              >
                <Icon name={node().expanded ? "chevron-down" : "chevron-right"} class="tree-chevron" />
                <Show
                  when={renaming() === rowId()}
                  fallback={<span class="ellipsis tree-name">{node().project.name}</span>}
                >
                  <RenameField
                    value={node().project.name}
                    label={props.t("sidebar.renameProject")}
                    onDone={(value) => finishRename(rowId(), value)}
                  />
                </Show>
                <Show when={node().project.pinned}>
                  <Icon name="pin" class="tree-pin" label={props.t("sidebar.pinned")} />
                </Show>
                <Show when={node().running > 0}>
                  <span class="count tree-running" title={props.t("sidebar.running", { count: node().running })}>
                    <span class="pip busy" aria-hidden="true" />
                    <span aria-hidden="true">{node().running}</span>
                    <span class="visually-hidden">{props.t("sidebar.running", { count: node().running })}</span>
                  </span>
                </Show>
                <Menu
                  open={menuFor() === projectId()}
                  onOpenChange={(open) => setMenuFor(open ? projectId() : undefined)}
                  placement="bottom-end"
                >
                  <MenuTrigger
                    variant="ghost"
                    size="sm"
                    icon="dots"
                    class="btn-icon tree-menu"
                    tabindex={-1}
                    aria-label={props.t("sidebar.projectMenu", { name: node().project.name })}
                  />
                  <MenuContent>
                    <Show when={props.handlers.newFromIssue}>
                      {(newFromIssue) => (
                        <>
                          <MenuItem
                            icon="circle-dot"
                            onSelect={() => {
                              setMenuFor(undefined);
                              newFromIssue()(node().project);
                            }}
                          >
                            {props.t("sidebar.fromIssue")}
                          </MenuItem>
                          <MenuSeparator />
                        </>
                      )}
                    </Show>
                    <MenuItem
                      icon={node().project.pinned ? "pinned-off" : "pin"}
                      onSelect={() => props.handlers.setPinned(projectId(), !node().project.pinned)}
                    >
                      {node().project.pinned ? props.t("sidebar.unpin") : props.t("sidebar.pin")}
                    </MenuItem>
                    <MenuItem icon="pencil" shortcut="F2" onSelect={() => setRenaming(rowId())}>
                      {props.t("sidebar.rename")}
                    </MenuItem>
                    <MenuItem
                      icon={node().project.collapsed ? "chevron-down" : "chevron-up"}
                      onSelect={() => props.handlers.setCollapsed(projectId(), !node().project.collapsed)}
                    >
                      {node().project.collapsed ? props.t("sidebar.expand") : props.t("sidebar.collapse")}
                    </MenuItem>
                    <MenuItem
                      icon="folder-open"
                      disabled={props.handlers.revealFolder === undefined}
                      detail={props.handlers.revealFolder === undefined ? props.t("sidebar.soon") : undefined}
                      onSelect={() => props.handlers.revealFolder?.(node().project)}
                    >
                      {props.t("sidebar.reveal")}
                    </MenuItem>
                    <MenuSeparator />
                    <MenuGroup label={props.t("sidebar.permission.title")}>
                      <MenuCheckboxItem
                        icon="shield"
                        checked={node().project.permissionModeDefault === "auto"}
                        onChange={() => props.handlers.setPermissionDefault(projectId(), "auto")}
                      >
                        {props.t("sidebar.permission.auto")}
                      </MenuCheckboxItem>
                      <MenuCheckboxItem
                        icon="shield-off"
                        checked={node().project.permissionModeDefault === "bypass"}
                        onChange={() => props.handlers.setPermissionDefault(projectId(), "bypass")}
                      >
                        {props.t("sidebar.permission.bypass")}
                      </MenuCheckboxItem>
                    </MenuGroup>
                    <MenuSeparator />
                    <MenuItem icon="trash" destructive onSelect={() => props.handlers.remove(node().project)}>
                      {props.t("sidebar.remove")}
                    </MenuItem>
                  </MenuContent>
                </Menu>
              </div>
              <Show when={noGit()}>
                <p class="sb-note" id={noteId()}>
                  {props.t("sidebar.noGit")}
                </p>
              </Show>
              <Show when={node().expanded}>
                <Show when={node().hasThreads} fallback={<p class="sb-note">{props.t("sidebar.noThreads")}</p>}>
                  {/* biome-ignore lint/a11y/useSemanticElements: ARIA tree pattern, the threads of a project are a role="group" of treeitems. */}
                  <div role="group" class="tree-group">
                    <For each={node().threads} keyed={(thread) => thread.id}>
                      {(thread) => {
                        const id = () => threadRowId(thread().id);
                        const statusClass = () => STATUS_CLASS[thread().status];
                        const statusKey = () => STATUS_KEY[thread().status];
                        return (
                          // biome-ignore lint/a11y/useKeyWithClickEvents: the tree handles the keys of every row (onKeyDown on role="tree", roving tabindex).
                          <div
                            class={[
                              "nav-item",
                              "thread",
                              "tree-thread",
                              { selected: props.selectedThreadId === thread().id },
                            ]}
                            role="treeitem"
                            aria-level={2}
                            aria-selected={props.selectedThreadId === thread().id ? "true" : "false"}
                            data-row-id={id()}
                            tabindex={tabStop() === id() ? 0 : -1}
                            title={thread().title}
                            onClick={() => props.handlers.openThread(thread().id)}
                          >
                            <Show when={renaming() === id()} fallback={<span class="ellipsis">{thread().title}</span>}>
                              <RenameField
                                value={thread().title}
                                label={props.t("sidebar.renameThread")}
                                onDone={(value) => finishRename(id(), value)}
                              />
                            </Show>
                            <Show when={thread().pr}>
                              {(pr) => (
                                <span class="count tree-pr" title={props.t("sidebar.pr", { number: pr().number })}>
                                  #{pr().number}
                                </span>
                              )}
                            </Show>
                            <Show when={statusKey()}>
                              {(key) => (
                                <span
                                  class={["pip", statusClass()]}
                                  role="img"
                                  aria-label={props.t(key())}
                                  title={props.t(key())}
                                />
                              )}
                            </Show>
                          </div>
                        );
                      }}
                    </For>
                    <Show when={node().hidden > 0 || node().showingAll}>
                      {/* biome-ignore lint/a11y/useKeyWithClickEvents: the tree handles the keys of every row (onKeyDown on role="tree", roving tabindex). */}
                      <div
                        class="nav-item thread tree-more"
                        role="treeitem"
                        aria-level={2}
                        data-row-id={moreRowId(projectId())}
                        tabindex={tabStop() === moreRowId(projectId()) ? 0 : -1}
                        onClick={() => activate(moreRowId(projectId()))}
                      >
                        <Switch>
                          <Match when={node().hidden > 0}>
                            <Icon name="chevron-down" />
                            {props.t("sidebar.showMore", { count: node().hidden })}
                          </Match>
                          <Match when={node().showingAll}>
                            <Icon name="chevron-up" />
                            {props.t("sidebar.showLess")}
                          </Match>
                        </Switch>
                      </div>
                    </Show>
                  </div>
                </Show>
              </Show>
            </div>
          );
        }}
      </For>
    </div>
  );
}
