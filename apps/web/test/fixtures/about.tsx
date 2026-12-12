import type { ServerInfo } from "@disruptive/contracts";
import { createI18n, I18nProvider } from "@disruptive/i18n";
import { createComponent } from "solid-js";

import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { AdeContext } from "../../src/lib/ade/context.ts";
import { UpdaterContext, type UpdaterController } from "../../src/lib/updater/index.ts";
import { AboutSection } from "../../src/settings/AboutSection.tsx";
import { createLegalDocs, LegalDocDialog } from "../../src/settings/about/LegalDocDialog.tsx";
import type { LegalDoc } from "../../src/settings/about/legal.ts";
import { UpdateNoticeView } from "../../src/settings/about/UpdateNotice.tsx";

const fakeAde = (info: ServerInfo | undefined) => ({
  client: undefined,
  state: () => "unavailable" as const,
  serverInfo: () => info,
  failure: () => undefined,
  retry: () => undefined,
});

/** Ajustes › Sobre with a server at 0.4.3, the app at 0.4.2 and the given updater. */
export function mountAbout(
  updater: UpdaterController,
  options: {
    readonly locale?: "pt-BR" | "en";
    readonly loadDoc?: ((doc: LegalDoc) => Promise<string>) | undefined;
  } = {},
) {
  const i18n = createI18n({ locale: options.locale ?? "pt-BR" });
  return mount(() => (
    <I18nProvider i18n={i18n}>
      {createComponent(AdeContext, {
        value: fakeAde({ version: "0.4.3", dataDir: "C:\\dados", platform: "win32" }),
        get children() {
          return createComponent(UpdaterContext, {
            value: updater,
            get children() {
              return <AboutSection appVersion={async () => "0.4.2"} loadDoc={options.loadDoc} />;
            },
          });
        },
      })}
    </I18nProvider>
  ));
}

/** The shell's update notice, with `running()` turns running. */
export function mountNotice(updater: UpdaterController, running: () => number) {
  const i18n = createI18n({ locale: "pt-BR" });
  return mount(() => (
    <I18nProvider i18n={i18n}>
      {createComponent(UpdaterContext, {
        value: updater,
        get children() {
          return <UpdateNoticeView running={running} />;
        },
      })}
    </I18nProvider>
  ));
}

/** The notice with no `UpdaterContext` above it, as in the app: it uses the app's controller. */
export function mountNoticeWithoutProvider() {
  const i18n = createI18n({ locale: "pt-BR" });
  return mount(() => (
    <I18nProvider i18n={i18n}>
      <UpdateNoticeView running={() => 0} />
    </I18nProvider>
  ));
}

/** Only the license texts: two buttons and the dialog, as in Ajustes › Sobre. */
export function mountLegalDocs(load: (doc: LegalDoc) => Promise<string>) {
  const i18n = createI18n({ locale: "pt-BR" });
  return mount(() => {
    const docs = createLegalDocs(load);
    return (
      <I18nProvider i18n={i18n}>
        <button type="button" class="open-notices" onClick={() => docs.open("notices")}>
          notices
        </button>
        <button type="button" class="open-license" onClick={() => docs.open("license")}>
          license
        </button>
        <LegalDocDialog open={docs.current()} onClose={() => docs.close()} />
      </I18nProvider>
    );
  });
}
