/**
 * The license or the third-party notices, read inside the app: the bundled text, shown as plain text
 * (never as HTML), in a scrollable box that takes the keyboard focus for scrolling.
 */
import { useI18n } from "@disruptive/i18n";
import { Button, Dialog, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createSignal, Match, onCleanup, Switch } from "solid-js";

import { type LegalDoc, loadLegalDoc } from "./legal.ts";

export type OpenDoc =
  | { readonly doc: LegalDoc; readonly kind: "loading" }
  | { readonly doc: LegalDoc; readonly kind: "ready"; readonly text: string }
  | { readonly doc: LegalDoc; readonly kind: "failed" };

/**
 * The open document and how to open one. The text loads on open; a late answer for another doc is
 * dropped. Call it inside a component: Esc with a text open closes only the text (Ajustes also closes
 * on Esc, from a window listener), so this one runs first, in the capture phase, and stops the key.
 */
export function createLegalDocs(load: (doc: LegalDoc) => Promise<string> = loadLegalDoc) {
  const [current, setCurrent] = createSignal<OpenDoc | undefined>(undefined);
  let token = 0;
  const close = () => {
    token++;
    setCurrent(undefined);
  };
  const onEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || current() === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  window.addEventListener("keydown", onEscape, true);
  onCleanup(() => window.removeEventListener("keydown", onEscape, true));
  return {
    current,
    close,
    open(doc: LegalDoc) {
      const mine = ++token;
      setCurrent({ doc, kind: "loading" });
      load(doc).then(
        (text) => {
          if (mine === token) setCurrent({ doc, kind: "ready", text });
        },
        () => {
          if (mine === token) setCurrent({ doc, kind: "failed" });
        },
      );
    },
  };
}

export function LegalDocDialog(props: {
  readonly open: OpenDoc | undefined;
  readonly onClose: () => void;
}): JSX.Element {
  const i18n = useI18n();
  const title = () =>
    props.open?.doc === "notices" ? i18n.t("settings.about.notices") : i18n.t("settings.about.license");
  return (
    <Dialog
      class="about-doc-dialog"
      open={props.open !== undefined}
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
      title={title()}
      actions={
        <Button size="sm" variant="secondary" onClick={() => props.onClose()}>
          {i18n.t("settings.about.close")}
        </Button>
      }
    >
      <Switch>
        <Match when={props.open?.kind === "loading"}>
          <p class="about-doc-state">
            <Spinner label={i18n.t("settings.about.docLoading")} />
          </p>
        </Match>
        <Match when={props.open?.kind === "failed"}>
          <p class="about-doc-state about-danger">{i18n.t("settings.about.docFailed")}</p>
        </Match>
        <Match when={props.open?.kind === "ready" ? props.open.text : undefined}>
          {(text) => (
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region needs focus to scroll by keyboard.
            <section class="about-doc" tabindex="0" aria-label={title()}>
              <pre>{text()}</pre>
            </section>
          )}
        </Match>
      </Switch>
    </Dialog>
  );
}
