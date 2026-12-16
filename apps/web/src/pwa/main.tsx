import "@disruptive/tokens/tokens.css";
import "@disruptive/tokens/fonts.css";
import "@disruptive/ui/styles.css";
import "../thread/thread.css";
import "../bots/bots.css";
import "./pwa.css";
import { createI18n, detectLocale, I18nProvider } from "@disruptive/i18n";
import { render } from "@solidjs/web";
import { applyTheme } from "../lib/prefs/theme.ts";
import { createUiMode, UiModeProvider } from "../lib/prefs/uiMode.ts";
import { Pwa } from "./Pwa.tsx";
import { registerWorker } from "./worker.ts";

const root = document.getElementById("root");
if (!root) throw new Error("#root");
const media = matchMedia("(prefers-color-scheme: dark)");
const theme = () => applyTheme(document.documentElement, media.matches ? "dark" : "light");
theme();
media.addEventListener("change", theme);
const i18n = createI18n({ locale: detectLocale(navigator.languages) });
document.documentElement.lang = i18n.locale();
if (import.meta.env.PROD && "serviceWorker" in navigator)
  void registerWorker(navigator.serviceWorker).catch(() => undefined);
render(
  () => (
    <I18nProvider i18n={i18n}>
      {/* Modo simples/Avançado: no PWA, só o localStorage (spec M3-08 [3.8.3]). */}
      <UiModeProvider controller={createUiMode()}>
        <Pwa />
      </UiModeProvider>
    </I18nProvider>
  ),
  root,
);
