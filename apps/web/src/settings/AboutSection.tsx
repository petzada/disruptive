/**
 * Ajustes › Sobre (spec m1/08 §Sobre): version of the app with "Procurar atualizações", version of the
 * ade-server, the AGPL-3.0 with the link to the source code, the third-party notices and the
 * attribution required by AGPL §7(b), which shows here and nowhere else.
 */
import { useI18n } from "@disruptive/i18n";
import { Button, Icon } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { onCleanup } from "solid-js";

import { AboutServerVersion } from "./AboutServerVersion.tsx";
import { REQUIRED_ATTRIBUTION } from "./about/attribution.ts";
import { createLegalDocs, LegalDocDialog } from "./about/LegalDocDialog.tsx";
import { type LegalDoc, LICENSE_ID, LICENSE_URL, SOURCE_URL } from "./about/legal.ts";
import { UpdateRow } from "./about/UpdateRow.tsx";
import { SetRow, SetSection } from "./parts.tsx";
import "./about/about.css";

export interface AboutSectionProps {
  /** Where the license texts come from (tests). Default: the files bundled with the app. */
  readonly loadDoc?: ((doc: LegalDoc) => Promise<string>) | undefined;
  /** Version of the app (tests). Default: the desktop shell's, or the package's in the browser. */
  readonly appVersion?: (() => Promise<string>) | undefined;
}

function ExternalLink(props: { readonly href: string; readonly children: JSX.Element }): JSX.Element {
  const i18n = useI18n();
  return (
    <a class="about-link" href={props.href} target="_blank" rel="noreferrer noopener">
      {props.children}
      <Icon name="external-link" />
      <span class="visually-hidden">{i18n.t("settings.about.newWindow")}</span>
    </a>
  );
}

export function AboutSection(props: AboutSectionProps = {}): JSX.Element {
  const i18n = useI18n();
  const docs = createLegalDocs(props.loadDoc);
  // Esc with a text open closes only the text: Ajustes also closes on Esc (window listener), so this
  // one runs first, in the capture phase, and stops the key there.
  const onEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || docs.current() === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    docs.close();
  };
  window.addEventListener("keydown", onEscape, true);
  onCleanup(() => window.removeEventListener("keydown", onEscape, true));
  return (
    <>
      <h1 class="set-title">{i18n.t("settings.about.title")}</h1>
      <SetSection title={i18n.t("settings.about.versionSection")}>
        <UpdateRow version={props.appVersion} />
        <AboutServerVersion />
      </SetSection>
      <SetSection title={i18n.t("settings.about.legalSection")}>
        <SetRow
          title={`${i18n.t("settings.about.license")}: ${LICENSE_ID}`}
          caption={i18n.t("settings.about.licenseCaption")}
        >
          <div class="about-actions">
            <Button size="sm" variant="ghost" icon="file-text" onClick={() => docs.open("license")}>
              {i18n.t("settings.about.licenseView")}
            </Button>
            <ExternalLink href={LICENSE_URL}>{i18n.t("settings.about.licenseOnline")}</ExternalLink>
          </div>
        </SetRow>
        <SetRow title={i18n.t("settings.about.source")} caption={i18n.t("settings.about.sourceCaption")}>
          <ExternalLink href={SOURCE_URL}>{i18n.t("settings.about.sourceOpen")}</ExternalLink>
        </SetRow>
        <SetRow title={i18n.t("settings.about.notices")} caption={i18n.t("settings.about.noticesCaption")}>
          <Button size="sm" variant="ghost" icon="file-text" onClick={() => docs.open("notices")}>
            {i18n.t("settings.about.noticesView")}
          </Button>
        </SetRow>
      </SetSection>
      <p class="set-attribution about-attribution">{REQUIRED_ATTRIBUTION}</p>
      <LegalDocDialog open={docs.current()} onClose={() => docs.close()} />
    </>
  );
}
