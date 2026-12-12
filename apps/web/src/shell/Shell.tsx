import { useI18n } from "@disruptive/i18n";
import { SplitPane } from "@disruptive/ui";
import { useNavigate } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { onCleanup } from "solid-js";

import { usePrefs } from "../lib/prefs/context.ts";
import { PANEL_SIZE_KEYS, PANEL_SIZES, panelForShortcut } from "../lib/prefs/layout.ts";
import { TerminalsProvider } from "../lib/terminal/store.ts";
import { TerminalPanel } from "../terminal/TerminalPanel.tsx";
import { ConnectionBanner } from "./ConnectionStatus.tsx";
import { Sidebar } from "./sidebar/Sidebar.tsx";
import { PANEL_IDS, TitleBar } from "./TitleBar.tsx";

function RightPanel(): JSX.Element {
  const i18n = useI18n();
  return (
    <aside id={PANEL_IDS.right} class="panel" aria-labelledby="shell-right-title">
      <div class="panel-head">
        <h2 id="shell-right-title" class="panel-title">
          {i18n.t("shell.rightPanel.title")}
        </h2>
      </div>
      <div class="panel-scroll">
        <p class="panel-empty">{i18n.t("shell.rightPanel.empty")}</p>
      </div>
    </aside>
  );
}

/** The terminals (spec m1/06): global tabs, so they live here, above the routes. */
function BottomPanel(): JSX.Element {
  return (
    <section id={PANEL_IDS.bottom} class="bottom-panel" aria-labelledby="shell-bottom-title">
      <TerminalPanel headingId="shell-bottom-title" />
    </section>
  );
}

/**
 * Screen 01 layout: title bar, sidebar | (center over bottom panel) | right panel. Every panel is
 * a `SplitPane` that stays mounted when closed (only hidden), so the center never remounts; sizes
 * persist through `SplitPane`'s `storageKey`, and open/closed through the preferences.
 */
export function Shell(props: { readonly children?: JSX.Element }): JSX.Element {
  const i18n = useI18n();
  const prefs = usePrefs();
  const navigate = useNavigate();

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    const panel = panelForShortcut(event);
    if (panel !== undefined) {
      event.preventDefault();
      prefs.togglePanel(panel);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key === ",") {
      event.preventDefault();
      navigate("/settings");
    }
  };
  window.addEventListener("keydown", onKeyDown);
  onCleanup(() => window.removeEventListener("keydown", onKeyDown));

  const resizeLabel = () => i18n.t("ui.splitPane.resize");

  return (
    <TerminalsProvider>
      <div class="shell">
        <TitleBar />
        <ConnectionBanner />
        <div class="shell-body">
          <SplitPane
            class={["shell-split", { "is-collapsed": !prefs.panels.sidebar }]}
            sized="start"
            storageKey={PANEL_SIZE_KEYS.sidebar}
            defaultSize={PANEL_SIZES.sidebar.size}
            min={PANEL_SIZES.sidebar.min}
            max={PANEL_SIZES.sidebar.max}
            label={resizeLabel()}
            start={<Sidebar />}
            end={
              <SplitPane
                class={["shell-split", { "is-collapsed": !prefs.panels.right }]}
                sized="end"
                storageKey={PANEL_SIZE_KEYS.right}
                defaultSize={PANEL_SIZES.right.size}
                min={PANEL_SIZES.right.min}
                max={PANEL_SIZES.right.max}
                label={resizeLabel()}
                start={
                  <SplitPane
                    orientation="vertical"
                    class={["shell-split", { "is-collapsed": !prefs.panels.bottom }]}
                    sized="end"
                    storageKey={PANEL_SIZE_KEYS.bottom}
                    defaultSize={PANEL_SIZES.bottom.size}
                    min={PANEL_SIZES.bottom.min}
                    max={PANEL_SIZES.bottom.max}
                    label={resizeLabel()}
                    start={<main class="main">{props.children}</main>}
                    end={<BottomPanel />}
                  />
                }
                end={<RightPanel />}
              />
            }
          />
        </div>
      </div>
    </TerminalsProvider>
  );
}
