import { type Accessor, createSignal } from "solid-js";
import { catalogs as defaultCatalogs, defaultLocale, type Locale, type MessageTree } from "./catalog.ts";
import { detectLocale } from "./detect.ts";
import { createFormatters, type FormatOptions, type Formatters } from "./format.ts";
import type { TranslationKey } from "./keys.ts";
import { lookup, resolveMessage, type TranslationVars } from "./translate.ts";

export interface CreateI18nOptions extends FormatOptions {
  /** Initial language. Defaults to the system's (`detectLocale()`). */
  readonly locale?: Locale;
  /** Replaces the bundled catalogs (tests). */
  readonly catalogs?: Readonly<Partial<Record<Locale, MessageTree>>>;
  /**
   * Called when a key is missing in both the current locale and pt-BR.
   * Defaults to a `console.warn` (once per key) in dev, and to nothing in production.
   */
  readonly onMissingKey?: (key: string, locale: Locale) => void;
}

export interface I18n {
  /** Current language (a Solid signal). */
  readonly locale: Accessor<Locale>;
  readonly setLocale: (locale: Locale) => void;
  /**
   * Translates `key` with `{name}` interpolation and plural via `vars.count`.
   * Missing in the current locale → pt-BR; missing in both → the key itself.
   */
  readonly t: (key: TranslationKey, vars?: TranslationVars) => string;
  /** `Intl` formatters for the current language. */
  readonly format: Formatters;
}

function isDev(): boolean {
  const env = (import.meta as { env?: { DEV?: boolean } }).env;
  if (typeof env?.DEV === "boolean") return env.DEV;
  const nodeEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.NODE_ENV;
  return nodeEnv !== "production";
}

function defaultMissingKeyHandler(): (key: string, locale: Locale) => void {
  if (!isDev()) return () => {};
  const reported = new Set<string>();
  return (key, locale) => {
    if (reported.has(key)) return;
    reported.add(key);
    const logger = (globalThis as { console?: { warn: (message: string) => void } }).console;
    logger?.warn(`[i18n] missing key "${key}" (locale ${locale} and ${defaultLocale})`);
  };
}

export function createI18n(options: CreateI18nOptions = {}): I18n {
  const catalogs = options.catalogs ?? defaultCatalogs;
  const onMissingKey = options.onMissingKey ?? defaultMissingKeyHandler();
  const formatOptions: FormatOptions = options.timeZone === undefined ? {} : { timeZone: options.timeZone };
  const [locale, setLocaleSignal] = createSignal<Locale>(options.locale ?? detectLocale());

  const formatterCache = new Map<Locale, Formatters>();
  const formatters = (): Formatters => {
    const current = locale();
    let cached = formatterCache.get(current);
    if (cached === undefined) {
      cached = createFormatters(current, formatOptions);
      formatterCache.set(current, cached);
    }
    return cached;
  };

  const t = (key: TranslationKey, vars?: TranslationVars): string => {
    const current = locale();
    const own = resolveMessage(lookup(catalogs[current], key), current, vars);
    if (own !== undefined) return own;
    if (current !== defaultLocale) {
      const fallback = resolveMessage(lookup(catalogs[defaultLocale], key), defaultLocale, vars);
      if (fallback !== undefined) return fallback;
    }
    onMissingKey(key, current);
    return key;
  };

  const format: Formatters = {
    date: (value) => formatters().date(value),
    time: (value) => formatters().time(value),
    dateTime: (value) => formatters().dateTime(value),
    number: (value, numberOptions) => formatters().number(value, numberOptions),
    currency: (value, currency) => formatters().currency(value, currency),
    relativeTime: (value, base) => formatters().relativeTime(value, base),
  };

  return {
    locale,
    setLocale: (next) => {
      setLocaleSignal(() => next);
    },
    t,
    format,
  };
}
