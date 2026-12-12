import { describe, expect, test } from "bun:test";

import { type TreeRow, treeKeyAction } from "../src/shell/sidebar/treeNav.ts";

// loja (expanded, 2 threads + ver mais) · docs (collapsed)
const rows: TreeRow[] = [
  { id: "p:loja", kind: "project", projectId: "loja", expanded: true },
  { id: "t:1", kind: "thread", projectId: "loja" },
  { id: "t:2", kind: "thread", projectId: "loja" },
  { id: "m:loja", kind: "more", projectId: "loja" },
  { id: "p:docs", kind: "project", projectId: "docs", expanded: false },
];

const press = (current: string | undefined, key: string, extra: { shiftKey?: boolean; ctrlKey?: boolean } = {}) =>
  treeKeyAction(rows, current, { key, ...extra });

describe("tree keyboard", () => {
  test("arrows move through the visible rows; Home and End jump to the ends", () => {
    expect(press("p:loja", "ArrowDown")).toEqual({ type: "focus", id: "t:1" });
    expect(press("m:loja", "ArrowDown")).toEqual({ type: "focus", id: "p:docs" });
    expect(press("p:docs", "ArrowDown")).toBeUndefined();
    expect(press("t:1", "ArrowUp")).toEqual({ type: "focus", id: "p:loja" });
    expect(press("t:2", "Home")).toEqual({ type: "focus", id: "p:loja" });
    expect(press("t:2", "End")).toEqual({ type: "focus", id: "p:docs" });
    expect(press(undefined, "ArrowDown")).toEqual({ type: "focus", id: "p:loja" });
  });

  test("right expands a collapsed project, then goes into its first thread", () => {
    expect(press("p:docs", "ArrowRight")).toEqual({ type: "expand", projectId: "docs" });
    expect(press("p:loja", "ArrowRight")).toEqual({ type: "focus", id: "t:1" });
    expect(press("t:1", "ArrowRight")).toBeUndefined();
  });

  test("left collapses an expanded project, or goes from a thread up to its project", () => {
    expect(press("p:loja", "ArrowLeft")).toEqual({ type: "collapse", projectId: "loja" });
    expect(press("p:docs", "ArrowLeft")).toBeUndefined();
    expect(press("t:2", "ArrowLeft")).toEqual({ type: "focus", id: "p:loja" });
    expect(press("m:loja", "ArrowLeft")).toEqual({ type: "focus", id: "p:loja" });
  });

  test("Enter opens, F2 renames, Shift+F10 and the menu key open the project menu", () => {
    expect(press("t:2", "Enter")).toEqual({ type: "activate", id: "t:2" });
    expect(press("m:loja", "Enter")).toEqual({ type: "activate", id: "m:loja" });
    expect(press("p:docs", "Enter")).toEqual({ type: "activate", id: "p:docs" });
    expect(press("p:loja", "F2")).toEqual({ type: "rename", id: "p:loja" });
    expect(press("t:1", "F2")).toEqual({ type: "rename", id: "t:1" });
    expect(press("m:loja", "F2")).toBeUndefined();
    expect(press("p:loja", "F10", { shiftKey: true })).toEqual({ type: "menu", projectId: "loja" });
    expect(press("p:loja", "F10")).toBeUndefined();
    expect(press("p:docs", "ContextMenu")).toEqual({ type: "menu", projectId: "docs" });
  });

  test("keys with Ctrl are left to the app's shortcuts", () => {
    expect(press("p:loja", "ArrowDown", { ctrlKey: true })).toBeUndefined();
  });
});
