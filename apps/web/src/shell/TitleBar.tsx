import { useI18n } from "@disruptive/i18n";
import { Icon, IconButton, type IconName } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createSignal, onCleanup, Show } from "solid-js";

import { windowControls } from "../lib/desktop/window.ts";
import { usePrefs } from "../lib/prefs/context.ts";
import type { Panel } from "../lib/prefs/layout.ts";
import { ConnectionStatus } from "./ConnectionStatus.tsx";

const PANEL_ICONS: Readonly<Record<Panel, { readonly open: IconName; readonly closed: IconName }>> = {
  sidebar: { open: "layout-sidebar-left-collapse", closed: "layout-sidebar-left-expand" },
  bottom: { open: "layout-bottombar-collapse", closed: "layout-bottombar-expand" },
  right: { open: "layout-sidebar-right-collapse", closed: "layout-sidebar-right-expand" },
};

export const PANEL_SHORTCUTS: Readonly<Record<Panel, string>> = {
  sidebar: "Ctrl+B",
  bottom: "Ctrl+J",
  right: "Ctrl+Alt+B",
};

export const PANEL_IDS: Readonly<Record<Panel, string>> = {
  sidebar: "shell-sidebar",
  bottom: "shell-bottom",
  right: "shell-right",
};

function PanelToggle(props: { readonly panel: Panel }): JSX.Element {
  const i18n = useI18n();
  const prefs = usePrefs();
  const open = () => prefs.panels[props.panel];
  const label = () => {
    const name = i18n.t(`shell.panels.${props.panel}`);
    const action = open() ? i18n.t("shell.panels.hide", { panel: name }) : i18n.t("shell.panels.show", { panel: name });
    return i18n.t("shell.shortcut", { action, keys: PANEL_SHORTCUTS[props.panel] });
  };
  return (
    <IconButton
      size="sm"
      icon={open() ? PANEL_ICONS[props.panel].open : PANEL_ICONS[props.panel].closed}
      label={label()}
      tooltipPlacement="bottom"
      aria-expanded={open() ? "true" : "false"}
      aria-controls={PANEL_IDS[props.panel]}
      onClick={() => prefs.togglePanel(props.panel)}
    />
  );
}

/**
 * Custom title bar (the Tauri window has no frame): drag area, panel toggles, connection status and,
 * inside the desktop shell, the window buttons. In the browser the window buttons are not rendered.
 */
export function TitleBar(): JSX.Element {
  const i18n = useI18n();
  const controls = windowControls();
  const [maximized, setMaximized] = createSignal(false);
  if (controls !== undefined) {
    const refresh = () => {
      controls.isMaximized().then(setMaximized, () => {});
    };
    refresh();
    onCleanup(controls.onResized(refresh));
  }
  return (
    <header class="titlebar" data-tauri-drag-region>
      <div class="titlebar-brand" data-tauri-drag-region>
        <span class="titlebar-mark" aria-hidden="true" />
        <span class="titlebar-name" data-tauri-drag-region>
          {i18n.t("app.name")}
        </span>
      </div>
      <div class="titlebar-drag" data-tauri-drag-region />
      <div class="titlebar-tools">
        <ConnectionStatus />
        <PanelToggle panel="sidebar" />
        <PanelToggle panel="bottom" />
        <PanelToggle panel="right" />
      </div>
      <Show when={controls}>
        {(win) => (
          <div class="titlebar-window">
            <button
              type="button"
              class="titlebar-button"
              aria-label={i18n.t("shell.window.minimize")}
              title={i18n.t("shell.window.minimize")}
              onClick={() => void win().minimize()}
            >
              <Icon name="minus" />
            </button>
            <button
              type="button"
              class="titlebar-button"
              aria-label={maximized() ? i18n.t("shell.window.restore") : i18n.t("shell.window.maximize")}
              title={maximized() ? i18n.t("shell.window.restore") : i18n.t("shell.window.maximize")}
              onClick={() => void win().toggleMaximize()}
            >
              <Icon name={maximized() ? "squares" : "square"} />
            </button>
            <button
              type="button"
              class="titlebar-button titlebar-close"
              aria-label={i18n.t("shell.window.close")}
              title={i18n.t("shell.window.close")}
              onClick={() => void win().close()}
            >
              <Icon name="x" />
            </button>
          </div>
        )}
      </Show>
    </header>
  );
}
