import { describe, expect, test } from "bun:test";
import { setupDom } from "./setup.ts";

setupDom();
const { mountButtons } = await import("./fixtures/button.tsx");
const { flush, settle } = await import("./fixtures/mount.tsx");

const query = (root: HTMLElement, selector: string): HTMLButtonElement => {
  const el = root.querySelector<HTMLButtonElement>(selector);
  if (el === null) throw new Error(`missing ${selector}`);
  return el;
};

describe("Button", () => {
  test("renders the variant, size and type of the design", () => {
    const { root, unmount } = mountButtons(() => {});
    const primary = query(root, ".b-pri");
    expect(primary.className).toContain("btn btn-pri");
    expect(primary.type).toBe("button");
    expect(primary.querySelector("kbd")?.textContent).toBe("Ctrl ↵");
    const secondary = query(root, ".b-sec");
    expect(secondary.className).toContain("btn-sec");
    expect(secondary.className).toContain("btn-sm");
    unmount();
  });

  test("loading keeps the label, sets aria-busy and ignores clicks", () => {
    let clicks = 0;
    const { root, unmount, setLoading } = mountButtons(() => clicks++);
    const primary = query(root, ".b-pri");
    primary.click();
    expect(clicks).toBe(1);
    setLoading(true);
    flush();
    expect(primary.getAttribute("aria-busy")).toBe("true");
    expect(primary.className).toContain("is-loading");
    expect(primary.textContent).toContain("Aprovar");
    primary.click();
    expect(clicks).toBe(1);
    unmount();
  });

  test("a toggle button reports aria-pressed", () => {
    const { root, unmount } = mountButtons(() => {});
    const toggle = query(root, ".b-sec");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    toggle.click();
    flush();
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    unmount();
  });

  test("disabled doesn't react", () => {
    let clicks = 0;
    const { root, unmount } = mountButtons(() => clicks++);
    const off = query(root, ".b-off");
    expect(off.disabled).toBe(true);
    off.click();
    expect(clicks).toBe(0);
    unmount();
  });

  test("an icon button is named by its label and still clicks with the tooltip", async () => {
    let clicks = 0;
    const { root, unmount } = mountButtons(() => clicks++);
    await settle();
    const icon = query(root, ".b-icon");
    expect(icon.getAttribute("aria-label")).toBe("Anexar");
    expect(icon.className).toContain("btn-icon");
    expect(icon.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    icon.click();
    expect(clicks).toBe(1);
    unmount();
  });
});
