/**
 * Ajustes › Geral (screen 12, spec m1/08): language, theme, simple or Advanced mode (spec M3-08 [3.8.3]), folders,
 * terminal shell and notifications.
 */
import type { Settings } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, Select } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createUniqueId, For } from "solid-js";

import { onboardingPath } from "../lib/onboarding/state.ts";
import { usePrefs } from "../lib/prefs/context.ts";
import { isLocalePreference } from "../lib/prefs/locale.ts";
import type { NotificationPreference } from "../lib/prefs/notifications.ts";
import { type ThemePreference, themePreferences } from "../lib/prefs/theme.ts";
import { UiModeSwitch } from "../shell/UiModeSwitch.tsx";
import { PathField, PathListField, Scope, SetRow, SetSection } from "./parts.tsx";
import { ServerSettingsGate, settingError } from "./ServerSettingsGate.tsx";
import { useSettings } from "./store.ts";

const THEME_ICON = { system: "device-desktop", light: "sun", dark: "moon" } as const;

export function GeneralSection(): JSX.Element {
  const i18n = useI18n();
  const prefs = usePrefs();
  const settings = useSettings();
  const ids = {
    language: `set-lang-${createUniqueId()}`,
    theme: `set-theme-${createUniqueId()}`,
    uiMode: `set-ui-mode-${createUniqueId()}`,
    worktrees: `set-wt-${createUniqueId()}`,
    clone: `set-clone-${createUniqueId()}`,
    detect: `set-detect-${createUniqueId()}`,
    shell: `set-shell-${createUniqueId()}`,
    notify: `set-notify-${createUniqueId()}`,
    firstRun: `set-first-run-${createUniqueId()}`,
  };
  // Language names stay in their own language, so they are findable whatever the UI language is.
  const localeOptions = createMemo(() => [
    { value: "system", label: i18n.t("settings.language.system") },
    { value: "pt-BR", label: i18n.t("settings.language.ptBR") },
    { value: "en", label: i18n.t("settings.language.en") },
  ]);
  const notifyOptions = (): ReadonlyArray<{ value: NotificationPreference; label: string }> => [
    { value: "always", label: i18n.t("settings.general.notify.always") },
    { value: "unfocused", label: i18n.t("settings.general.notify.unfocused") },
    { value: "never", label: i18n.t("settings.general.notify.never") },
  ];
  const current = () => settings.state.current;
  const error = (key: keyof Settings) => settingError(i18n, settings.state.errors[key], key);
  const busy = (key: keyof Settings) => settings.state.saving[key] === true;

  return (
    <>
      <h1 class="set-title">{i18n.t("settings.general.title")}</h1>
      <p class="muted set-lead">{i18n.t("settings.savesNow")}</p>

      <SetSection title={i18n.t("settings.general.start")}>
        <SetRow
          titleId={ids.language}
          title={i18n.t("settings.language.label")}
          caption={i18n.t("settings.language.help")}
        >
          <Select
            class="set-select"
            aria-label={i18n.t("settings.language.label")}
            options={localeOptions()}
            value={prefs.locale()}
            onChange={(value) => {
              if (isLocalePreference(value) && value !== prefs.locale()) prefs.setLocale(value);
            }}
          />
        </SetRow>
        <SetRow
          titleId={ids.theme}
          title={i18n.t("settings.theme.label")}
          caption={i18n.t("settings.theme.help")}
          stacked
        >
          <fieldset class="theme-pick" aria-labelledby={ids.theme}>
            <For each={themePreferences}>
              {(theme) => (
                <button
                  type="button"
                  class={`tp tp-${theme}`}
                  aria-pressed={prefs.theme() === theme ? "true" : "false"}
                  onClick={() => prefs.setTheme(theme as ThemePreference)}
                >
                  <span class="pv" aria-hidden="true">
                    <i />
                    <i />
                  </span>
                  <span class="lbl">
                    <Icon name={THEME_ICON[theme]} />
                    {i18n.t(`settings.theme.${theme}` as TranslationKey)}
                  </span>
                </button>
              )}
            </For>
          </fieldset>
        </SetRow>
        <SetRow titleId={ids.uiMode} title={i18n.t("uiMode.label")} caption={i18n.t("uiMode.help")}>
          <UiModeSwitch labelledBy={ids.uiMode} />
        </SetRow>
      </SetSection>

      <SetSection title={i18n.t("settings.general.notifications")}>
        <SetRow
          titleId={ids.notify}
          title={i18n.t("settings.general.notify.label")}
          caption={i18n.t("settings.general.notify.help")}
        >
          <Scope
            labelledBy={ids.notify}
            options={notifyOptions()}
            value={prefs.notifications()}
            onChange={prefs.setNotifications}
          />
        </SetRow>
      </SetSection>

      <SetSection title={i18n.t("settings.general.firstRun.section")}>
        <SetRow
          titleId={ids.firstRun}
          title={i18n.t("settings.general.firstRun.label")}
          caption={i18n.t("settings.general.firstRun.help")}
        >
          {/* The hash route (works without a router in tests): the first run opens over this screen. */}
          <Button
            size="sm"
            variant="secondary"
            icon="list-check"
            onClick={() => (location.hash = onboardingPath("welcome"))}
          >
            {i18n.t("settings.general.firstRun.open")}
          </Button>
        </SetRow>
      </SetSection>

      <ServerSettingsGate>
        <SetSection title={i18n.t("settings.general.folders")}>
          <SetRow
            titleId={ids.worktrees}
            title={i18n.t("settings.general.worktrees.label")}
            caption={i18n.t("settings.general.worktrees.help")}
            stacked
          >
            <PathField
              labelledBy={ids.worktrees}
              value={current()?.settings.worktreesDir}
              fallback={current()?.defaults.worktreesDir}
              error={error("worktreesDir")}
              saving={busy("worktreesDir")}
              onSave={(worktreesDir) => settings.save({ worktreesDir })}
            />
          </SetRow>
          <SetRow
            titleId={ids.clone}
            title={i18n.t("settings.general.clone.label")}
            caption={i18n.t("settings.general.clone.help")}
            stacked
          >
            <PathField
              labelledBy={ids.clone}
              value={current()?.settings.cloneDir}
              fallback={current()?.defaults.cloneDir}
              error={error("cloneDir")}
              saving={busy("cloneDir")}
              onSave={(cloneDir) => settings.save({ cloneDir })}
            />
          </SetRow>
          <SetRow
            titleId={ids.detect}
            title={i18n.t("settings.general.detect.label")}
            caption={i18n.t("settings.general.detect.help")}
            stacked
          >
            <PathListField
              labelledBy={ids.detect}
              value={current()?.settings.detectRoots}
              fallback={current()?.defaults.detectRoots}
              error={error("detectRoots")}
              saving={busy("detectRoots")}
              onSave={(detectRoots) => settings.save({ detectRoots })}
            />
          </SetRow>
        </SetSection>

        <SetSection title={i18n.t("settings.general.terminal")}>
          <SetRow
            titleId={ids.shell}
            title={i18n.t("settings.general.shell.label")}
            caption={i18n.t("settings.general.shell.help")}
            stacked
          >
            <PathField
              labelledBy={ids.shell}
              value={current()?.settings.terminalShell}
              fallback={current()?.defaults.terminalShell}
              error={error("terminalShell")}
              saving={busy("terminalShell")}
              onSave={(terminalShell) => settings.save({ terminalShell })}
            />
          </SetRow>
        </SetSection>
      </ServerSettingsGate>
    </>
  );
}
