import { createComponent, createContext, type Element as SolidElement, useContext } from "solid-js";
import type { Locale } from "./catalog.ts";
import { createI18n, type I18n } from "./i18n.ts";

export const I18nContext = createContext<I18n>();

export interface I18nProviderProps {
  /** An instance to share. When absent, the provider creates one. */
  readonly i18n?: I18n;
  /** Initial language when the provider creates the instance. Defaults to the system's. */
  readonly locale?: Locale;
  readonly children?: SolidElement;
}

/** Makes an `I18n` instance available to `useI18n()` in the subtree. */
export function I18nProvider(props: I18nProviderProps): SolidElement {
  const initialLocale = props.locale;
  const i18n = props.i18n ?? createI18n(initialLocale === undefined ? {} : { locale: initialLocale });
  return createComponent(I18nContext, {
    value: i18n,
    get children() {
      return props.children;
    },
  });
}

/** Reads the nearest `I18nProvider`. Throws when there is none. */
export function useI18n(): I18n {
  try {
    return useContext(I18nContext);
  } catch (cause) {
    throw new Error("useI18n() must be called inside an <I18nProvider>.", { cause });
  }
}
