/**
 * UI preferences in Solid: theme, language, notifications and panels, persisted in `localStorage` and applied to
 * the document (`data-theme`, `lang`) and to the tray. Shared through `<PrefsProvider>` / `usePrefs()`.
 */
import type { I18n } from "@disruptive/i18n";
import type { Theme } from "@disruptive/tokens";
import {
  type Accessor,
  createComponent,
  createContext,
  createEffect,
  createSignal,
  createStore,
  type Element as SolidElement,
  type Store,
  useContext,
} from "solid-js";

import { setTrayLabels } from "../desktop/window.ts";
import { loadPanelsOpen, type Panel, type PanelsOpen, savePanelsOpen } from "./layout.ts";
import {
  applyLocale,
  type LocalePreference,
  loadLocalePreference,
  resolveLocale,
  saveLocalePreference,
} from "./locale.ts";
import {
  loadNotificationPreference,
  type NotificationPreference,
  saveNotificationPreference,
} from "./notifications.ts";
import { browserStore, type KeyValueStore } from "./storage.ts";
import {
  applyTheme,
  DARK_SCHEME_QUERY,
  loadThemePreference,
  resolveTheme,
  saveThemePreference,
  type ThemePreference,
} from "./theme.ts";

export interface Prefs {
  readonly theme: Accessor<ThemePreference>;
  /** The theme in use: the preference, with "system" resolved. */
  readonly appliedTheme: Accessor<Theme>;
  readonly setTheme: (preference: ThemePreference) => void;
  readonly locale: Accessor<LocalePreference>;
  readonly setLocale: (preference: LocalePreference) => void;
  /** System notifications: always, only with the window unfocused, or never. */
  readonly notifications: Accessor<NotificationPreference>;
  readonly setNotifications: (preference: NotificationPreference) => void;
  /** Which panels are open. */
  readonly panels: Store<PanelsOpen>;
  readonly setPanel: (panel: Panel, open: boolean) => void;
  readonly togglePanel: (panel: Panel) => void;
}

export const PrefsContext = createContext<Prefs>();

/** The language to start with, read before the `I18n` instance exists. */
export function initialLocale(store: KeyValueStore | undefined = browserStore()) {
  return resolveLocale(loadLocalePreference(store));
}

/** Applies the stored theme right away, before the first render, so the page never flashes the wrong one. */
export function applyInitialTheme(store: KeyValueStore | undefined = browserStore()): void {
  const dark = typeof matchMedia === "function" && matchMedia(DARK_SCHEME_QUERY).matches;
  applyTheme(document.documentElement, resolveTheme(loadThemePreference(store), dark));
}

/**
 * Creates the preferences. Call it outside the render (it only creates state and listens to the
 * system); `<PrefsProvider>` then applies it to the document and the tray with effects.
 * The `I18n` instance must already start in `initialLocale()`.
 */
export function createPrefs(
  i18n: I18n,
  store: KeyValueStore | undefined = browserStore(),
): Prefs & {
  readonly dispose: () => void;
} {
  // Theme: the preference plus the system's scheme, which can change while the app is open.
  const [theme, setThemeSignal] = createSignal<ThemePreference>(loadThemePreference(store));
  const media = typeof matchMedia === "function" ? matchMedia(DARK_SCHEME_QUERY) : undefined;
  const [systemDark, setSystemDark] = createSignal(media?.matches ?? false);
  const onSchemeChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
  media?.addEventListener("change", onSchemeChange);

  // Language: the preference; "system" follows `navigator.languages`, also when it changes.
  const [locale, setLocaleSignal] = createSignal<LocalePreference>(loadLocalePreference(store));
  let localePreference = locale();
  const onLanguageChange = () => {
    if (localePreference === "system") i18n.setLocale(resolveLocale("system"));
  };
  globalThis.addEventListener?.("languagechange", onLanguageChange);

  const [notifications, setNotificationsSignal] = createSignal<NotificationPreference>(
    loadNotificationPreference(store),
  );

  // Panels. `current` mirrors the store, so toggles never depend on when the store write lands.
  let current = loadPanelsOpen(store);
  const [panels, setPanels] = createStore<PanelsOpen>({ ...current });
  const setPanel = (panel: Panel, open: boolean) => {
    current = { ...current, [panel]: open };
    savePanelsOpen(store, current);
    setPanels((draft) => {
      (draft as Record<Panel, boolean>)[panel] = open;
    });
  };

  return {
    theme,
    appliedTheme: () => resolveTheme(theme(), systemDark()),
    setTheme: (preference) => {
      saveThemePreference(store, preference);
      setThemeSignal(() => preference);
    },
    locale,
    setLocale: (preference) => {
      localePreference = preference;
      saveLocalePreference(store, preference);
      setLocaleSignal(() => preference);
      i18n.setLocale(resolveLocale(preference));
    },
    notifications,
    setNotifications: (preference) => {
      saveNotificationPreference(store, preference);
      setNotificationsSignal(() => preference);
    },
    panels,
    setPanel,
    togglePanel: (panel) => setPanel(panel, !current[panel]),
    dispose: () => {
      media?.removeEventListener("change", onSchemeChange);
      globalThis.removeEventListener?.("languagechange", onLanguageChange);
    },
  };
}

export interface PrefsProviderProps {
  readonly prefs: Prefs;
  readonly i18n: I18n;
  readonly children?: SolidElement;
}

/** Shares `prefs` and keeps the document (`data-theme`, `lang`) and the tray labels in sync with them. */
export function PrefsProvider(props: PrefsProviderProps): SolidElement {
  const root = document.documentElement;
  const prefs = props.prefs;
  const i18n = props.i18n;
  createEffect(
    () => prefs.appliedTheme(),
    (theme) => applyTheme(root, theme),
  );
  createEffect(
    () => i18n.locale(),
    (current) => applyLocale(root, current),
  );
  // The tray menu (and its "still running" notice) speaks the UI language: at start and on every change.
  createEffect(
    () => ({
      open: i18n.t("shell.tray.open"),
      quit: i18n.t("shell.tray.quit"),
      hidden: i18n.t("shell.tray.hidden"),
    }),
    (labels) => {
      setTrayLabels(labels).catch(() => {
        // An old shell without the command, or the tray is gone: the labels stay as they were.
      });
    },
  );
  return createComponent(PrefsContext, {
    value: prefs,
    get children() {
      return props.children;
    },
  });
}

export function usePrefs(): Prefs {
  try {
    return useContext(PrefsContext);
  } catch (cause) {
    throw new Error("usePrefs() must be called inside a <PrefsProvider>.", { cause });
  }
}
