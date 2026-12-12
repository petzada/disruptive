import { describe, expect, test } from "bun:test";
import { setupDom } from "./setup.ts";

setupDom();
const { mountSwitch } = await import("./fixtures/switch.tsx");
const { flush } = await import("./fixtures/mount.tsx");

const input = (root: HTMLElement): HTMLInputElement => {
  const el = root.querySelector<HTMLInputElement>("input");
  if (el === null) throw new Error("missing input");
  return el;
};

describe("Switch", () => {
  test("is a labelled switch for assistive tech", () => {
    const { root, unmount } = mountSwitch();
    const el = input(root);
    expect(el.getAttribute("role")).toBe("switch");
    expect(el.type).toBe("checkbox");
    const labelledBy = el.getAttribute("aria-labelledby") ?? "";
    const label = labelledBy
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
    expect(label).toContain("Rodar testes antes do commit");
    unmount();
  });

  test("toggles from the focusable input (what Space does) and reports the state", () => {
    const { root, unmount, checked, changes } = mountSwitch();
    const el = input(root);
    el.focus();
    expect(document.activeElement).toBe(el);
    el.click();
    flush();
    expect(changes).toEqual([true]);
    expect(checked()).toBe(true);
    expect(el.checked).toBe(true);
    expect(root.querySelector(".switch-control")?.hasAttribute("data-checked")).toBe(true);
    el.click();
    flush();
    expect(changes).toEqual([true, false]);
    expect(root.querySelector(".switch-control")?.hasAttribute("data-checked")).toBe(false);
    unmount();
  });

  test("clicking the label toggles too", () => {
    const { root, unmount, changes } = mountSwitch();
    root.querySelector<HTMLElement>(".choice-label")?.click();
    flush();
    expect(changes).toEqual([true]);
    unmount();
  });

  test("disabled doesn't toggle", () => {
    const { root, unmount, changes } = mountSwitch({ disabled: true });
    const el = input(root);
    expect(el.disabled).toBe(true);
    el.click();
    flush();
    expect(changes).toEqual([]);
    unmount();
  });
});
