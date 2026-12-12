import { describe, expect, test } from "bun:test";

import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { mountMarkdown } = await import("./fixtures/markdown.tsx");

describe("Markdown while streaming", () => {
  test("a paragraph that grows is re-rendered, and the caret goes away at the end", () => {
    const { root, set, unmount } = mountMarkdown("Oi! 👋 \n\nT");
    expect(root.querySelectorAll("p")).toHaveLength(2);
    set("Oi! 👋 \n\nTudo bem? Estou **aqui**.");
    set("Oi! 👋 \n\nTudo bem? Estou **aqui**. O que você quer fazer?", false);
    const paragraphs = Array.from(root.querySelectorAll("p"), (p) => p.textContent?.trim());
    expect(paragraphs).toEqual(["Oi! 👋", "Tudo bem? Estou aqui. O que você quer fazer?"]);
    expect(root.querySelector("strong")?.textContent).toBe("aqui");
    expect(root.querySelector(".caret")).toBeNull();
    unmount();
  });
});
