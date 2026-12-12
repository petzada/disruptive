import { describe, expect, test } from "bun:test";
import { setupDom } from "./setup.ts";

setupDom();
const { mountDialog } = await import("./fixtures/dialog.tsx");
const { flush, settle, waitFor } = await import("./fixtures/mount.tsx");

const opener = (root: HTMLElement): HTMLButtonElement => {
  const el = root.querySelector<HTMLButtonElement>(".opener");
  if (el === null) throw new Error("missing opener");
  return el;
};

const dialog = (): HTMLElement | null => document.querySelector<HTMLElement>('[role="alertdialog"]');
const focusInside = (): boolean => dialog()?.contains(document.activeElement) === true;

const pressEscape = (): void => {
  const target = document.activeElement ?? document.body;
  target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  flush();
};

/** Opens like a user would: focus the trigger, activate it, wait for focus to move in. */
async function openDialog(root: HTMLElement): Promise<void> {
  opener(root).focus();
  opener(root).click();
  flush();
  await waitFor(focusInside);
}

describe("Dialog", () => {
  test("opens as a labelled alertdialog and focuses the secondary button first", async () => {
    const { root, unmount } = mountDialog();
    await openDialog(root);
    const el = dialog();
    const titleId = el?.getAttribute("aria-labelledby") ?? "";
    expect(document.getElementById(titleId)?.textContent).toBe("Descartar a Tess · QA?");
    const descriptionId = el?.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(descriptionId)?.textContent).toBe("O bot ainda não foi criado.");
    expect(document.activeElement?.classList.contains("cancel")).toBe(true);
    unmount();
    await settle();
  });

  test("Esc closes it and focus goes back to the trigger", async () => {
    const { root, unmount, open } = mountDialog();
    await openDialog(root);
    pressEscape();
    await waitFor(() => dialog() === null);
    expect(open()).toBe(false);
    await waitFor(() => document.activeElement === opener(root));
    unmount();
  });

  test("Tab from the last button wraps to the first (focus stays inside)", async () => {
    const { root, unmount } = mountDialog();
    await openDialog(root);
    const confirm = dialog()?.querySelector<HTMLButtonElement>(".confirm");
    confirm?.focus();
    confirm?.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    flush();
    expect(document.activeElement?.classList.contains("cancel")).toBe(true);
    const cancel = dialog()?.querySelector<HTMLButtonElement>(".cancel");
    cancel?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }),
    );
    flush();
    expect(document.activeElement?.classList.contains("confirm")).toBe(true);
    unmount();
    await settle();
  });

  test("while busy, Esc doesn't close", async () => {
    const { root, unmount, open, setBusy } = mountDialog();
    await openDialog(root);
    setBusy(true);
    flush();
    pressEscape();
    await settle(20);
    expect(open()).toBe(true);
    expect(dialog()).not.toBeNull();
    setBusy(false);
    flush();
    pressEscape();
    await waitFor(() => dialog() === null);
    expect(open()).toBe(false);
    unmount();
  });
});
