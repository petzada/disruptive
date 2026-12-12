/** Ajustes › Sobre: version of the ade-server and the required attribution (the updater is 1.8.3). */
import { useI18n } from "@disruptive/i18n";
import type { JSX } from "@solidjs/web";

import { AboutServerVersion } from "./AboutServerVersion.tsx";

export function AboutSection(): JSX.Element {
  const i18n = useI18n();
  return (
    <>
      <h1 class="set-title">{i18n.t("settings.about.title")}</h1>
      <div class="set-about">
        <AboutServerVersion />
        <p class="set-attribution">{i18n.t("settings.about.attribution")}</p>
      </div>
    </>
  );
}
