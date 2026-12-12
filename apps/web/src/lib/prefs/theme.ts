/**
 * Theme preference: follow the system, or a fixed light/dark. Pure logic (no Solid), so it is
 * testable under `bun test`; the shell wires it to a signal and to `matchMedia`.
 */
import { setTheme, type Theme, type ThemeTarget } from "@disruptive/tokens";

import { type KeyValueStore, readString, STORAGE_PREFIX, writeString } from "./storage.ts";

export const themePreferences = ["system", "light", "dark"] as const;
export type ThemePreference = (typeof themePreferences)[number];

export const THEME_STORAGE_KEY = `${STORAGE_PREFIX}theme`;
export const DARK_SCHEME_QUERY = "(prefers-color-scheme: dark)";

export function isThemePreference(value: unknown): value is ThemePreference {
  return typeof value === "string" && (themePreferences as readonly string[]).includes(value);
}

/** Stored preference; anything missing or unknown is "system". */
export function loadThemePreference(store: KeyValueStore | undefined): ThemePreference {
  const raw = readString(store, THEME_STORAGE_KEY);
  return isThemePreference(raw) ? raw : "system";
}

export function saveThemePreference(store: KeyValueStore | undefined, preference: ThemePreference): void {
  writeString(store, THEME_STORAGE_KEY, preference);
}

/** The theme to apply: the fixed one, or the system's (`prefers-color-scheme`). */
export function resolveTheme(preference: ThemePreference, systemPrefersDark: boolean): Theme {
  if (preference === "system") return systemPrefersDark ? "dark" : "light";
  return preference;
}

/** Applies the theme to the element (`data-theme` and `color-scheme`, for native scrollbars and controls). */
export function applyTheme(el: ThemeTarget & { style?: { colorScheme: string } }, theme: Theme): void {
  setTheme(el, theme);
  if (el.style !== undefined) el.style.colorScheme = theme;
}
