/**
 * Tabs of the terminal panel (spec m1/06 §Terminal), as plain data. Terminals are global: the tabs
 * do not belong to a thread, so switching threads never touches them. No Solid here: the store
 * (`store.ts`) runs these functions on its draft, and the tests run them on plain objects.
 */
import type { Terminal } from "@disruptive/contracts";

import { type KeyValueStore, readString, STORAGE_PREFIX, writeString } from "../prefs/storage.ts";

export interface TerminalTab {
  readonly id: string;
  /** Title from the server: the name of the `cwd` folder. */
  title: string;
  /** Name given by double-click; wins over `title`. */
  customTitle?: string;
  cwd: string;
  status: "running" | "exited";
  exitCode?: number;
}

export interface TerminalsState {
  /** `idle` before the first `terminal.list`, `ready` after it. */
  status: "idle" | "ready";
  /** In tab order. */
  tabs: TerminalTab[];
  activeId: string | undefined;
}

/**
 * Where a new terminal opens (`terminal.create`): the active thread by id (the server resolves its
 * worktree, or the project folder of a folder thread), else an explicit folder (the project of the
 * "Nova thread"), else nothing (the server's default, the user folder).
 */
export type TerminalTarget = { readonly threadId: string } | { readonly cwd: string } | Record<string, never>;

/** The target for the "+" on `pathname`: `/thread/<id>` sends only the id; `/new/<projectId>` the project folder. */
export function terminalTargetFor(
  pathname: string,
  threadId: string | undefined,
  projectPath: (projectId: string) => string | undefined,
): TerminalTarget {
  if (threadId !== undefined) return { threadId };
  const projectId = /^\/new\/([^/]+)/.exec(pathname)?.[1];
  const path = projectId === undefined ? undefined : projectPath(decodeURIComponent(projectId));
  return path === undefined ? {} : { cwd: path };
}

/** The payload of `terminal.create` for `target`: `cwd` only when there is no thread. */
export function terminalCreatePayload(
  target: TerminalTarget,
  size: { readonly cols: number; readonly rows: number },
): { cwd?: string; threadId?: string; cols: number; rows: number } {
  if ("threadId" in target && typeof target.threadId === "string") return { threadId: target.threadId, ...size };
  if ("cwd" in target && typeof target.cwd === "string") return { cwd: target.cwd, ...size };
  return { ...size };
}

export function emptyTerminalsState(): TerminalsState {
  return { status: "idle", tabs: [], activeId: undefined };
}

/** The label of a tab: its custom name, or the folder name. */
export function tabTitle(tab: Pick<TerminalTab, "title" | "customTitle">): string {
  return tab.customTitle ?? tab.title;
}

function tabFrom(terminal: Terminal, customTitle: string | undefined): TerminalTab {
  return {
    id: terminal.id,
    title: terminal.title,
    ...(customTitle === undefined ? {} : { customTitle }),
    cwd: terminal.cwd,
    status: terminal.status,
    ...(terminal.exitCode === undefined ? {} : { exitCode: terminal.exitCode }),
  };
}

/** A terminal the user just created: a new tab at the end, made active. */
export function addTerminal(draft: TerminalsState, terminal: Terminal, customTitle?: string): void {
  const existing = draft.tabs.find((tab) => tab.id === terminal.id);
  if (existing === undefined) draft.tabs.push(tabFrom(terminal, customTitle));
  draft.activeId = terminal.id;
}

/** Reopen: the new terminal takes the tab of `oldId`, keeping its position and custom name. */
export function replaceTerminal(draft: TerminalsState, oldId: string, terminal: Terminal): void {
  const index = draft.tabs.findIndex((tab) => tab.id === oldId);
  if (index < 0) {
    addTerminal(draft, terminal);
    return;
  }
  const customTitle = draft.tabs[index]?.customTitle;
  draft.tabs.splice(index, 1, tabFrom(terminal, customTitle));
  if (draft.activeId === oldId || draft.activeId === undefined) draft.activeId = terminal.id;
}

/** Removes a tab. When it was the active one, its right neighbor (or the left one) takes over. */
export function removeTerminal(draft: TerminalsState, id: string): void {
  const index = draft.tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return;
  draft.tabs.splice(index, 1);
  if (draft.activeId === id) {
    draft.activeId = (draft.tabs[index] ?? draft.tabs[index - 1])?.id;
  }
}

/** `terminal.exited`: the tab stays, showing the exit code and "Reabrir". */
export function markExited(draft: TerminalsState, id: string, exitCode: number): void {
  const tab = draft.tabs.find((candidate) => candidate.id === id);
  if (tab === undefined) return;
  tab.status = "exited";
  tab.exitCode = exitCode;
}

export function selectTerminal(draft: TerminalsState, id: string): void {
  if (draft.tabs.some((tab) => tab.id === id)) draft.activeId = id;
}

/** Renames a tab. An empty name (or the folder name) goes back to the folder name. */
export function renameTerminal(draft: TerminalsState, id: string, title: string): void {
  const tab = draft.tabs.find((candidate) => candidate.id === id);
  if (tab === undefined) return;
  const trimmed = title.trim();
  if (trimmed.length === 0 || trimmed === tab.title) delete tab.customTitle;
  else tab.customTitle = trimmed;
}

/**
 * `terminal.list` after a (re)connection or a reload: the server is the truth. Tabs it no longer
 * has go away, tabs already shown keep their place, new ones go at the end in the server's order,
 * and status and exit code come from the server. `customTitles` brings back renamed tabs.
 */
export function applyTerminalList(
  draft: TerminalsState,
  terminals: ReadonlyArray<Terminal>,
  customTitles: Readonly<Record<string, string>> = {},
): void {
  const byId = new Map(terminals.map((terminal) => [terminal.id, terminal]));
  const kept = draft.tabs.filter((tab) => byId.has(tab.id));
  for (const tab of kept) {
    const terminal = byId.get(tab.id);
    if (terminal === undefined) continue;
    tab.title = terminal.title;
    tab.cwd = terminal.cwd;
    tab.status = terminal.status;
    if (terminal.exitCode === undefined) delete tab.exitCode;
    else tab.exitCode = terminal.exitCode;
  }
  const known = new Set(kept.map((tab) => tab.id));
  const added = terminals
    .filter((terminal) => !known.has(terminal.id))
    .map((terminal) => tabFrom(terminal, customTitles[terminal.id]));
  draft.tabs.splice(0, draft.tabs.length, ...kept, ...added);
  if (draft.activeId === undefined || !draft.tabs.some((tab) => tab.id === draft.activeId)) {
    draft.activeId = draft.tabs[0]?.id;
  }
  draft.status = "ready";
}

/** Where the custom tab names live, so a reload finds them again (the server does not keep them). */
export const TERMINAL_TITLES_KEY = `${STORAGE_PREFIX}terminal.titles`;

export function loadCustomTitles(store: KeyValueStore | undefined): Record<string, string> {
  const raw = readString(store, TERMINAL_TITLES_KEY);
  if (raw === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
  } catch {
    return {};
  }
}

/** Saves the custom names of the open tabs (closed tabs drop out). */
export function saveCustomTitles(store: KeyValueStore | undefined, tabs: ReadonlyArray<TerminalTab>): void {
  const titles: Record<string, string> = {};
  for (const tab of tabs) if (tab.customTitle !== undefined) titles[tab.id] = tab.customTitle;
  writeString(store, TERMINAL_TITLES_KEY, JSON.stringify(titles));
}
