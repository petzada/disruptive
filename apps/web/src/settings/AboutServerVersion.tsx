import { useI18n } from "@disruptive/i18n";
import { Show } from "solid-js";

import { useAde } from "../lib/ade/index.ts";

/**
 * Ajustes › Sobre: version of the ade-server, from `server.info` (provisional, 0.4.3).
 * The shell mounts it in Ajustes › Sobre (0.2.4). Shows nothing until the first answer.
 */
export function AboutServerVersion() {
  const i18n = useI18n();
  const ade = useAde();
  return (
    <Show when={ade.serverInfo()}>
      {(info) => <p>{i18n.t("settings.about.serverVersion", { version: info().version })}</p>}
    </Show>
  );
}
