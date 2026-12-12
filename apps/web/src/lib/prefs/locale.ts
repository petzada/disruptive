/**
 * Language preference: follow the system (pt-BR when it is neither Portuguese nor English, ADR 0009),
 * or a fixed language. Pure logic; the shell wires it to `I18n.setLocale`.
 */
import { detectLocale, isLocale, type Locale } from "@disruptive/i18n";

import { type KeyValueStore, readString, STORAGE_PREFIX, writeString } from "./storage.ts";

export type LocalePreference = "system" | Locale;

export const LOCALE_STORAGE_KEY = `${STORAGE_PREFIX}locale`;

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === "system" || (typeof value === "string" && isLocale(value));
}

/** Stored preference; anything missing or unknown is "system". */
export function loadLocalePreference(store: KeyValueStore | undefined): LocalePreference {
  const raw = readString(store, LOCALE_STORAGE_KEY);
  return isLocalePreference(raw) ? raw : "system";
}

export function saveLocalePreference(store: KeyValueStore | undefined, preference: LocalePreference): void {
  writeString(store, LOCALE_STORAGE_KEY, preference);
}

/** The language to use. `languages` defaults to the system's (`navigator.languages`). */
export function resolveLocale(preference: LocalePreference, languages?: readonly string[]): Locale {
  return preference === "system" ? detectLocale(languages) : preference;
}

/** `<html lang>`: screen readers and hyphenation follow it. */
export function applyLocale(el: { lang: string }, locale: Locale): void {
  el.lang = locale;
}
