/**
 * O estado de um conector em palavras e ícone (peça `.bst` da tela 16): conectando, conectado, token venceu, erro e
 * desligado. A cor nunca é o único sinal: o texto diz o estado.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Icon, type IconName } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";

import { type Connector, type ConnectorView, connectorView } from "../../lib/bots/connectors.ts";

const ICON: Readonly<Record<ConnectorView, IconName>> = {
  connecting: "clock-hour-4",
  ok: "circle-check",
  expired: "alert-circle",
  error: "alert-circle",
  disabled: "circle-dashed",
};

const TONE: Readonly<Record<ConnectorView, string>> = {
  connecting: "wait",
  ok: "ok",
  expired: "err",
  error: "err",
  disabled: "off",
};

export function ConnectorStateLabel(props: { readonly connector: Pick<Connector, "state"> }): JSX.Element {
  const i18n = useI18n();
  const view = () => connectorView(props.connector.state);
  return (
    <span class={["cn-state", TONE[view()]]} data-state={view()}>
      <Icon name={ICON[view()]} />
      {i18n.t(`connectors.state.${view()}` as TranslationKey)}
    </span>
  );
}
