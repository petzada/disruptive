/**
 * Preferences of the diff screen that outlive it (spec m1/05: "a preferência fica salva"): unified or
 * side by side, and wrapping long lines.
 */
import { type KeyValueStore, readString, STORAGE_PREFIX, writeString } from "../prefs/storage.ts";

export type DiffLayout = "unified" | "split";

export interface DiffViewPrefs {
  readonly layout: DiffLayout;
  readonly wrap: boolean;
}

const LAYOUT_KEY = `${STORAGE_PREFIX}diff.layout`;
const WRAP_KEY = `${STORAGE_PREFIX}diff.wrap`;

export function readDiffPrefs(storage: KeyValueStore | undefined): DiffViewPrefs {
  return {
    layout: readString(storage, LAYOUT_KEY) === "split" ? "split" : "unified",
    wrap: readString(storage, WRAP_KEY) === "true",
  };
}

export function writeDiffPrefs(storage: KeyValueStore | undefined, prefs: DiffViewPrefs): void {
  writeString(storage, LAYOUT_KEY, prefs.layout);
  writeString(storage, WRAP_KEY, prefs.wrap ? "true" : "false");
}
