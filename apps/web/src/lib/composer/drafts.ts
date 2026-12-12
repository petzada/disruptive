/**
 * The composer draft of each thread (and of "Nova thread" in each project), kept in `localStorage`, so
 * it survives switching threads and restarting the app (spec m1/04 §Composer). An empty draft is
 * stored as nothing. Images are kept by id (they are already on the server).
 */
import type { WorkspaceEntry } from "@disruptive/contracts";

import { type KeyValueStore, readString, STORAGE_PREFIX, writeString } from "../prefs/storage.ts";
import { type Draft, type DraftImage, EMPTY_DRAFT, isEmptyDraft } from "./draft.ts";

/** Whose draft: an open thread, or the first message of a new thread in a project. */
export type DraftScope = { readonly threadId: string } | { readonly newInProject: string };

export function draftKey(scope: DraftScope): string {
  return "threadId" in scope
    ? `${STORAGE_PREFIX}draft.thread.${scope.threadId}`
    : `${STORAGE_PREFIX}draft.new.${scope.newInProject}`;
}

const isEntry = (value: unknown): value is WorkspaceEntry =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as WorkspaceEntry).path === "string" &&
  ((value as WorkspaceEntry).kind === "file" || (value as WorkspaceEntry).kind === "dir");

const isImage = (value: unknown): value is DraftImage =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as DraftImage).attachmentId === "string" &&
  typeof (value as DraftImage).mime === "string";

/** The saved draft, or an empty one (nothing saved, or something unreadable). */
export function loadDraft(store: KeyValueStore | undefined, scope: DraftScope): Draft {
  const raw = readString(store, draftKey(scope));
  if (raw === undefined || raw === "") return EMPTY_DRAFT;
  try {
    const value = JSON.parse(raw) as { text?: unknown; mentions?: unknown; images?: unknown };
    const text = typeof value.text === "string" ? value.text : "";
    const mentions = Array.isArray(value.mentions) ? value.mentions.filter(isEntry) : [];
    const images = Array.isArray(value.images) ? value.images.filter(isImage) : [];
    return {
      text,
      mentions: mentions.map((entry) => ({ path: entry.path, kind: entry.kind })),
      images: images.map((image) => ({
        attachmentId: image.attachmentId,
        mime: image.mime,
        name: typeof image.name === "string" ? image.name : "",
      })),
    };
  } catch {
    return EMPTY_DRAFT;
  }
}

export function saveDraft(store: KeyValueStore | undefined, scope: DraftScope, draft: Draft): void {
  writeString(
    store,
    draftKey(scope),
    isEmptyDraft(draft) ? "" : JSON.stringify({ text: draft.text, mentions: draft.mentions, images: draft.images }),
  );
}
