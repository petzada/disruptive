import { useI18n } from "@disruptive/i18n";
import type { JSX } from "@solidjs/web";

/** Placeholder until the shell issue: just the app name, so the build has something to render. */
export function App(): JSX.Element {
  const i18n = useI18n();
  return (
    <main class="app-placeholder">
      <h1>{i18n.t("app.name")}</h1>
    </main>
  );
}
