import { useI18n } from "@disruptive/i18n";
import { Icon, Select } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";

import { usePrefs } from "../lib/prefs/context.ts";
import { isLocalePreference } from "../lib/prefs/locale.ts";
import { isThemePreference } from "../lib/prefs/theme.ts";
import { AboutServerVersion } from "./AboutServerVersion.tsx";

/**
 * Provisional Ajustes (until screen 12): theme, language and Sobre. Changes apply right away,
 * without reloading, and are remembered.
 */
export function SettingsPage(): JSX.Element {
  const i18n = useI18n();
  const prefs = usePrefs();
  const themeOptions = () => [
    { value: "system", label: i18n.t("settings.theme.system") },
    { value: "light", label: i18n.t("settings.theme.light"), icon: "sun" as const },
    { value: "dark", label: i18n.t("settings.theme.dark"), icon: "moon" as const },
  ];
  // Language names stay in their own language, so they are findable whatever the UI language is.
  const localeOptions = () => [
    { value: "system", label: i18n.t("settings.language.system") },
    { value: "pt-BR", label: i18n.t("settings.language.ptBR") },
    { value: "en", label: i18n.t("settings.language.en") },
  ];
  return (
    <div class="scroll">
      <div class="settings">
        <a class="settings-back" href="/">
          <Icon name="arrow-left" />
          {i18n.t("shell.back")}
        </a>
        <h1 class="settings-title">{i18n.t("settings.title")}</h1>

        <div class="settings-section">
          <Select
            label={i18n.t("settings.theme.label")}
            options={themeOptions()}
            value={prefs.theme()}
            onChange={(value) => {
              if (isThemePreference(value)) prefs.setTheme(value);
            }}
          />
          <Select
            label={i18n.t("settings.language.label")}
            options={localeOptions()}
            value={prefs.locale()}
            onChange={(value) => {
              if (isLocalePreference(value)) prefs.setLocale(value);
            }}
          />
        </div>

        <section class="settings-section" aria-labelledby="settings-about">
          <h2 id="settings-about" class="settings-subtitle">
            {i18n.t("settings.about.title")}
          </h2>
          <AboutServerVersion />
          <p class="settings-attribution">{i18n.t("settings.about.attribution")}</p>
        </section>
      </div>
    </div>
  );
}
