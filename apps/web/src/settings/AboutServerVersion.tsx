import { useI18n } from "@disruptive/i18n";
import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";

import { useAde } from "../lib/ade/index.ts";
import { SetRow } from "./parts.tsx";

/**
 * Ajustes › Sobre: version of the ade-server, from `server.info` (provisional, 0.4.3). Until the
 * first answer (or without a server, in the browser without `VITE_ADE_URL`) it says it is waiting.
 */
export function AboutServerVersion(): JSX.Element {
  const i18n = useI18n();
  const ade = useAde();
  return (
    <SetRow
      title={i18n.t("settings.about.server")}
      caption={
        <Show when={ade.serverInfo()} fallback={i18n.t("settings.about.serverPending")}>
          {(info) => i18n.t("settings.about.serverVersion", { version: info().version })}
        </Show>
      }
    />
  );
}
