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
const attachmentsLib = await import("../src/lib/composer/attachments.ts");
const commandsLib = await import("../src/lib/composer/commands.ts");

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
    let draft = { text: "  corrige o imposto  ", mentions: [] as const, images: [] as const };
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
      images: [],
    });
    draft = { text: "   ", mentions: [], images: [] };
    expect(draftToParts(draft)).toEqual([]);
    expect(draftToParts({ text: "", mentions: [{ path: "a.ts", kind: "file" }], images: [] })).toEqual([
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
    const image = { attachmentId: `${"a".repeat(64)}.png`, mime: "image/png", name: "print.png" };
    saveDraft(
      store,
      { threadId: "a" },
      { text: "rascunho A", mentions: [{ path: "x.ts", kind: "file" }], images: [image] },
    );
    saveDraft(store, { newInProject: "p1" }, { text: "primeira", mentions: [], images: [] });
    expect(loadDraft(store, { threadId: "a" })).toEqual({
      text: "rascunho A",
      mentions: [{ path: "x.ts", kind: "file" }],
      images: [image],
    });
    // Only an image is not an empty draft.
    saveDraft(store, { threadId: "i" }, { text: "", mentions: [], images: [image] });
    expect(loadDraft(store, { threadId: "i" }).images).toEqual([image]);
    expect(loadDraft(store, { threadId: "b" }).text).toBe("");
    expect(loadDraft(store, { newInProject: "p1" }).text).toBe("primeira");
    saveDraft(store, { threadId: "a" }, { text: "", mentions: [], images: [] });
    expect(store.data.get(draftKey({ threadId: "a" }))).toBe("");
    store.setItem(draftKey({ threadId: "c" }), "{quebrado");
    expect(loadDraft(store, { threadId: "c" })).toEqual({ text: "", mentions: [], images: [] });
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

const IMG_ID = `${"b".repeat(64)}.png`;
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("attachments: what may go, and the parts", () => {
  const { planFiles, imageMimeOf, bytesToBase64, base64ToBytes } = attachmentsLib;
  const file = (name: string, type: string, size = 100) => ({ name, type, size });

  test("png/jpg/gif/webp up to 10 MB and 10 per message; other images refused; other files go as files", () => {
    expect(imageMimeOf(file("a.png", "image/png"))).toBe("image/png");
    expect(imageMimeOf(file("a.jpg", "image/jpg"))).toBe("image/jpeg");
    expect(imageMimeOf(file("a.WEBP", ""))).toBe("image/webp");
    expect(imageMimeOf(file("a.svg", "image/svg+xml"))).toBeUndefined();

    const plan = planFiles(
      [
        file("print.png", "image/png"),
        file("grande.png", "image/png", 10 * 1024 * 1024 + 1),
        file("logo.svg", "image/svg+xml"),
        file("dados.csv", "text/csv"),
        file("vazio.txt", "text/plain", 0),
      ],
      0,
    );
    expect(plan.accepted.map((item) => [item.file.name, item.kind])).toEqual([
      ["print.png", "image"],
      ["dados.csv", "file"],
    ]);
    expect(plan.rejected.map((item) => [item.file.name, item.reason])).toEqual([
      ["grande.png", "size"],
      ["logo.svg", "type"],
      ["vazio.txt", "type"],
    ]);

    // Nine already in the message: one more goes, the next is over the limit.
    const full = planFiles([file("a.png", "image/png"), file("b.gif", "image/gif"), file("c.txt", "text/plain")], 9);
    expect(full.accepted.map((item) => item.file.name)).toEqual(["a.png", "c.txt"]);
    expect(full.rejected).toEqual([{ file: file("b.gif", "image/gif"), reason: "count" }]);
  });

  test("base64 both ways", () => {
    const bytes = new Uint8Array(70_000).map((_, index) => index % 256);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
    expect(bytesToBase64(PNG_BYTES)).toBe(Buffer.from(PNG_BYTES).toString("base64"));
  });

  test("images become image parts after the text and chips, come back, and editing the queue keeps them once", () => {
    let draft = draftLib.addImage(draftLib.EMPTY_DRAFT, { attachmentId: IMG_ID, mime: "image/png", name: "p.png" });
    draft = draftLib.addImage(draft, { attachmentId: IMG_ID, mime: "image/png", name: "p.png" });
    expect(draftLib.isEmptyDraft(draft)).toBe(false);
    draft = addMention({ ...draft, text: "olha" }, { path: "a.ts", kind: "file" });
    const parts = draftToParts(draft);
    expect(parts).toEqual([
      { type: "text", text: "olha" },
      { type: "fileRef", path: "a.ts" },
      { type: "image", attachmentId: IMG_ID, mime: "image/png" },
    ]);
    expect(partsToDraft(parts).images).toEqual([{ attachmentId: IMG_ID, mime: "image/png", name: "" }]);
    expect(editedParts(parts, { ...partsToDraft(parts), text: "novo" })).toEqual([
      { type: "text", text: "novo" },
      { type: "fileRef", path: "a.ts" },
      { type: "image", attachmentId: IMG_ID, mime: "image/png" },
    ]);
    expect(draftLib.removeImage(draft, IMG_ID).images).toEqual([]);
    const onlyImages: Part[] = [{ type: "image", attachmentId: IMG_ID, mime: "image/png" }];
    expect(partsPreview(onlyImages, (count) => `${count} imagem`)).toBe("1 imagem");
    expect(partsPreview(onlyImages)).toBe("");
  });
});

/** A paste of files into the box (happy-dom has no ClipboardEvent with data). */
const paste = (input: HTMLTextAreaElement, files: File[]) => {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { files, types: ["Files"] } });
  input.dispatchEvent(event);
  flush();
  return event;
};

const drop = (target: Element, files: File[]) => {
  const transfer = { files, types: ["Files"], dropEffect: "none" };
  for (const type of ["dragenter", "drop"]) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: transfer });
    target.dispatchEvent(event);
    flush();
  }
};

describe("Composer: images and files", () => {
  if (typeof URL.createObjectURL !== "function") URL.createObjectURL = () => "blob:test";

  const fakeApi = (options: { fail?: boolean } = {}) => {
    const uploads: Array<{ mime: string; name: string; bytesBase64: string }> = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api = {
      uploads,
      release,
      gate,
      upload: async (input: { mime: string; bytesBase64: string; name: string }) => {
        uploads.push(input);
        await gate;
        if (options.fail === true) throw { _tag: "AttachmentRejected", reason: "type" };
        return input.mime.startsWith("image/")
          ? { attachmentId: IMG_ID, kind: "image" as const, mime: "image/png" }
          : { attachmentId: "h", kind: "file" as const, mime: input.mime, path: `C:\\dados\\${input.name}` };
      },
      load: async () => ({ mime: "image/png", bytesBase64: bytesToBase64Test(PNG_BYTES) }),
    };
    return api;
  };
  const bytesToBase64Test = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

  test("Ctrl+V of an image uploads it, shows a removable thumbnail, and the send carries an image part", async () => {
    const api = fakeApi();
    const c = mountComposer({ store: memoryStore(), attachments: api });
    const event = paste(c.input, [new File([PNG_BYTES], "print.png", { type: "image/png" })]);
    expect(event.defaultPrevented).toBe(true);
    await settle();
    expect(api.uploads).toEqual([{ mime: "image/png", name: "print.png", bytesBase64: bytesToBase64Test(PNG_BYTES) }]);
    // While it goes up: a chip "enviando", and Enviar waits.
    expect(c.root.querySelector(".chip.att.up")?.textContent).toContain("print.png");
    const sendButton = () => c.root.querySelector<HTMLButtonElement>(".bar .btn-pri");
    expect(sendButton()?.disabled).toBe(true);
    api.release();
    await settle();
    const chip = c.root.querySelector(`[data-attachment="${IMG_ID}"]`);
    expect(chip?.querySelector("img")?.getAttribute("alt")).toBe("print.png");
    expect(c.root.querySelector(".chip.att.up")).toBeNull();

    type(c.input, "o que tem aqui?");
    press(c.input, "Enter");
    await settle();
    expect(c.sent[0]?.parts).toEqual([
      { type: "text", text: "o que tem aqui?" },
      { type: "image", attachmentId: IMG_ID, mime: "image/png" },
    ]);
    expect(c.root.querySelector(`[data-attachment="${IMG_ID}"]`)).toBeNull();
    c.unmount();
  });

  test("an image can be removed with its X (keyboard reachable), and the draft keeps images between mounts", async () => {
    const api = fakeApi();
    api.release();
    const store = memoryStore();
    const c = mountComposer({ store, attachments: api });
    paste(c.input, [new File([PNG_BYTES], "print.png", { type: "image/png" })]);
    await settle();
    c.unmount();
    const again = mountComposer({ store, attachments: api });
    await settle();
    const remove = again.root.querySelector<HTMLButtonElement>(`[data-attachment="${IMG_ID}"] button.x`);
    expect(remove?.getAttribute("aria-label")).toBe("Remover print.png");
    remove?.click();
    flush();
    expect(again.root.querySelector(`[data-attachment="${IMG_ID}"]`)).toBeNull();
    again.unmount();
  });

  test("dropping files: a refused type is said, another file becomes a chip with its copied path", async () => {
    const api = fakeApi();
    api.release();
    const c = mountComposer({ store: memoryStore(), attachments: api });
    const box = c.root.querySelector(".composer") as HTMLElement;
    drop(box, [
      new File(["<svg/>"], "logo.svg", { type: "image/svg+xml" }),
      new File(["a,b"], "dados.csv", { type: "text/csv" }),
    ]);
    await settle();
    expect(c.root.querySelector(".att-notice")?.textContent).toContain("logo.svg");
    expect(api.uploads.map((upload) => upload.name)).toEqual(["dados.csv"]);
    expect(c.root.querySelector("[data-mention]")?.getAttribute("data-mention")).toBe("C:\\dados\\dados.csv");
    expect(box.classList.contains("drop")).toBe(false);
    c.unmount();
  });

  test("a refused upload stays as a failed chip, removable, and does not block sending", async () => {
    const api = fakeApi({ fail: true });
    api.release();
    const c = mountComposer({ store: memoryStore(), attachments: api });
    paste(c.input, [new File([PNG_BYTES], "print.png", { type: "image/png" })]);
    await settle();
    expect(c.root.querySelector(".chip.att.err")?.textContent).toContain("print.png");
    expect(c.root.querySelector(".att-notice")).not.toBeNull();
    type(c.input, "sem imagem");
    press(c.input, "Enter");
    await settle();
    expect(c.sent[0]?.parts).toEqual([{ type: "text", text: "sem imagem" }]);
    c.unmount();
  });

  test("without attachments there is no paperclip and a paste is plain", () => {
    const c = mountComposer({ store: memoryStore() });
    expect(c.root.querySelector('[aria-label="Anexar imagem ou arquivo"]')).toBeNull();
    const event = paste(c.input, [new File([PNG_BYTES], "print.png", { type: "image/png" })]);
    expect(event.defaultPrevented).toBe(false);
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

const COMMANDS = [
  ...["clear", "compact", "model", "permissions", "review"].map((name) => ({
    name,
    description: "",
    source: "builtin" as const,
    kind: "command" as const,
  })),
  {
    name: "deploy",
    description: "Publica no staging",
    source: "project" as const,
    kind: "skill" as const,
    argumentHint: "<ambiente>",
  },
  { name: "standup", description: "Escreve o standup", source: "user" as const, kind: "command" as const },
  {
    name: "cloudflare:wrangler",
    description: "(cloudflare) Wrangler",
    source: "plugin" as const,
    kind: "skill" as const,
  },
  { name: "init", description: "Initialize a new CLAUDE.md", source: "claude" as const, kind: "command" as const },
];

describe("commands: filter and insert", () => {
  const { filterCommands, groupCommands, insertCommand, matchRank } = commandsLib;
  const all = () => true;

  test("grouped by source in a fixed order; the best match starts active; built-ins only when they run here", () => {
    const everything = filterCommands(COMMANDS, "", all);
    expect(groupCommands(everything.items).map((group) => group.source)).toEqual([
      "builtin",
      "project",
      "user",
      "plugin",
      "claude",
    ]);
    expect(everything.best).toBe(0);
    // "in": `init` starts with it (best); `deploy` only has it in its description ("staging").
    const query = filterCommands(COMMANDS, "in", all);
    expect(query.items.map((command) => command.name)).toEqual(["deploy", "init"]);
    expect(query.items[query.best]?.name).toBe("init");
    // A part of the name, and the description.
    expect(matchRank(COMMANDS[7] as (typeof COMMANDS)[number], "wran")).toBe(1);
    expect(filterCommands(COMMANDS, "staging", all).items.map((command) => command.name)).toEqual(["deploy"]);
    expect(filterCommands(COMMANDS, "zzz", all)).toEqual({ items: [], best: -1 });
    const noReview = filterCommands(COMMANDS, "", (name) => name !== "review" && name !== "clear");
    expect(noReview.items.filter((command) => command.source === "builtin").map((command) => command.name)).toEqual([
      "compact",
      "model",
      "permissions",
    ]);
  });

  test("inserting a command puts /name and a space at the start", () => {
    expect(insertCommand("", "deploy")).toEqual({ text: "/deploy ", caret: 8 });
    expect(insertCommand(" para prod", "deploy")).toEqual({ text: "/deploy para prod", caret: 8 });
  });
});

describe("Composer: /", () => {
  test("/ at the start lists the commands grouped; typing filters; ↑↓ move; Enter inserts /name for Claude", async () => {
    const c = mountComposer({ store: memoryStore(), files: FILES, commands: COMMANDS });
    type(c.input, "/");
    expect(c.input.getAttribute("aria-expanded")).toBe("true");
    await settle();
    expect(c.commandLoads()).toBe(1);
    const listbox = c.root.querySelector("[role=listbox]");
    expect(c.input.getAttribute("aria-controls")).toBe(listbox?.id ?? "missing");
    const groups = Array.from(c.root.querySelectorAll<HTMLElement>("[role=group]"));
    expect(groups.map((group) => group.getAttribute("aria-labelledby") !== null)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(
      groups.map((group) => c.root.querySelector(`#${group.getAttribute("aria-labelledby")}`)?.textContent),
    ).toEqual(["disruptive", "Projeto", "Seus comandos e skills", "Plugins", "Claude Code"]);
    // `clear` has no action here: not listed. Built-ins carry their translated description.
    expect(options(c.root).map((option) => option.dataset.command)).toEqual([
      "compact",
      "model",
      "permissions",
      "review",
      "deploy",
      "standup",
      "cloudflare:wrangler",
      "init",
    ]);
    expect(options(c.root)[3]?.textContent).toContain("Abre a revisão das mudanças");

    type(c.input, "/dep");
    expect(c.commandLoads()).toBe(1);
    expect(options(c.root).map((option) => option.dataset.command)).toEqual(["deploy"]);
    expect(options(c.root)[0]?.textContent).toContain("<ambiente>");
    expect(c.input.getAttribute("aria-activedescendant")).toBe(options(c.root)[0]?.id ?? "missing");
    const enter = press(c.input, "Enter");
    expect(enter.defaultPrevented).toBe(true);
    expect(c.sent).toEqual([]);
    expect(c.input.value).toBe("/deploy ");
    expect(c.input.selectionStart).toBe(8);
    expect(c.input.getAttribute("aria-expanded")).toBe("false");

    type(c.input, "/deploy prod");
    press(c.input, "Enter");
    await settle();
    expect(c.sent.at(-1)?.parts).toEqual([{ type: "text", text: "/deploy prod" }]);
    expect(c.ran).toEqual([]);
    c.unmount();
  });

  test("built-ins run their action, leave no text and send nothing; Tab picks too", async () => {
    const c = mountComposer({ store: memoryStore(), commands: COMMANDS });
    type(c.input, "/rev");
    await settle();
    press(c.input, "Enter");
    expect(c.ran).toEqual(["review"]);
    expect(c.input.value).toBe("");
    type(c.input, "/mo");
    await settle();
    press(c.input, "Tab");
    type(c.input, "/");
    await settle();
    press(c.input, "ArrowDown");
    press(c.input, "ArrowDown");
    // compact (0) → model (1) → permissions (2)
    press(c.input, "Enter");
    expect(c.ran).toEqual(["review", "model", "permissions"]);
    await settle();
    expect(c.sent).toEqual([]);
    c.unmount();
  });

  test("/ only at the start; Esc closes and keeps the text; no match says so; a failed list still has the built-ins", async () => {
    const c = mountComposer({
      store: memoryStore(),
      commands: () => Promise.reject(new Error("offline")),
    });
    type(c.input, "use /de");
    expect(c.input.getAttribute("aria-expanded")).toBe("false");
    type(c.input, "/");
    await settle();
    expect(c.root.querySelector(".mention-empty")?.textContent).toContain("Não consegui listar");
    expect(options(c.root).map((option) => option.dataset.command)).toEqual([
      "compact",
      "model",
      "permissions",
      "review",
    ]);
    type(c.input, "/zzz");
    expect(options(c.root)).toHaveLength(0);
    press(c.input, "Escape");
    expect(c.input.getAttribute("aria-expanded")).toBe("false");
    expect(c.input.value).toBe("/zzz");
    // Enter with the list closed sends the text as it is.
    press(c.input, "Enter");
    await settle();
    expect(c.sent.at(-1)?.parts).toEqual([{ type: "text", text: "/zzz" }]);
    c.unmount();
  });

  test("the list shows while it loads and fills in when the server answers; without commands, / is plain", async () => {
    let answer: ((items: ReadonlyArray<(typeof COMMANDS)[number]>) => void) | undefined;
    const c = mountComposer({
      store: memoryStore(),
      commands: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    });
    type(c.input, "/");
    expect(c.root.querySelector("[role=listbox]")?.getAttribute("aria-busy")).toBe("true");
    answer?.(COMMANDS);
    await settle();
    expect(c.root.querySelector("[role=listbox]")?.getAttribute("aria-busy")).toBe("false");
    expect(options(c.root).length).toBeGreaterThan(4);
    c.unmount();

    const plain = mountComposer({ store: memoryStore() });
    type(plain.input, "/");
    expect(plain.input.getAttribute("aria-expanded")).toBe("false");
    plain.unmount();
  });
});
