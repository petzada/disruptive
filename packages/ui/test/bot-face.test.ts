import { describe, expect, test } from "bun:test";
import { setupDom } from "./setup.ts";

setupDom();
const { mountBotFace } = await import("./fixtures/bot-face.tsx");
const { flush } = await import("./fixtures/mount.tsx");

describe("BotFace", () => {
  test("renders small bot with presence dot and large bot without dot", () => {
    const mounted = mountBotFace({
      color: "teal",
      accessory: "dish",
      state: "free",
      size: "md",
      label: "Tess · QA, livre",
    });
    const el = mounted.root.querySelector(".bot");
    expect(el?.className).toContain("c-teal");
    expect(el?.getAttribute("data-kind")).toBe("dish");
    expect(el?.getAttribute("data-state")).toBe("free");
    expect(el?.getAttribute("role")).toBe("img");
    expect(el?.getAttribute("aria-label")).toBe("Tess · QA, livre");
    expect(el?.querySelector(".presence.free")).not.toBeNull();

    mounted.setSize("xl");
    mounted.setState("wait");
    mounted.setColor("coral");
    mounted.setAccessory("antenna");
    flush();

    expect(el?.className).toContain("xl");
    expect(el?.className).toContain("c-coral");
    expect(el?.getAttribute("data-kind")).toBe("antenna");
    expect(el?.getAttribute("data-state")).toBe("wait");
    expect(el?.querySelector(".presence")).toBeNull();
    mounted.unmount();
  });

  test("decorative mode hides the face from assistive technology", () => {
    const mounted = mountBotFace({
      color: "violet",
      accessory: "twin",
      decorative: true,
    });
    const el = mounted.root.querySelector(".bot");
    expect(el?.getAttribute("aria-hidden")).toBe("true");
    expect(el?.getAttribute("aria-label")).toBeNull();
    mounted.unmount();
  });
});
