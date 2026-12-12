import { useI18n } from "@disruptive/i18n";
import { Button, Icon } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, Show } from "solid-js";

import { useAde } from "../lib/ade/index.ts";

type Tone = "ok" | "busy" | "error" | "off";

/**
 * Discreet connection indicator for the title bar: a dot in the state's color, with the state as
 * its accessible name and hover hint. Announced politely when it changes.
 */
export function ConnectionStatus(): JSX.Element {
  const i18n = useI18n();
  const ade = useAde();
  const tone = createMemo((): Tone => {
    if (ade.failure() !== undefined) return "error";
    switch (ade.state()) {
      case "open":
        return "ok";
      case "connecting":
      case "reconnecting":
        return "busy";
      case "closed":
        return "error";
      case "unavailable":
        return "off";
    }
  });
  const label = () => i18n.t("shell.connection.label", { state: i18n.t(`shell.connection.${ade.state()}`) });
  return (
    <span class="connection" data-tone={tone()} role="status" aria-label={label()} title={label()}>
      <span class="connection-dot" aria-hidden="true" />
    </span>
  );
}

/**
 * Banner at the top when the local server gave up (sidecar `ade-failed`, screen 01 "servidor caiu").
 * "Tentar de novo" clears the error and dials `ade_connection` again with the backoff reset.
 */
export function ConnectionBanner(): JSX.Element {
  const i18n = useI18n();
  const ade = useAde();
  return (
    <Show when={ade.failure()}>
      {(reason) => (
        <div class="banner danger" role="alert">
          <Icon name="alert-triangle" />
          <span>
            <b>{i18n.t("shell.connection.failed")}</b> {i18n.t("shell.connection.reason", { reason: reason() })}
          </span>
          <span class="banner-spacer" />
          <Button size="sm" variant="secondary" icon="refresh" onClick={() => ade.retry()}>
            {i18n.t("shell.connection.retry")}
          </Button>
        </div>
      )}
    </Show>
  );
}
