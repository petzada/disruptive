import { describe, expect, test } from "bun:test";

import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { mountTree } = await import("./fixtures/project-tree.tsx");
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");

const row = (root: HTMLElement, id: string): HTMLElement => {
  const el = root.querySelector<HTMLElement>(`[data-row-id="${id}"]`);
  if (el === null) throw new Error(`missing row ${id}`);
  return el;
};

const focusedRow = (): string | undefined =>
  document.activeElement instanceof HTMLElement ? document.activeElement.dataset.rowId : undefined;

const press = async (key: string, init: KeyboardEventInit = {}) => {
  const target = document.activeElement ?? document.body;
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  flush();
  await settle();
};

const visibleRows = (root: HTMLElement) =>
  Array.from(root.querySelectorAll<HTMLElement>('[role="treeitem"]'), (el) => el.dataset.rowId);

describe("ProjectTree", () => {
  test("is an ARIA tree with one tab stop; rows show state, PR, running count and the no-git note", async () => {
    const { root, unmount } = mountTree();
    const tree = root.querySelector('[role="tree"]');
    expect(tree?.getAttribute("aria-labelledby")).toBe("title");
    expect(visibleRows(root)).toEqual(["p:loja", "t:1", "t:2", "m:loja", "p:docs"]);
    expect(root.querySelectorAll('[tabindex="0"]').length).toBe(1);
    expect(row(root, "p:loja").getAttribute("aria-expanded")).toBe("true");
    expect(row(root, "p:docs").getAttribute("aria-expanded")).toBe("false");
    expect(row(root, "t:1").querySelector(".pip.busy")?.getAttribute("aria-label")).toBe("sidebar.status.running");
    expect(row(root, "t:2").querySelector(".pip.warn")).not.toBeNull();
    expect(row(root, "t:2").querySelector(".tree-pr")?.textContent).toBe("#42");
    expect(row(root, "p:loja").querySelector(".tree-running")?.textContent).toContain("1");
    expect(row(root, "m:loja").textContent).toContain('sidebar.showMore {"count":3}');
    const noteId = row(root, "p:docs").getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(noteId)?.textContent).toBe("sidebar.noGit");
    unmount();
  });

  test("arrows move the focus (roving tabindex); Enter opens a thread", async () => {
    const { root, unmount, calls } = mountTree();
    row(root, "p:loja").focus();
    await press("ArrowDown");
    expect(focusedRow()).toBe("t:1");
    expect(row(root, "t:1").getAttribute("tabindex")).toBe("0");
    expect(row(root, "p:loja").getAttribute("tabindex")).toBe("-1");
    await press("ArrowDown");
    await press("Enter");
    expect(calls).toContainEqual(["openThread", "2"]);
    await press("End");
    expect(focusedRow()).toBe("p:docs");
    await press("Home");
    expect(focusedRow()).toBe("p:loja");
    unmount();
  });

  test("right expands a collapsed project and enters it; left goes back up and collapses", async () => {
    const { root, unmount, calls } = mountTree();
    row(root, "p:docs").focus();
    await press("ArrowRight");
    expect(calls).toContainEqual(["setCollapsed", "docs", false]);
    await waitFor(() => root.querySelector('[data-row-id="t:d1"]') !== null);
    await press("ArrowRight");
    expect(focusedRow()).toBe("t:d1");
    await press("ArrowLeft");
    expect(focusedRow()).toBe("p:docs");
    await press("ArrowLeft");
    expect(calls).toContainEqual(["setCollapsed", "docs", true]);
    unmount();
  });

  test("Enter on 'ver mais' shows all the threads", async () => {
    const { root, unmount, calls } = mountTree();
    row(root, "m:loja").focus();
    await press("Enter");
    expect(calls).toContainEqual(["setShowAll", "loja", true]);
    await waitFor(() => visibleRows(root).includes("t:5"));
    expect(row(root, "m:loja").textContent).toContain("sidebar.showLess");
    unmount();
  });

  test("F2 renames in place: Enter saves, Esc cancels", async () => {
    const { root, unmount, calls } = mountTree();
    row(root, "p:loja").focus();
    await press("F2");
    await waitFor(() => document.activeElement?.classList.contains("tree-rename") === true);
    const input = document.activeElement as HTMLInputElement;
    expect(input.getAttribute("aria-label")).toBe("sidebar.renameProject");
    input.value = "Loja nova";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    flush();
    await settle();
    expect(calls).toContainEqual(["renameProject", "loja", "Loja nova"]);
    await waitFor(() => focusedRow() === "p:loja");

    row(root, "t:1").focus();
    await press("F2");
    await waitFor(() => document.activeElement?.classList.contains("tree-rename") === true);
    const threadInput = document.activeElement as HTMLInputElement;
    threadInput.value = "Outro título";
    threadInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    flush();
    await settle();
    expect(calls.some((call) => call[0] === "renameThread")).toBe(false);
    await waitFor(() => focusedRow() === "t:1");
    unmount();
  });
});
