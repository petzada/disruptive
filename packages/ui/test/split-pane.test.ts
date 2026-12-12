import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "./setup.ts";

setupDom();
const { mountSplit, mountControlledSplit } = await import("./fixtures/split-pane.tsx");
const { flush } = await import("./fixtures/mount.tsx");

const separator = (root: HTMLElement): HTMLElement => {
  const el = root.querySelector<HTMLElement>('[role="separator"]');
  if (el === null) throw new Error("missing separator");
  return el;
};

const press = (el: HTMLElement, key: string, init: KeyboardEventInit = {}): void => {
  el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  flush();
};

const pointer = (el: HTMLElement, type: string, clientX: number): void => {
  el.dispatchEvent(new PointerEvent(type, { clientX, clientY: 0, button: 0, pointerId: 1, bubbles: true }));
  flush();
};

const sizedWidth = (root: HTMLElement): string =>
  root.querySelector<HTMLElement>(".split-sized")?.style.getPropertyValue("flex-basis") ?? "";

afterEach(() => localStorage.clear());

describe("SplitPane", () => {
  test("is a focusable separator with its value and range", () => {
    const { root, unmount } = mountSplit();
    const handle = separator(root);
    expect(handle.tabIndex).toBe(0);
    expect(handle.getAttribute("aria-label")).toBe("Redimensionar painel");
    expect(handle.getAttribute("aria-orientation")).toBe("vertical");
    expect(handle.getAttribute("aria-valuenow")).toBe("300");
    expect(handle.getAttribute("aria-valuemin")).toBe("200");
    expect(handle.getAttribute("aria-valuemax")).toBe("500");
    expect(sizedWidth(root)).toBe("300px");
    unmount();
  });

  test("arrows resize by step, Shift by 4 steps, Home and End go to the limits", () => {
    const { root, unmount, ends } = mountSplit();
    const handle = separator(root);
    press(handle, "ArrowRight");
    expect(handle.getAttribute("aria-valuenow")).toBe("310");
    press(handle, "ArrowLeft", { shiftKey: true });
    expect(handle.getAttribute("aria-valuenow")).toBe("270");
    press(handle, "End");
    expect(handle.getAttribute("aria-valuenow")).toBe("500");
    press(handle, "ArrowRight");
    expect(handle.getAttribute("aria-valuenow")).toBe("500");
    press(handle, "Home");
    expect(handle.getAttribute("aria-valuenow")).toBe("200");
    expect(sizedWidth(root)).toBe("200px");
    expect(ends).toEqual([310, 270, 500, 500, 200]);
    unmount();
  });

  test("the end pane grows to the left; vertical uses up and down", () => {
    const end = mountSplit({ sized: "end" });
    const handle = separator(end.root);
    press(handle, "ArrowLeft");
    expect(handle.getAttribute("aria-valuenow")).toBe("310");
    end.unmount();

    const vertical = mountSplit({ orientation: "vertical" });
    const bar = separator(vertical.root);
    expect(bar.getAttribute("aria-orientation")).toBe("horizontal");
    press(bar, "ArrowDown");
    expect(bar.getAttribute("aria-valuenow")).toBe("310");
    press(bar, "ArrowRight");
    expect(bar.getAttribute("aria-valuenow")).toBe("310");
    vertical.unmount();
  });

  test("dragging with the mouse resizes and ends with one onResizeEnd", () => {
    const { root, unmount, ends } = mountSplit();
    const handle = separator(root);
    pointer(handle, "pointerdown", 100);
    pointer(handle, "pointermove", 140);
    expect(handle.getAttribute("aria-valuenow")).toBe("340");
    expect(root.querySelector(".split")?.classList.contains("is-dragging")).toBe(true);
    pointer(handle, "pointermove", 900);
    expect(handle.getAttribute("aria-valuenow")).toBe("500");
    pointer(handle, "pointerup", 120);
    expect(handle.getAttribute("aria-valuenow")).toBe("320");
    expect(ends).toEqual([320]);
    expect(root.querySelector(".split")?.classList.contains("is-dragging")).toBe(false);
    unmount();
  });

  test("with storageKey the size is saved and comes back on the next mount", () => {
    const first = mountSplit({ storageKey: "test:split" });
    press(separator(first.root), "ArrowRight");
    press(separator(first.root), "ArrowRight");
    expect(localStorage.getItem("test:split")).toBe("320");
    first.unmount();

    const second = mountSplit({ storageKey: "test:split" });
    expect(separator(second.root).getAttribute("aria-valuenow")).toBe("320");
    expect(sizedWidth(second.root)).toBe("320px");
    second.unmount();
  });

  test("a stored size out of range is clamped; garbage falls back to the default", () => {
    localStorage.setItem("test:big", "9000");
    const big = mountSplit({ storageKey: "test:big" });
    expect(separator(big.root).getAttribute("aria-valuenow")).toBe("500");
    big.unmount();

    localStorage.setItem("test:bad", "wide");
    const bad = mountSplit({ storageKey: "test:bad" });
    expect(separator(bad.root).getAttribute("aria-valuenow")).toBe("300");
    bad.unmount();
  });

  test("controlled: asks through onResize and follows the size prop", () => {
    const { root, unmount, asked, setSize } = mountControlledSplit();
    const handle = separator(root);
    press(handle, "ArrowRight");
    expect(asked).toEqual([310]);
    expect(handle.getAttribute("aria-valuenow")).toBe("300");
    setSize(310);
    flush();
    expect(handle.getAttribute("aria-valuenow")).toBe("310");
    unmount();
  });
});
