/**
 * What the composer holds and how it becomes a message (spec m1/04 §Composer).
 *
 * A draft is the text plus the files and folders cited with `@`. Picking one in the list removes the
 * `@query` typed in the text and adds a chip `@caminho` above it (design/guide-composer.html, "Anexos").
 * On send, the text is a `text` part and every chip a `fileRef` part (folders end in `/`), which the
 * server passes to Claude as `@path` mentions. The same pieces read a queued message back for editing.
 *
 * Images (1.4.2) are uploaded as soon as they are pasted, dropped or picked (`attachment.upload`), so
 * the draft keeps only their ids; on send each one is an `image` part, after the text and the chips.
 */
import type { Part, WorkspaceEntry } from "@disruptive/contracts";

/** An image already uploaded (`attachment.upload`). `name`: the file name, for the chip and its alt text. */
export interface DraftImage {
  readonly attachmentId: string;
  readonly mime: string;
  readonly name: string;
}

export interface Draft {
  readonly text: string;
  /** Files and folders cited with `@`, in the order they were picked, without repeats. */
  readonly mentions: ReadonlyArray<WorkspaceEntry>;
  /** Attached images, in the order they came, without repeats. */
  readonly images: ReadonlyArray<DraftImage>;
}

export const EMPTY_DRAFT: Draft = { text: "", mentions: [], images: [] };

/** Nothing to send: no text (spaces do not count), no chip and no image. */
export function isEmptyDraft(draft: Draft): boolean {
  return draft.text.trim() === "" && draft.mentions.length === 0 && draft.images.length === 0;
}

/** Adds an image (the same image twice stays once). */
export function addImage(draft: Draft, image: DraftImage): Draft {
  if (draft.images.some((item) => item.attachmentId === image.attachmentId)) return draft;
  return { ...draft, images: [...draft.images, image] };
}

export function removeImage(draft: Draft, attachmentId: string): Draft {
  return { ...draft, images: draft.images.filter((item) => item.attachmentId !== attachmentId) };
}

/** Characters that open a list in the composer. `/` (commands) is the 1.4.3. */
export type TriggerChar = "@" | "/";

/** A `@query` (or `/query`) being typed: `start` is the index of the trigger character. */
export interface Trigger {
  readonly char: TriggerChar;
  readonly query: string;
  readonly start: number;
  /** Index right after the query (the caret). */
  readonly end: number;
}

/**
 * The trigger under the caret: a word that starts with one of `chars`, at the start of the text or
 * after a space or line break, with the caret at its end (or inside it). `/` only counts at the very
 * start of the message, as commands do.
 */
export function findTrigger(
  text: string,
  caret: number,
  chars: ReadonlyArray<TriggerChar> = ["@"],
): Trigger | undefined {
  let start = caret;
  while (start > 0 && !/\s/.test(text[start - 1] ?? "")) start--;
  const char = text[start];
  if (char !== "@" && char !== "/") return undefined;
  if (!chars.includes(char)) return undefined;
  if (char === "/" && start !== 0) return undefined;
  const query = text.slice(start + 1, caret);
  if (query.includes(char)) return undefined;
  return { char, query, start, end: caret };
}

/** Removes the trigger and its query from the text. Returns the new text and where the caret goes. */
export function removeTrigger(text: string, trigger: Trigger): { readonly text: string; readonly caret: number } {
  let end = trigger.end;
  // The rest of the word after the caret belongs to the query too.
  while (end < text.length && !/\s/.test(text[end] ?? "")) end++;
  const before = text.slice(0, trigger.start);
  let after = text.slice(end);
  // No double space where the word was.
  if ((before === "" || before.endsWith(" ")) && after.startsWith(" ")) after = after.slice(1);
  return { text: before + after, caret: before.length };
}

/** Adds a chip (a path already cited stays where it is). */
export function addMention(draft: Draft, entry: WorkspaceEntry): Draft {
  if (draft.mentions.some((item) => item.path === entry.path)) return draft;
  return { ...draft, mentions: [...draft.mentions, entry] };
}

export function removeMention(draft: Draft, path: string): Draft {
  return { ...draft, mentions: draft.mentions.filter((item) => item.path !== path) };
}

/** `@caminho` of a chip, folders with a trailing `/`. */
export function mentionLabel(entry: WorkspaceEntry): string {
  return `@${entry.path}${entry.kind === "dir" ? "/" : ""}`;
}

/** The message parts of a draft: the text (trimmed, if any), one `fileRef` per chip, one `image` per image. */
export function draftToParts(draft: Draft): Part[] {
  const parts: Part[] = [];
  const text = draft.text.trim();
  if (text !== "") parts.push({ type: "text", text });
  for (const entry of draft.mentions) {
    parts.push({ type: "fileRef", path: entry.kind === "dir" ? `${entry.path}/` : entry.path });
  }
  for (const image of draft.images) parts.push({ type: "image", attachmentId: image.attachmentId, mime: image.mime });
  return parts;
}

/** A draft from message parts (editing a queued item): texts joined, `fileRef`s back as chips, images kept. */
export function partsToDraft(parts: ReadonlyArray<Part>): Draft {
  const texts: string[] = [];
  let draft: Draft = EMPTY_DRAFT;
  for (const part of parts) {
    if (part.type === "text") texts.push(part.text);
    else if (part.type === "fileRef") {
      const dir = part.path.endsWith("/");
      draft = addMention(draft, { path: dir ? part.path.slice(0, -1) : part.path, kind: dir ? "dir" : "file" });
    } else if (part.type === "image") {
      draft = addImage(draft, { attachmentId: part.attachmentId, mime: part.mime, name: "" });
    }
  }
  return { ...draft, text: texts.join("\n\n") };
}

/**
 * The parts of an edited queue item: the draft, plus any image of the original the draft does not
 * carry (the queue editor edits the text only), so editing never drops an image.
 */
export function editedParts(original: ReadonlyArray<Part>, draft: Draft): Part[] {
  const kept = new Set(draft.images.map((image) => image.attachmentId));
  return [...draftToParts(draft), ...original.filter((part) => part.type === "image" && !kept.has(part.attachmentId))];
}

/**
 * A short line for a queued message: its text, else its chips, else `images(count)` (the caller's
 * "1 imagem" text) for a message of images only.
 */
export function partsPreview(parts: ReadonlyArray<Part>, images?: (count: number) => string): string {
  const draft = partsToDraft(parts);
  const text = draft.text.replace(/\s+/g, " ").trim();
  if (text !== "") return text;
  if (draft.mentions.length > 0 || images === undefined || draft.images.length === 0)
    return draft.mentions.map(mentionLabel).join(" ");
  return images(draft.images.length);
}

// ---- keyboard ----

export interface KeyLike {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey?: boolean;
  readonly isComposing?: boolean;
}

/**
 * What a key does in the text box (the list of `@`, when open, takes its keys first):
 * - `Enter`: sends (`auto`: into the queue while the agent works);
 * - `Ctrl+Enter`: "Enviar agora" (steer) while the agent works, else sends;
 * - `Shift+Enter` (and anything else): the text box handles it (a line break).
 */
export function composerKey(event: KeyLike, busy: boolean): "send" | "sendNow" | undefined {
  if (event.key !== "Enter" || event.isComposing === true || event.shiftKey || event.altKey === true) return undefined;
  if (event.ctrlKey || event.metaKey) return busy ? "sendNow" : "send";
  return "send";
}

/** Next active option of a list of `count`, wrapping around. -1 when empty. */
export function moveActive(index: number, count: number, delta: number): number {
  if (count <= 0) return -1;
  if (index < 0) return delta > 0 ? 0 : count - 1;
  return (((index + delta) % count) + count) % count;
}
