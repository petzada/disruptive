import en from "../en.json";
import ptBR from "../pt-BR.json";

/** Supported UI languages. pt-BR is the default (ADR 0009). */
export const locales = ["pt-BR", "en"] as const;
export type Locale = (typeof locales)[number];
export const defaultLocale: Locale = "pt-BR";

/**
 * A translation tree, as loaded from `{locale}.json`.
 *
 * A leaf is either a string or a plural object: an object whose keys are
 * `Intl.PluralRules` categories (`zero`, `one`, `two`, `few`, `many`, `other`)
 * and that always has `other`. Because of that, `other` is reserved: never use
 * it as the name of a regular group.
 */
export interface MessageTree {
  readonly [key: string]: string | MessageTree;
}

/** The shape of every catalog, derived from pt-BR.json (the source of truth). */
export type Messages = typeof ptBR;

/** `en` is typed as `Messages`, so a key missing from en.json is also a type error. */
const enMessages: Messages = en;

export const catalogs: Readonly<Record<Locale, MessageTree>> = {
  "pt-BR": ptBR,
  en: enMessages,
};

/** Default currency per locale: BRL in pt-BR, USD in en. */
export const defaultCurrency: Readonly<Record<Locale, string>> = {
  "pt-BR": "BRL",
  en: "USD",
};

export function isLocale(value: string): value is Locale {
  return (locales as readonly string[]).includes(value);
}
