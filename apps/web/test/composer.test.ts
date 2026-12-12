import { describe, expect, test } from "bun:test";

import type { Part, QueuedMessage } from "@disruptive/contracts";

import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const draftLib = await import("../src/lib/composer/draft.ts");
const { loadDraft, saveDraft, draftKey } = await import("../src/lib/composer/drafts.ts");
const { memoryStore } = await import("../src/lib/prefs/storage.ts");
const { mountComposer, mountQueue } = await import("./fixtures/composer.tsx");
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const { SEARCH_DEBOUNCE_MS } = await import("../src/thread/Composer.tsx");

const {
  addMention,
  composerKey,
  draftToParts,
  editedParts,
  findTrigger,
  moveActive,
  partsPreview,
  partsToDraft,
  removeTrigger,
} = draftLib;

const key = (k: string, mods: Partial<{ shift: boolean; ctrl: boolean; meta: boolean }> = {}) => ({
  key: k,
  shiftKey: mods.shift ?? false,
  ctrlKey: mods.ctrl ?? false,
  metaKey: mods.meta ?? false,
});

describe("mentions: trigger, parts and back", () => {
  test("@ opens at the start or after a space, with the query up to the caret", () => {
    expect(findTrigger("olha @src/ta", 12)).toEqual({ char: "@", query: "src/ta", start: 5, end: 12 });
    expect(findTrigger("@", 1)).toEqual({ char: "@", query: "", start: 0, end: 1 });
    expect(findTrigger("linha\n@x", 8)?.query).toBe("x");
    // An e-mail is not a mention; a finished word (space after) neither.
    expect(findTrigger("eu@site.com", 11)).toBeUndefined();
    expect(findTrigger("@tax ", 5)).toBeUndefined();
    // `/` only when asked for, and only at the start (commands are the 1.4.3).
    expect(findTrigger("/comp", 5)).toBeUndefined();
    expect(findTrigger("/comp", 5, ["@", "/"])?.char).toBe("/");
    expect(findTrigger("a /comp", 7, ["@", "/"])).toBeUndefined();
  });

  test("picking removes the @query (and the rest of the word) without leaving a double space", () => {
    const text = "corrige @ta no checkout";
    const trigger = findTrigger(text, 11);
    if (trigger === undefined) throw new Error("no trigger");
    expect(removeTrigger(text, trigger)).toEqual({ text: "corrige no checkout", caret: 8 });
  });

  test("a draft becomes text + fileRef parts (folders end in /) and comes back the same", () => {
    let draft = { text: "  corrige o imposto  ", mentions: [] as const };
    let withMentions = addMention(draft, { path: "src/checkout/tax.ts", kind: "file" });
    withMentions = addMention(withMentions, { path: "src/checkout", kind: "dir" });
    withMentions = addMention(withMentions, { path: "src/checkout/tax.ts", kind: "file" });
    const parts = draftToParts(withMentions);
    expect(parts).toEqual([
      { type: "text", text: "corrige o imposto" },
      { type: "fileRef", path: "src/checkout/tax.ts" },
      { type: "fileRef", path: "src/checkout/" },
    ]);
    expect(partsToDraft(parts)).toEqual({
      text: "corrige o imposto",
      mentions: [
        { path: "src/checkout/tax.ts", kind: "file" },
        { path: "src/checkout", kind: "dir" },
      ],
    });
    draft = { text: "   ", mentions: [] };
    expect(draftToParts(draft)).toEqual([]);
    expect(draftToParts({ text: "", mentions: [{ path: "a.ts", kind: "file" }] })).toEqual([
      { type: "fileRef", path: "a.ts" },
    ]);
  });

  test("editing a queued item keeps its images; the preview falls back to the chips", () => {
    const original: Part[] = [
      { type: "text", text: "velho" },
      { type: "image", attachmentId: "a1", mime: "image/png" },
      { type: "fileRef", path: "x.ts" },
    ];
    expect(editedParts(original, { ...partsToDraft(original), text: "novo" })).toEqual([
      { type: "text", text: "novo" },
      { type: "fileRef", path: "x.ts" },
      { type: "image", attachmentId: "a1", mime: "image/png" },
    ]);
    expect(partsPreview([{ type: "fileRef", path: "docs/" }])).toBe("@docs/");
    expect(partsPreview([{ type: "text", text: "uma\n\nduas" }])).toBe("uma duas");
  });

  test("keys: Enter sends, Shift+Enter breaks the line, Ctrl+Enter sends now while the agent works", () => {
    expect(composerKey(key("Enter"), false)).toBe("send");
    expect(composerKey(key("Enter"), true)).toBe("send");
    expect(composerKey(key("Enter", { shift: true }), false)).toBeUndefined();
    expect(composerKey(key("Enter", { ctrl: true }), true)).toBe("sendNow");
    expect(composerKey(key("Enter", { meta: true }), true)).toBe("sendNow");
    expect(composerKey(key("Enter", { ctrl: true }), false)).toBe("send");
    expect(composerKey({ ...key("Enter"), isComposing: true }, false)).toBeUndefined();
    expect(composerKey(key("a"), false)).toBeUndefined();
  });

  test("the active option wraps around", () => {
    expect(moveActive(-1, 3, 1)).toBe(0);
    expect(moveActive(-1, 3, -1)).toBe(2);
    expect(moveActive(2, 3, 1)).toBe(0);
    expect(moveActive(0, 3, -1)).toBe(2);
    expect(moveActive(0, 0, 1)).toBe(-1);
  });
});

describe("drafts per thread", () => {
  test("saved and loaded per thread and per new-thread project; empty or broken reads as empty", () => {
    const store = memoryStore();
    saveDraft(store, { threadId: "a" }, { text: "rascunho A", mentions: [{ path: "x.ts", kind: "file" }] });
    saveDraft(store, { newInProject: "p1" }, { text: "primeira", mentions: [] });
    expect(loadDraft(store, { threadId: "a" })).toEqual({
      text: "rascunho A",
      mentions: [{ path: "x.ts", kind: "file" }],
    });
    expect(loadDraft(store, { threadId: "b" }).text).toBe("");
    expect(loadDraft(store, { newInProject: "p1" }).text).toBe("primeira");
    saveDraft(store, { threadId: "a" }, { text: "", mentions: [] });
    expect(store.data.get(draftKey({ threadId: "a" }))).toBe("");
    store.setItem(draftKey({ threadId: "c" }), "{quebrado");
    expect(loadDraft(store, { threadId: "c" })).toEqual({ text: "", mentions: [] });
  });
});

const FILES = [
  { path: "src/checkout/tax.ts", kind: "file" as const },
  { path: "src/checkout", kind: "dir" as const },
  { path: "README.md", kind: "file" as const },
];

const type = (input: HTMLTextAreaElement, text: string) => {
  input.focus();
  input.value = text;
  input.setSelectionRange(text.length, text.length);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
};

const press = (input: HTMLTextAreaElement, k: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
  input.dispatchEvent(event);
  flush();
  return event;
};

const options = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLElement>("[role=option]"));

describe("Composer", () => {
  test("@ lists the files (debounced), ↑↓ move, Enter makes a chip, and the send carries a fileRef", async () => {
    const store = memoryStore();
    const c = mountComposer({ store, files: FILES });
    type(c.input, "corrige @che");
    expect(c.input.getAttribute("aria-expanded")).toBe("true");
    expect(c.searches).toEqual([]);
    await settle(SEARCH_DEBOUNCE_MS + 20);
    expect(c.searches).toEqual(["che"]);
    expect(options(c.root).map((option) => option.dataset.path)).toEqual(["src/checkout/tax.ts", "src/checkout"]);
    const listbox = c.root.querySelector("[role=listbox]");
    expect(c.input.getAttribute("aria-controls")).toBe(listbox?.id ?? "missing");
    expect(c.input.getAttribute("aria-activedescendant")).toBe(options(c.root)[0]?.id ?? "missing");

    press(c.input, "ArrowDown");
    expect(options(c.root)[1]?.getAttribute("aria-selected")).toBe("true");
    press(c.input, "ArrowDown");
    press(c.input, "ArrowUp");
    expect(c.input.getAttribute("aria-activedescendant")).toBe(options(c.root)[1]?.id ?? "missing");
    const enter = press(c.input, "Enter");
    expect(enter.defaultPrevented).toBe(true);
    // Picking does not send; the @query left the text and became a chip.
    expect(c.sent).toEqual([]);
    expect(c.input.value).toBe("corrige ");
    expect(c.input.getAttribute("aria-expanded")).toBe("false");
    expect(c.root.querySelector("[data-mention]")?.textContent).toContain("@src/checkout/");

    type(c.input, "corrige isso");
    press(c.input, "Enter");
    await settle();
    expect(c.sent).toEqual([
      {
        parts: [
          { type: "text", text: "corrige isso" },
          { type: "fileRef", path: "src/checkout/" },
        ],
        delivery: "auto",
        option: undefined,
      },
    ]);
    expect(c.input.value).toBe("");
    expect(c.root.querySelector("[data-mention]")).toBeNull();
    c.unmount();
  });

  test("Esc closes the list and it stays closed for that @; nothing found says so", async () => {
    const c = mountComposer({ store: memoryStore(), files: FILES });
    type(c.input, "@zzz");
    await settle(SEARCH_DEBOUNCE_MS + 20);
    expect(options(c.root)).toHaveLength(0);
    expect(c.root.querySelector(".mention-empty")?.textContent).toContain("zzz");
    press(c.input, "Escape");
    expect(c.input.getAttribute("aria-expanded")).toBe("false");
    type(c.input, "@zzzz");
    expect(c.input.getAttribute("aria-expanded")).toBe("false");
    type(c.input, "@zzzz @t");
    expect(c.input.getAttribute("aria-expanded")).toBe("true");
    c.unmount();
  });

  test("Shift+Enter does not send; an empty draft does not send", async () => {
    const c = mountComposer({ store: memoryStore() });
    type(c.input, "   ");
    press(c.input, "Enter");
    type(c.input, "linha 1");
    const shift = press(c.input, "Enter", { shiftKey: true });
    expect(shift.defaultPrevented).toBe(false);
    await settle();
    expect(c.sent).toEqual([]);
    c.unmount();
  });

  test("while the agent works: Enter queues (auto) and Ctrl+Enter sends now (steer)", async () => {
    const c = mountComposer({ store: memoryStore(), busy: true });
    type(c.input, "depois");
    press(c.input, "Enter");
    await settle();
    type(c.input, "agora");
    press(c.input, "Enter", { ctrlKey: true });
    await settle();
    expect(c.sent.map((item) => item.delivery)).toEqual(["auto", "now"]);
    c.setBusy(false);
    flush();
    type(c.input, "ocioso");
    press(c.input, "Enter", { ctrlKey: true });
    await settle();
    expect(c.sent.at(-1)?.delivery).toBe("auto");
    c.unmount();
  });

  test("the draft survives switching threads (remount) and is kept per thread", async () => {
    const store = memoryStore();
    const a = mountComposer({ store, scope: { threadId: "a" }, files: FILES });
    type(a.input, "meio escrito @REA");
    await settle(SEARCH_DEBOUNCE_MS + 20);
    press(a.input, "Enter");
    type(a.input, "meio escrito");
    a.unmount();

    const b = mountComposer({ store, scope: { threadId: "b" } });
    expect(b.input.value).toBe("");
    b.unmount();

    const again = mountComposer({ store, scope: { threadId: "a" } });
    expect(again.input.value).toBe("meio escrito");
    expect(again.root.querySelector("[data-mention]")?.getAttribute("data-mention")).toBe("README.md");
    again.unmount();
  });

  test("a refused send keeps the draft", async () => {
    const c = mountComposer({ store: memoryStore(), accept: false });
    type(c.input, "não foi");
    press(c.input, "Enter");
    await settle();
    expect(c.sent).toHaveLength(1);
    expect(c.input.value).toBe("não foi");
    c.unmount();
  });
});

const queued = (id: string, parts: Part[]): QueuedMessage => ({
  id,
  threadId: "t1",
  parts,
  createdAt: "2026-12-12T10:00:00.000Z",
});

describe("QueueList", () => {
  const QUEUE = [
    queued("q1", [{ type: "text", text: "abre o PR" }]),
    queued("q2", [
      { type: "text", text: "marca a Maria" },
      { type: "fileRef", path: "docs/" },
    ]),
  ];

  test("numbered items with Mandar agora, editar and remover; pausing", async () => {
    const q = mountQueue(QUEUE, undefined);
    const items = Array.from(q.root.querySelectorAll<HTMLElement>("[data-queued-id]"));
    expect(items.map((item) => item.querySelector(".n")?.textContent)).toEqual(["1", "2"]);
    expect(items[0]?.textContent).toContain("abre o PR");
    const button = (root: HTMLElement, label: string) => {
      const found = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
        (item) => item.getAttribute("aria-label") === label || item.textContent?.includes(label) === true,
      );
      if (found === undefined) throw new Error(`missing ${label}`);
      return found;
    };
    button(items[0] as HTMLElement, "Mandar agora").click();
    await settle();
    button(items[1] as HTMLElement, "Remover da fila").click();
    await settle();
    button(q.root, "Pausar a fila").click();
    await settle();
    expect(q.calls).toEqual([
      { action: "sendNow", queuedId: "q1" },
      { action: "remove", queuedId: "q2" },
      { action: "pause" },
    ]);

    button(items[1] as HTMLElement, "Editar").click();
    await settle();
    const field = q.root.querySelector<HTMLTextAreaElement>(".queue-edit-input");
    if (field === null) throw new Error("no editor");
    expect(field.value).toBe("marca a Maria");
    field.value = "marca o João";
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await waitFor(() => q.calls.length === 4);
    expect(q.calls[3]).toEqual({
      action: "edit",
      queuedId: "q2",
      parts: [
        { type: "text", text: "marca o João" },
        { type: "fileRef", path: "docs/" },
      ],
    });
    q.unmount();
  });

  test("a paused queue says why and offers Continuar", async () => {
    const q = mountQueue(QUEUE, "error");
    expect(q.root.querySelector(".queue-title")?.textContent).toBe("Fila pausada: o turno terminou com erro");
    const resume = Array.from(q.root.querySelectorAll("button")).find((item) => item.textContent === "Continuar");
    resume?.click();
    await settle();
    expect(q.calls).toEqual([{ action: "resume" }]);
    q.unmount();
  });
});
