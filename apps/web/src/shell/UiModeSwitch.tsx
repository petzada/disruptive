/**
 * Escolha do modo simples ou Avançado (spec M3-08 [3.8.3]): o segmentado de Ajustes (`.scope`), com o rótulo
 * para leitores de tela. Fica em Ajustes › Geral e no topo das telas de bots, rotinas, projetos e Ferramentas.
 */
import { useI18n } from "@disruptive/i18n";
import type { JSX } from "@solidjs/web";
import { createUniqueId, Show } from "solid-js";

import { useUiMode } from "../lib/prefs/uiMode.ts";
import { Scope } from "../settings/parts.tsx";

export function UiModeSwitch(props: {
  /** Id de um rótulo visível que já existe (a linha de Ajustes). Sem ele, o rótulo fica só para leitores de tela. */
  readonly labelledBy?: string;
}): JSX.Element {
  const i18n = useI18n();
  const uiMode = useUiMode();
  const ownId = `ui-mode-${createUniqueId()}`;
  return (
    <div class="ui-mode-switch" data-ui-mode={uiMode.mode()}>
      <Show when={props.labelledBy === undefined}>
        <span id={ownId} class="visually-hidden">
          {i18n.t("uiMode.label")}
        </span>
      </Show>
      <Scope
        labelledBy={props.labelledBy ?? ownId}
        options={[
          { value: "simple", label: i18n.t("uiMode.simple") },
          { value: "advanced", label: i18n.t("uiMode.advanced") },
        ]}
        value={uiMode.mode()}
        onChange={(mode) => uiMode.setMode(mode)}
      />
    </div>
  );
}

/** Uma linha discreta dizendo o que o modo simples escondeu nesta tela. */
export function SimpleModeHint(props: { readonly text: string }): JSX.Element {
  const uiMode = useUiMode();
  return (
    <Show when={!uiMode.advanced()}>
      <p class="cap ui-mode-hint">{props.text}</p>
    </Show>
  );
}
