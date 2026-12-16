import { useI18n } from "@disruptive/i18n";
import { SplitPane, TabPanel, Tabs } from "@disruptive/ui";
import { useLocation, useNavigate } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, onCleanup, Show } from "solid-js";

import { ContextEmpty, ContextTab } from "../context/ContextTab.tsx";
import { ThreadNotifications } from "../context/ThreadNotifications.tsx";
import { FilesPanel } from "../files/FilesPanel.tsx";
import { useAde } from "../lib/ade/context.ts";
import { threadIdOfPath } from "../lib/context/state.ts";
import { createFilesHub, FilesHubProvider, fileUrl } from "../lib/files/hub.ts";
import { usePrefs } from "../lib/prefs/context.ts";
import { PANEL_SIZE_KEYS, PANEL_SIZES, panelForShortcut } from "../lib/prefs/layout.ts";
import { useProjects } from "../lib/projects/store.ts";
import { TerminalsProvider } from "../lib/terminal/store.ts";
import { UpdateNotice } from "../settings/about/UpdateNotice.tsx";
import { TerminalPanel } from "../terminal/TerminalPanel.tsx";
import { BotsBanner } from "./BotsBanner.tsx";
import { ConnectionBanner } from "./ConnectionStatus.tsx";
import { PaletteProvider } from "./palette/CommandPalette.tsx";
import { Sidebar, threadIdFromPath } from "./sidebar/Sidebar.tsx";
import { PANEL_IDS, TitleBar } from "./TitleBar.tsx";

/**
 * The right panel (ADR 0003 §Layout): the tabs Contexto e uso and Arquivos. It always opens on
 * Contexto (the tab is not saved). The system notifications of the threads (spec m1/07) live here
 * too: the panel is always mounted.
 */
function RightPanel(): JSX.Element {
  const i18n = useI18n();
  const location = useLocation();
  const threadId = createMemo(() => threadIdOfPath(location.pathname));
  const [tab, setTab] = createSignal("context");
  return (
    <aside id={PANEL_IDS.right} class="panel" aria-labelledby="shell-right-title">
      <h2 id="shell-right-title" class="visually-hidden">
        {i18n.t("shell.rightPanel.label")}
      </h2>
      <Tabs
        class="panel-tabs"
        aria-label={i18n.t("shell.rightPanel.label")}
        value={tab()}
        onChange={setTab}
        items={[
          { value: "context", label: i18n.t("shell.rightPanel.title") },
          { value: "files", label: i18n.t("files.panel.tab") },
        ]}
      >
        <TabPanel value="context" class="panel-tab-body">
          <div class="panel-scroll cx-scroll">
            <Show when={threadId()} keyed fallback={<ContextEmpty />}>
              {(id) => <ContextTab threadId={id} />}
            </Show>
          </div>
        </TabPanel>
        <TabPanel value="files" class="panel-tab-body">
          <FilesPanel />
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

  // The Files tab of every thread (tree, open files) lives here, above the routes, so edits survive
  // going back to the conversation or to another thread.
  const ade = useAde();
  const projects = useProjects();
  const location = useLocation();
  const filesHub = createFilesHub({
    client: ade.client,
    navigate: (request) => navigate(fileUrl(request)),
    activeThreadId: () => threadIdFromPath(location.pathname),
    threads: () => Object.values(projects.state.threads).flat(),
  });

  return (
    <FilesHubProvider hub={filesHub}>
      <TerminalsProvider>
        <PaletteProvider>
          <div class="shell">
            <TitleBar />
            <ConnectionBanner />
            <BotsBanner />
            <UpdateNotice />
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
        </PaletteProvider>
      </TerminalsProvider>
    </FilesHubProvider>
  );
}
