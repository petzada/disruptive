/**
 * Seletor de nível do WhatsApp (peça `.scope` das Configurações, como as decisões por ferramenta da tela 16):
 * Bloqueado, Rascunho e Sozinho, cada um com ícone e texto. O pressionado ganha o fundo da peça `.dec` (neutro,
 * amarelo, verde). Também serve ao padrão para conversas novas, só com Bloqueado e Rascunho (`auto` nunca é padrão).
 *
 * Cada opção é um botão com `aria-pressed`; Tab passa por elas e Enter ou Espaço escolhe.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Icon, type IconName } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { For } from "solid-js";

import type { WhatsAppLevel } from "../../lib/bots/whatsapp.ts";

const LEVEL_ICON: Readonly<Record<WhatsAppLevel, IconName>> = {
  blocked: "ban",
  draft: "file-text",
  auto: "bolt",
};

export interface LevelPickerProps {
  readonly levels: readonly WhatsAppLevel[];
  readonly value: WhatsAppLevel;
  /** Nome acessível do grupo ("Nível de Tess em Loja"). */
  readonly label: string;
  /** Um pedido em andamento trava o grupo. */
  readonly busy: boolean;
  readonly disabled?: boolean | undefined;
  readonly onPick: (level: WhatsAppLevel) => void;
}

export function LevelPicker(props: LevelPickerProps): JSX.Element {
  const i18n = useI18n();
  return (
    <fieldset class="scope wa-level" aria-label={props.label} aria-busy={props.busy ? "true" : "false"}>
      <For each={props.levels}>
        {(level) => (
          <button
            type="button"
            data-level={level}
            aria-pressed={props.value === level ? "true" : "false"}
            aria-disabled={props.busy || props.disabled === true ? "true" : undefined}
            onClick={() => {
              // `aria-disabled` em vez de `disabled`: o foco fica no botão enquanto o pedido anda.
              if (props.busy || props.disabled === true || props.value === level) return;
              props.onPick(level);
            }}
          >
            <Icon name={LEVEL_ICON[level]} />
            {i18n.t(`whatsapp.level.${level}` as TranslationKey)}
          </button>
        )}
      </For>
    </fieldset>
  );
}
