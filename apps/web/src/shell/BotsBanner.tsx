import { useI18n } from "@disruptive/i18n";
import { Button, Icon, IconButton } from "@disruptive/ui";
import { useLocation, useNavigate } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Show } from "solid-js";

import { useBots } from "../lib/bots/index.ts";
import { settingsPath } from "../settings/sections.ts";

/**
 * Strip at the top when the VPS revoked this computer (#160). The ADE keeps working; "Conectar de novo"
 * opens the connection screen (Ajustes › Dispositivos), which is where the strip is not needed.
 */
export function BotsBanner(): JSX.Element {
  const i18n = useI18n();
  const bots = useBots();
  const location = useLocation();
  const navigate = useNavigate();
  const [dismissed, setDismissed] = createSignal(false);
  const show = createMemo(
    () =>
      bots?.state.revoked === true &&
      bots.state.status === "unpaired" &&
      !dismissed() &&
      location.pathname !== settingsPath("devices"),
  );
  return (
    <Show when={show()}>
      <div class="banner warn" role="status">
        <Icon name="plug-x" />
        <span>
          <b>{i18n.t("bots.revoked.title")}</b> {i18n.t("bots.revoked.body")}
        </span>
        <span class="banner-spacer" />
        <Button size="sm" variant="secondary" onClick={() => navigate(settingsPath("devices"))}>
          {i18n.t("bots.revoked.reconnect")}
        </Button>
        <IconButton size="sm" icon="x" label={i18n.t("bots.revoked.dismiss")} onClick={() => setDismissed(true)} />
      </div>
    </Show>
  );
}
