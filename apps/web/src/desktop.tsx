import "@disruptive/tokens/tokens.css";
import "@disruptive/tokens/fonts.css";
import "@disruptive/ui/styles.css";
import "./shell/shell.css";
import "./shell/sidebar/sidebar.css";
import "./shell/palette/palette.css";
import "./shell/sidebar/add/add.css";
import "./thread/thread.css";
import "./issues/issues.css";
import "./bots/bots.css";
import { createI18n, I18nProvider } from "@disruptive/i18n";
import { type JSX, render } from "@solidjs/web";

import { App } from "./App.tsx";
import { AdeProvider, useAde } from "./lib/ade/index.ts";
import { BotsProvider } from "./lib/bots/index.ts";
import { applyInitialTheme, createPrefs, initialLocale, PrefsProvider } from "./lib/prefs/context.ts";
import { adeUiModeRemote, createUiMode, UiModeProvider } from "./lib/prefs/uiMode.ts";
import { ProjectsProvider } from "./lib/projects/store.ts";
import { AdePendingProvider } from "./lib/thread/pending-provider.ts";

/** Modo simples/Avançado: `localStorage` já na primeira tela e, com o ade-server de pé, os ajustes dele. */
function DesktopUiMode(props: { readonly children?: JSX.Element }): JSX.Element {
  const ade = useAde();
  const client = ade.client;
  const controller = createUiMode({ remote: client === undefined ? undefined : adeUiModeRemote(client) });
  return (
    <UiModeProvider controller={controller} connection={ade.state}>
      {props.children}
    </UiModeProvider>
  );
}

const root = document.getElementById("root");
if (root === null) throw new Error("#root is missing from index.html");

// The gallery (#/dev/gallery) only exists in dev: `import.meta.env.DEV` is false in the build,
// so the import is dropped and the gallery never reaches apps/web/dist. Same for the timeline
// states page (#/dev/timeline) and the Context tab states (#/dev/context).
if (import.meta.env.DEV && location.hash.startsWith("#/dev/gallery")) {
  void import("./dev/gallery.tsx").then((gallery) => gallery.mount(root));
} else if (import.meta.env.DEV && location.hash.startsWith("#/dev/timeline")) {
  void import("./dev/timeline.tsx").then((page) => page.mount(root));
} else if (import.meta.env.DEV && location.hash.startsWith("#/dev/context")) {
  void import("./dev/context.tsx").then((page) => page.mount(root));
} else if (import.meta.env.DEV && location.hash.startsWith("#/dev/history")) {
  void import("./dev/history.tsx").then((page) => page.mount(root));
} else if (import.meta.env.DEV && location.hash.startsWith("#/dev/bots")) {
  void import("./dev/bots.tsx").then((page) => page.mount(root));
} else {
  // Before the first render, so the page never shows the wrong theme or language.
  applyInitialTheme();
  const i18n = createI18n({ locale: initialLocale() });
  document.documentElement.lang = i18n.locale();
  const prefs = createPrefs(i18n);
  render(
    () => (
      <I18nProvider i18n={i18n}>
        <PrefsProvider prefs={prefs} i18n={i18n}>
          <AdeProvider>
            <DesktopUiMode>
              <BotsProvider>
                <ProjectsProvider>
                  <AdePendingProvider>
                    <App />
                  </AdePendingProvider>
                </ProjectsProvider>
              </BotsProvider>
            </DesktopUiMode>
          </AdeProvider>
        </PrefsProvider>
      </I18nProvider>
    ),
    root,
  );
}
