import { describe, expect, test } from "bun:test";

import {
  DEFAULT_PANELS_OPEN,
  LAYOUT_STORAGE_KEY,
  loadPanelsOpen,
  panelForShortcut,
  savePanelsOpen,
} from "../src/lib/prefs/layout.ts";
import {
  applyLocale,
  LOCALE_STORAGE_KEY,
  loadLocalePreference,
  resolveLocale,
  saveLocalePreference,
} from "../src/lib/prefs/locale.ts";
import { type KeyValueStore, memoryStore, readString, writeString } from "../src/lib/prefs/storage.ts";
import {
  applyTheme,
  loadThemePreference,
  resolveTheme,
  saveThemePreference,
  THEME_STORAGE_KEY,
} from "../src/lib/prefs/theme.ts";

const brokenStore: KeyValueStore = {
  getItem: () => {
    throw new Error("blocked");
  },
  setItem: () => {
    throw new Error("full");
  },
};

describe("storage", () => {
  test("blocked or missing storage never throws", () => {
    expect(readString(brokenStore, "k")).toBeUndefined();
    expect(() => writeString(brokenStore, "k", "v")).not.toThrow();
    expect(readString(undefined, "k")).toBeUndefined();
    expect(() => writeString(undefined, "k", "v")).not.toThrow();
  });
});

describe("theme", () => {
  test("defaults to the system and round-trips the choice", () => {
    const store = memoryStore();
    expect(loadThemePreference(store)).toBe("system");
    saveThemePreference(store, "dark");
    expect(store.data.get(THEME_STORAGE_KEY)).toBe("dark");
    expect(loadThemePreference(store)).toBe("dark");
  });

  test("an unknown stored value falls back to the system", () => {
    expect(loadThemePreference(memoryStore({ [THEME_STORAGE_KEY]: "sepia" }))).toBe("system");
    expect(loadThemePreference(brokenStore)).toBe("system");
  });

  test("system follows prefers-color-scheme; a fixed choice ignores it", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });

  test("applies data-theme and color-scheme", () => {
    const attributes = new Map<string, string>();
    const el = {
      setAttribute: (name: string, value: string) => attributes.set(name, value),
      getAttribute: (name: string) => attributes.get(name) ?? null,
      style: { colorScheme: "" },
    };
    applyTheme(el, "dark");
    expect(attributes.get("data-theme")).toBe("dark");
    expect(el.style.colorScheme).toBe("dark");
  });
});

describe("locale", () => {
  test("defaults to the system and round-trips the choice", () => {
    const store = memoryStore();
    expect(loadLocalePreference(store)).toBe("system");
    saveLocalePreference(store, "en");
    expect(store.data.get(LOCALE_STORAGE_KEY)).toBe("en");
    expect(loadLocalePreference(store)).toBe("en");
    expect(loadLocalePreference(memoryStore({ [LOCALE_STORAGE_KEY]: "fr" }))).toBe("system");
  });

  test("system picks pt-BR or en from the system languages, pt-BR otherwise", () => {
    expect(resolveLocale("system", ["en-US", "pt-BR"])).toBe("en");
    expect(resolveLocale("system", ["pt-PT"])).toBe("pt-BR");
    expect(resolveLocale("system", ["fr-FR", "de"])).toBe("pt-BR");
    expect(resolveLocale("en", ["pt-BR"])).toBe("en");
  });

  test("sets <html lang>", () => {
    const el = { lang: "pt-BR" };
    applyLocale(el, "en");
    expect(el.lang).toBe("en");
  });
});

describe("layout", () => {
  test("defaults: sidebar and right panel open, bottom panel closed", () => {
    expect(loadPanelsOpen(memoryStore())).toEqual(DEFAULT_PANELS_OPEN);
    expect(DEFAULT_PANELS_OPEN).toEqual({ sidebar: true, right: true, bottom: false });
  });

  test("round-trips which panels are open", () => {
    const store = memoryStore();
    savePanelsOpen(store, { sidebar: false, right: true, bottom: true });
    expect(loadPanelsOpen(store)).toEqual({ sidebar: false, right: true, bottom: true });
  });

  test("broken or partial data falls back per panel", () => {
    expect(loadPanelsOpen(memoryStore({ [LAYOUT_STORAGE_KEY]: "{not json" }))).toEqual(DEFAULT_PANELS_OPEN);
    expect(loadPanelsOpen(memoryStore({ [LAYOUT_STORAGE_KEY]: "null" }))).toEqual(DEFAULT_PANELS_OPEN);
    expect(loadPanelsOpen(memoryStore({ [LAYOUT_STORAGE_KEY]: '{"bottom":true,"right":"yes"}' }))).toEqual({
      sidebar: true,
      right: true,
      bottom: true,
    });
  });

  test("shortcuts: Ctrl+B sidebar, Ctrl+J bottom, Ctrl+Alt+B right", () => {
    const key = (k: string, mods: { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean } = {}) => ({
      key: k,
      ctrlKey: mods.ctrl ?? false,
      altKey: mods.alt ?? false,
      shiftKey: mods.shift ?? false,
      metaKey: mods.meta ?? false,
    });
    expect(panelForShortcut(key("b", { ctrl: true }))).toBe("sidebar");
    expect(panelForShortcut(key("J", { ctrl: true }))).toBe("bottom");
    expect(panelForShortcut(key("b", { ctrl: true, alt: true }))).toBe("right");
    expect(panelForShortcut(key("j", { meta: true }))).toBe("bottom");
    expect(panelForShortcut(key("j"))).toBeUndefined();
    expect(panelForShortcut(key("j", { ctrl: true, shift: true }))).toBeUndefined();
    expect(panelForShortcut(key("k", { ctrl: true }))).toBeUndefined();
  });
});
