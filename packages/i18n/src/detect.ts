import { defaultLocale, type Locale } from "./catalog.ts";

/** Maps a BCP 47 tag to a supported locale: `pt*` → pt-BR, `en*` → en. */
export function matchLocale(tag: string): Locale | undefined {
  const lower = tag.toLowerCase();
  if (lower === "pt" || lower.startsWith("pt-")) return "pt-BR";
  if (lower === "en" || lower.startsWith("en-")) return "en";
  return undefined;
}

interface NavigatorLike {
  readonly language?: string;
  readonly languages?: readonly string[];
}

/**
 * Picks the UI language from the system's preferred languages
 * (`navigator.languages`, then `navigator.language`). Falls back to pt-BR.
 */
export function detectLocale(languages?: readonly string[]): Locale {
  let candidates = languages;
  if (candidates === undefined) {
    const nav = (globalThis as { navigator?: NavigatorLike }).navigator;
    candidates = nav?.languages ?? (nav?.language === undefined ? [] : [nav.language]);
  }
  for (const tag of candidates) {
    const locale = matchLocale(tag);
    if (locale !== undefined) return locale;
  }
  return defaultLocale;
}
