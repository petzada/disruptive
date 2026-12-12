/** Shows the server-side settings once `settings.get` answered; else why they are not there. */
import type { Settings } from "@disruptive/contracts";
import { type I18n, type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { Match, Switch } from "solid-js";

import type { Failure } from "../lib/projects/store.ts";
import { useSettings } from "./store.ts";

/** The message of a failed save: the per-setting text for `InvalidSetting`, else the error's own. */
export function settingError(i18n: I18n, failure: Failure | undefined, key: keyof Settings): string | undefined {
  if (failure === undefined) return undefined;
  if (failure.key === "errors.InvalidSetting") {
    const specific: Partial<Record<keyof Settings, TranslationKey>> = {
      worktreesDir: "settings.invalid.path",
      cloneDir: "settings.invalid.path",
      detectRoots: "settings.invalid.roots",
      terminalShell: "settings.invalid.shell",
    };
    return i18n.t(specific[key] ?? "errors.InvalidSetting");
  }
  return i18n.t(failure.key as TranslationKey, failure.vars);
}

export function ServerSettingsGate(props: { readonly children?: JSX.Element }): JSX.Element {
  const i18n = useI18n();
  const settings = useSettings();
  return (
    <Switch>
      <Match when={settings.api === undefined}>
        <div class="notice set-notice">
          <Icon name="plug-x" />
          <span class="notice-text">{i18n.t("settings.unavailable")}</span>
        </div>
      </Match>
      <Match when={settings.state.current !== undefined}>{props.children}</Match>
      <Match when={settings.state.status === "failed"}>
        <div class="notice danger set-notice" role="alert">
          <Icon name="alert-circle" />
          <span class="notice-text">{i18n.t("settings.loadFailed")}</span>
          <Button size="sm" variant="ghost" onClick={() => void settings.load()}>
            {i18n.t("settings.retry")}
          </Button>
        </div>
      </Match>
      <Match when={true}>
        <p class="muted set-loading">{i18n.t("ui.loading")}</p>
      </Match>
    </Switch>
  );
}
