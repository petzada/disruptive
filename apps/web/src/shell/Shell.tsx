import { useI18n } from "@disruptive/i18n";
import { SplitPane, TabPanel, Tabs } from "@disruptive/ui";
import { useLocation, useNavigate } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, onCleanup, Show } from "solid-js";

import { ContextEmpty, ContextTab } from "../context/ContextTab.tsx";
import { ThreadNotifications } from "../context/ThreadNotifications.tsx";
import { threadIdOfPath } from "../lib/context/state.ts";
import { usePrefs } from "../lib/prefs/context.ts";
import { PANEL_SIZE_KEYS, PANEL_SIZES, panelForShortcut } from "../lib/prefs/layout.ts";
import { TerminalsProvider } from "../lib/terminal/store.ts";
import { TerminalPanel } from "../terminal/TerminalPanel.tsx";
import { ConnectionBanner } from "./ConnectionStatus.tsx";
import { Sidebar } from "./sidebar/Sidebar.tsx";
import { PANEL_IDS, TitleBar } from "./TitleBar.tsx";

/**
 * The right panel: tabs about the open thread (spec m1/03 §Painel direito). It always opens on
 * Contexto (screen 01, decided on approval). Outside a thread the tab says what it will show. The
 * system notifications of the threads (spec m1/07) live here too: the panel is always mounted.
 */
function RightPanel(): JSX.Element {
  const i18n = useI18n();
  const location = useLocation();
  const threadId = createMemo(() => threadIdOfPath(location.pathname));
  const [tab, setTab] = createSignal("context");
  return (
    <aside id={PANEL_IDS.right} class="panel" aria-label={i18n.t("shell.panels.right")}>
      <Tabs
        class="right-tabs"
        aria-label={i18n.t("shell.rightPanel.tabs")}
        value={tab()}
        onChange={setTab}
        items={[{ value: "context", label: i18n.t("context.tab") }]}
      >
        <TabPanel value="context">
          <Show when={threadId()} keyed fallback={<ContextEmpty />}>
            {(id) => <ContextTab threadId={id} />}
          </Show>
        </TabPanel>
      </Tabs>
      <ThreadNotifications />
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
