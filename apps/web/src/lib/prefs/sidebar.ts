/**
 * Local sidebar preferences: the projects opened with "ver mais" (all their threads visible).
 * Pinning and collapsing are the server's (`project.update`); this one is per window, like the layout.
 */
import { type KeyValueStore, readString, STORAGE_PREFIX, writeString } from "./storage.ts";

export const SHOW_ALL_THREADS_KEY = `${STORAGE_PREFIX}sidebar.showAllThreads`;

/** Ids of the projects showing all their threads. Anything unreadable counts as none. */
export function loadShowAllThreads(store: KeyValueStore | undefined): string[] {
  const raw = readString(store, SHOW_ALL_THREADS_KEY);
  if (raw === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function saveShowAllThreads(store: KeyValueStore | undefined, ids: ReadonlyArray<string>): void {
  writeString(store, SHOW_ALL_THREADS_KEY, JSON.stringify([...new Set(ids)]));
}
