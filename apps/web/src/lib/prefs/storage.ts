/**
 * Small, safe wrapper over `localStorage` for UI preferences (theme, language, layout).
 * Blocked or full storage never throws: reads give `undefined` and writes are dropped.
 */

/** The part of `Storage` we use. Tests pass an in-memory one. */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Prefix of every key the app stores. */
export const STORAGE_PREFIX = "disruptive.";

export function browserStore(): KeyValueStore | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

export function readString(store: KeyValueStore | undefined, key: string): string | undefined {
  if (store === undefined) return undefined;
  try {
    return store.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

export function writeString(store: KeyValueStore | undefined, key: string, value: string): void {
  if (store === undefined) return;
  try {
    store.setItem(key, value);
  } catch {
    // Storage full or blocked: the preference just isn't remembered.
  }
}

/** In-memory store, for tests and for when `localStorage` is not there. */
export function memoryStore(
  initial: Record<string, string> = {},
): KeyValueStore & { readonly data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}
