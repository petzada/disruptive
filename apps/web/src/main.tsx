import "@disruptive/tokens/tokens.css";
import "@disruptive/tokens/fonts.css";
import "@disruptive/ui/styles.css";
import { I18nProvider } from "@disruptive/i18n";
import { render } from "@solidjs/web";
import { App } from "./App.tsx";

const root = document.getElementById("root");
if (root === null) throw new Error("#root is missing from index.html");

// The gallery (#/dev/gallery) only exists in dev: `import.meta.env.DEV` is false in the build,
// so the import is dropped and the gallery never reaches apps/web/dist.
if (import.meta.env.DEV && location.hash.startsWith("#/dev/gallery")) {
  void import("./dev/gallery.tsx").then((gallery) => gallery.mount(root));
} else {
  render(
    () => (
      <I18nProvider>
        <App />
      </I18nProvider>
    ),
    root,
  );
}
