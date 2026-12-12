import { describe, expect, test } from "bun:test";
import type { Terminal } from "@disruptive/contracts";

import { memoryStore } from "../src/lib/prefs/storage.ts";
import {
  addTerminal,
  applyTerminalList,
  emptyTerminalsState,
  loadCustomTitles,
  markExited,
  removeTerminal,
  renameTerminal,
  replaceTerminal,
  saveCustomTitles,
  selectTerminal,
  TERMINAL_TITLES_KEY,
  type TerminalsState,
  tabTitle,
  terminalCreatePayload,
  terminalTargetFor,
} from "../src/lib/terminal/state.ts";

const terminal = (id: string, extra: Partial<Terminal> = {}): Terminal => ({
  id,
  title: `pasta-${id}`,
  cwd: `C:\\code\\pasta-${id}`,
  cols: 120,
  rows: 30,
  status: "running",
  ...extra,
});

const ids = (state: TerminalsState) => state.tabs.map((tab) => tab.id);

describe("terminal tabs", () => {
  test("creating adds a tab at the end and makes it active", () => {
    const state = emptyTerminalsState();
    addTerminal(state, terminal("a"));
    addTerminal(state, terminal("b"));
    expect(ids(state)).toEqual(["a", "b"]);
    expect(state.activeId).toBe("b");
    expect(tabTitle(state.tabs[0] ?? { title: "" })).toBe("pasta-a");
  });

  test("closing the active tab activates its right neighbor, or the left one at the end", () => {
    const state = emptyTerminalsState();
    for (const id of ["a", "b", "c"]) addTerminal(state, terminal(id));
    selectTerminal(state, "b");
    removeTerminal(state, "b");
    expect(ids(state)).toEqual(["a", "c"]);
    expect(state.activeId).toBe("c");
    removeTerminal(state, "c");
    expect(state.activeId).toBe("a");
    removeTerminal(state, "a");
    expect(state.activeId).toBeUndefined();
    expect(state.tabs).toEqual([]);
  });

  test("closing another tab keeps the active one", () => {
    const state = emptyTerminalsState();
    for (const id of ["a", "b"]) addTerminal(state, terminal(id));
    removeTerminal(state, "a");
    expect(state.activeId).toBe("b");
  });

  test("terminal.exited keeps the tab and records the code", () => {
    const state = emptyTerminalsState();
    addTerminal(state, terminal("a"));
    markExited(state, "a", 1);
    expect(state.tabs[0]).toMatchObject({ id: "a", status: "exited", exitCode: 1 });
    markExited(state, "missing", 0);
    expect(state.tabs).toHaveLength(1);
  });

  test("reopening puts the new terminal in the same place, with the custom name", () => {
    const state = emptyTerminalsState();
    for (const id of ["a", "b", "c"]) addTerminal(state, terminal(id));
    renameTerminal(state, "b", "dev");
    selectTerminal(state, "b");
    markExited(state, "b", 0);
    replaceTerminal(state, "b", terminal("b2", { title: "pasta-b" }));
    expect(ids(state)).toEqual(["a", "b2", "c"]);
    expect(state.activeId).toBe("b2");
    expect(state.tabs[1]).toMatchObject({ status: "running", customTitle: "dev" });
  });

  test("renaming: a name wins over the folder; empty or the folder name goes back", () => {
    const state = emptyTerminalsState();
    addTerminal(state, terminal("a"));
    const tab = () => state.tabs[0] ?? { title: "" };
    renameTerminal(state, "a", "  servidor  ");
    expect(tabTitle(tab())).toBe("servidor");
    renameTerminal(state, "a", "");
    expect(tabTitle(tab())).toBe("pasta-a");
    renameTerminal(state, "a", "pasta-a");
    expect("customTitle" in tab()).toBe(false);
  });
});

describe("reconnecting with terminal.list", () => {
  test("a reloaded page finds every open terminal, with names and exits", () => {
    const state = emptyTerminalsState();
    applyTerminalList(state, [terminal("a"), terminal("b", { status: "exited", exitCode: 2 })], { b: "testes" });
    expect(state.status).toBe("ready");
    expect(ids(state)).toEqual(["a", "b"]);
    expect(state.activeId).toBe("a");
    expect(state.tabs[1]).toMatchObject({ customTitle: "testes", status: "exited", exitCode: 2 });
  });

  test("the server is the truth: gone tabs leave, known tabs keep their order, new ones append", () => {
    const state = emptyTerminalsState();
    for (const id of ["a", "b", "c"]) addTerminal(state, terminal(id));
    renameTerminal(state, "c", "logs");
    selectTerminal(state, "b");
    applyTerminalList(state, [terminal("d"), terminal("c", { status: "exited", exitCode: 0 }), terminal("a")]);
    expect(ids(state)).toEqual(["a", "c", "d"]);
    expect(state.tabs[1]).toMatchObject({ customTitle: "logs", status: "exited", exitCode: 0 });
    // The active tab was closed on the server: the first one takes over.
    expect(state.activeId).toBe("a");
  });

  test("an exit seen live is cleared if the server says the terminal runs", () => {
    const state = emptyTerminalsState();
    addTerminal(state, terminal("a"));
    markExited(state, "a", 1);
    applyTerminalList(state, [terminal("a")]);
    expect(state.tabs[0]?.status).toBe("running");
    expect(state.tabs[0] !== undefined && "exitCode" in state.tabs[0]).toBe(false);
  });

  test("an empty list empties the panel", () => {
    const state = emptyTerminalsState();
    addTerminal(state, terminal("a"));
    applyTerminalList(state, []);
    expect(state.tabs).toEqual([]);
    expect(state.activeId).toBeUndefined();
  });
});

describe("custom names in storage", () => {
  test("saves only the renamed tabs and reads them back", () => {
    const store = memoryStore();
    const state = emptyTerminalsState();
    for (const id of ["a", "b"]) addTerminal(state, terminal(id));
    renameTerminal(state, "b", "dev");
    saveCustomTitles(store, state.tabs);
    expect(JSON.parse(store.data.get(TERMINAL_TITLES_KEY) ?? "")).toEqual({ b: "dev" });
    expect(loadCustomTitles(store)).toEqual({ b: "dev" });
  });

  test("bad storage reads as no names", () => {
    expect(loadCustomTitles(memoryStore({ [TERMINAL_TITLES_KEY]: "{oops" }))).toEqual({});
    expect(loadCustomTitles(memoryStore({ [TERMINAL_TITLES_KEY]: "[1]" }))).toEqual({});
    expect(loadCustomTitles(memoryStore({ [TERMINAL_TITLES_KEY]: '{"a":1,"b":"x"}' }))).toEqual({ b: "x" });
    expect(loadCustomTitles(undefined)).toEqual({});
  });
});

describe("where a new terminal opens", () => {
  const projects: Record<string, string> = { p1: "C:\\code\\loja", "p 2": "C:\\code\\outro" };
  const projectPath = (id: string) => projects[id];
  const size = { cols: 100, rows: 20 };

  test("in a thread, terminal.create gets only the threadId (the server resolves its folder)", () => {
    const target = terminalTargetFor("/thread/t1", "t1", projectPath);
    expect(target).toEqual({ threadId: "t1" });
    const payload = terminalCreatePayload(target, size);
    expect(payload).toEqual({ threadId: "t1", cols: 100, rows: 20 });
    expect("cwd" in payload).toBe(false);
  });

  test("without a thread: the project folder of the Nova thread as cwd, else nothing (home)", () => {
    expect(terminalCreatePayload(terminalTargetFor("/new/p1", undefined, projectPath), size)).toEqual({
      cwd: "C:\\code\\loja",
      cols: 100,
      rows: 20,
    });
    expect(terminalTargetFor(`/new/${encodeURIComponent("p 2")}`, undefined, projectPath)).toEqual({
      cwd: "C:\\code\\outro",
    });
    expect(terminalTargetFor("/new/unknown", undefined, projectPath)).toEqual({});
    expect(terminalCreatePayload(terminalTargetFor("/settings", undefined, projectPath), size)).toEqual(size);
  });
});
