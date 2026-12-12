/**
 * Terminal panel (spec m1/06 §Terminal; ADR 0003 §Layout: the bottom panel, `Ctrl+J`). Global tabs:
 * "+" opens a terminal in the active thread's worktree (or the project folder, or the user folder),
 * tabs rename with a double click or F2, closing kills the process tree, and an exited shell keeps
 * its tab with "Reabrir". Look from screen 15 (`.ttabs`, `.tinfo`, `.tfoot`).
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, IconButton, Kbd } from "@disruptive/ui";
import { useLocation } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onCleanup, onSettled, Show } from "solid-js";

import { usePrefs } from "../lib/prefs/context.ts";
import { useProjects } from "../lib/projects/store.ts";
import { terminalShortcut } from "../lib/terminal/shortcuts.ts";
import { type TerminalTab, tabTitle } from "../lib/terminal/state.ts";
import { useTerminals } from "../lib/terminal/store.ts";
import { readTokensFrom, TERMINAL_FONT_TOKEN, terminalThemeFromTokens } from "../lib/terminal/theme.ts";
import { threadIdFromPath } from "../shell/sidebar/Sidebar.tsx";
import { type TerminalControls, TerminalView } from "./TerminalView.tsx";
import "./terminal.css";

const PANEL_ID = "terminal-panel";
const tabId = (id: string) => `terminal-tab-${id}`;

/** Follows `data-theme` on `<html>` (set by the preferences) and re-reads the tokens on each change. */
function useTokenTheme() {
  const read = () => {
    const tokens = readTokensFrom(document.documentElement);
    return { theme: terminalThemeFromTokens(tokens), font: tokens(TERMINAL_FONT_TOKEN).trim() };
  };
  const [current, setCurrent] = createSignal(read());
  onSettled(() => {
    const observer = new MutationObserver(() => setCurrent(read()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  });
  return current;
}

export function TerminalPanel(props: { readonly headingId: string }): JSX.Element {
  const i18n = useI18n();
  const prefs = usePrefs();
  const projects = useProjects();
  const terminals = useTerminals();
  const location = useLocation();
  const tokens = useTokenTheme();
  const controls = new Map<string, TerminalControls>();
  const [renaming, setRenaming] = createSignal<string | undefined>(undefined);

  const tabs = () => terminals.state.tabs;
  const active = createMemo(() => tabs().find((tab) => tab.id === terminals.state.activeId));

  /** Spec: the worktree of the active thread, else the project folder, else the server's default (home). */
  const cwdForNew = (): { cwd?: string; threadId?: string } => {
    const threadId = threadIdFromPath(location.pathname);
    if (threadId !== undefined) {
      for (const list of Object.values(projects.state.threads)) {
        const thread = list.find((candidate) => candidate.id === threadId);
        if (thread !== undefined) return { cwd: thread.workspace.path, threadId };
      }
    }
    const projectId = /^\/new\/([^/]+)/.exec(location.pathname)?.[1];
    const project = projectId === undefined ? undefined : projects.state.projects[decodeURIComponent(projectId)];
    return project === undefined ? {} : { cwd: project.path };
  };

  const focusActive = () => {
    const id = terminals.state.activeId;
    if (id !== undefined) requestAnimationFrame(() => controls.get(id)?.focus());
  };

  const createNew = async () => {
    if (!terminals.available || terminals.creating()) return;
    const id = await terminals.create(cwdForNew().cwd);
    if (id !== undefined) requestAnimationFrame(() => controls.get(id)?.focus());
  };

  // Ctrl+` and Ctrl+Shift+` from anywhere in the app (the terminal itself lets them through).
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    const shortcut = terminalShortcut(event);
    if (shortcut === undefined) return;
    event.preventDefault();
    prefs.setPanel("bottom", true);
    if (shortcut === "new" || tabs().length === 0) void createNew();
    else focusActive();
  };
  window.addEventListener("keydown", onKeyDown);
  onCleanup(() => window.removeEventListener("keydown", onKeyDown));

  const select = (id: string) => {
    terminals.select(id);
    focusActive();
  };

  // Tabs: arrows move (and select), Home/End jump, F2 renames, Delete closes.
  const onTabKeyDown = (event: KeyboardEvent, tab: TerminalTab) => {
    const list = tabs();
    const index = list.findIndex((candidate) => candidate.id === tab.id);
    let next: TerminalTab | undefined;
    if (event.key === "ArrowRight") next = list[(index + 1) % list.length];
    else if (event.key === "ArrowLeft") next = list[(index - 1 + list.length) % list.length];
    else if (event.key === "Home") next = list[0];
    else if (event.key === "End") next = list.at(-1);
    else if (event.key === "F2") {
      event.preventDefault();
      setRenaming(tab.id);
      return;
    } else if (event.key === "Delete") {
      event.preventDefault();
      void terminals.close(tab.id);
      return;
    }
    if (next === undefined) return;
    event.preventDefault();
    terminals.select(next.id);
    document.getElementById(tabId(next.id))?.focus();
  };

  const commitRename = (id: string, value: string) => {
    if (renaming() !== id) return;
    terminals.rename(id, value);
    setRenaming(undefined);
    document.getElementById(tabId(id))?.focus();
  };

  const statusText = (tab: TerminalTab) =>
    tab.status === "running" ? i18n.t("terminal.running") : i18n.t("terminal.exited", { code: tab.exitCode ?? 0 });

  return (
    <div class="pterm terminal-panel">
      <h2 id={props.headingId} class="visually-hidden">
        {i18n.t("shell.bottomPanel.title")}
      </h2>
      <div class="ttabs">
        <div class="ttabs-list" role="tablist" aria-label={i18n.t("terminal.tabs")}>
          <For each={tabs()}>
            {(tab) => (
              <div class={["ttab-item", { selected: tab.id === terminals.state.activeId }]}>
                <Show
                  when={renaming() === tab.id}
                  fallback={
                    <button
                      type="button"
                      role="tab"
                      id={tabId(tab.id)}
                      class={["ttab", { selected: tab.id === terminals.state.activeId }]}
                      aria-selected={tab.id === terminals.state.activeId ? "true" : "false"}
                      aria-controls={PANEL_ID}
                      tabindex={tab.id === terminals.state.activeId ? 0 : -1}
                      title={`${tabTitle(tab)} · ${tab.cwd}\n${i18n.t("terminal.renameHint")}`}
                      onClick={() => select(tab.id)}
                      onDblClick={() => setRenaming(tab.id)}
                      onKeyDown={(event) => onTabKeyDown(event, tab)}
                    >
                      <Icon name="terminal-2" />
                      <span class="ellipsis">{tabTitle(tab)}</span>
                      <span
                        class={[
                          "tdot",
                          {
                            run: tab.status === "running",
                            err: tab.status === "exited" && (tab.exitCode ?? 0) !== 0,
                          },
                        ]}
                        aria-hidden="true"
                      />
                      <span class="visually-hidden">{statusText(tab)}</span>
                    </button>
                  }
                >
                  <input
                    class="ttab-rename"
                    aria-label={i18n.t("terminal.renameLabel")}
                    value={tabTitle(tab)}
                    ref={(element) => {
                      requestAnimationFrame(() => {
                        element.focus();
                        element.select();
                      });
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") commitRename(tab.id, event.currentTarget.value);
                      else if (event.key === "Escape") {
                        event.preventDefault();
                        setRenaming(undefined);
                        document.getElementById(tabId(tab.id))?.focus();
                      }
                    }}
                    onBlur={(event) => commitRename(tab.id, event.currentTarget.value)}
                  />
                </Show>
                <IconButton
                  icon="x"
                  size="sm"
                  class="ttab-close"
                  tabindex={-1}
                  label={i18n.t("terminal.close", { title: tabTitle(tab) })}
                  tooltip={false}
                  onClick={() => void terminals.close(tab.id)}
                />
              </div>
            )}
          </For>
        </div>
        <Show when={terminals.available}>
          <IconButton
            icon="plus"
            size="sm"
            label={i18n.t("shell.shortcut", { action: i18n.t("terminal.new"), keys: "Ctrl Shift `" })}
            disabled={terminals.creating()}
            onClick={() => void createNew()}
          />
        </Show>
        <span class="ttabs-spacer" />
        <Show when={active()?.status === "running"}>
          <IconButton
            icon="player-stop"
            size="sm"
            label={i18n.t("terminal.stop")}
            onClick={() => {
              const id = terminals.state.activeId;
              if (id !== undefined) controls.get(id)?.interrupt();
            }}
          />
        </Show>
      </div>

      <Show when={active()}>
        {(tab) => (
          <div class="tinfo">
            <span class="mono ellipsis" title={tab().cwd}>
              {tab().cwd}
            </span>
            <span class="ttabs-spacer" />
            <span class={["cap", { "terminal-exit-error": tab().status === "exited" && (tab().exitCode ?? 0) !== 0 }]}>
              {statusText(tab())}
            </span>
          </div>
        )}
      </Show>

      <div
        id={PANEL_ID}
        class="terminal-body"
        role="tabpanel"
        aria-labelledby={active() === undefined ? undefined : tabId(active()?.id ?? "")}
      >
        <For each={tabs()}>
          {(tab) => (
            <TerminalView
              terminalId={tab.id}
              cwd={tab.cwd}
              active={tab.id === terminals.state.activeId}
              theme={tokens().theme}
              fontFamily={tokens().font}
              labels={{
                input: i18n.t("terminal.input", { title: tabTitle(tab) }),
                scrollbar: i18n.t("terminal.scrollback", { title: tabTitle(tab) }),
              }}
              loadFailedText={i18n.t("terminal.loadFailed")}
              controls={(next) => controls.set(tab.id, next)}
            />
          )}
        </For>
        <Show when={tabs().length === 0}>
          <div class="empty terminal-empty">
            <div class="empty-ico">
              <Icon name="terminal-2" />
            </div>
            <div class="empty-title">{i18n.t("terminal.emptyTitle")}</div>
            <Show when={terminals.available} fallback={<div class="empty-text">{i18n.t("terminal.noServer")}</div>}>
              <div class="empty-text">{i18n.t("terminal.emptyText")}</div>
              <div class="actions">
                <Button variant="secondary" loading={terminals.creating()} onClick={() => void createNew()}>
                  {i18n.t("terminal.open")} <Kbd>Ctrl</Kbd>
                  <Kbd>`</Kbd>
                </Button>
              </div>
            </Show>
          </div>
        </Show>
      </div>

      <Show
        when={terminals.failure()}
        fallback={
          <Show when={active()?.status === "exited" ? active() : undefined}>
            {(tab) => (
              <div class="tfoot">
                <div class={["notice", { danger: (tab().exitCode ?? 0) !== 0 }]} role="status">
                  <Icon name={(tab().exitCode ?? 0) === 0 ? "info-circle" : "alert-circle"} />
                  <span class="notice-text">{i18n.t("terminal.exitedNotice", { code: tab().exitCode ?? 0 })}</span>
                  <Button variant="secondary" size="sm" icon="refresh" onClick={() => void terminals.reopen(tab().id)}>
                    {i18n.t("terminal.reopen")}
                  </Button>
                </div>
              </div>
            )}
          </Show>
        }
      >
        {(failure) => (
          <div class="tfoot">
            <div class="notice danger" role="alert">
              <Icon name="alert-circle" />
              <span class="notice-text">{i18n.t(failure().key as TranslationKey, failure().vars)}</span>
              <IconButton
                icon="x"
                size="sm"
                label={i18n.t("ui.toast.dismiss")}
                onClick={() => terminals.dismissFailure()}
              />
            </div>
          </div>
        )}
      </Show>
    </div>
  );
}
