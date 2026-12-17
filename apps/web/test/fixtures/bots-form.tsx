import { createI18n, I18nProvider } from "@disruptive/i18n";
import { createComponent } from "solid-js";

import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { BotDmHead, type BotDmHeadProps } from "../../src/bots/BotDmHead.tsx";
import { BotForm, type BotFormProps } from "../../src/bots/BotForm.tsx";
import {
  type Bot,
  BotRosterContext,
  type BotRosterController,
  type BotRosterOptions,
  createBotRosterController,
} from "../../src/lib/bots/index.ts";
import { memoryStore } from "../../src/lib/prefs/storage.ts";
import { createUiMode, UI_MODE_STORAGE_KEY, type UiMode, UiModeProvider } from "../../src/lib/prefs/uiMode.ts";
import { BotsSection, type BotsSectionProps } from "../../src/shell/sidebar/BotsSection.tsx";

export const BOT_TESS: Bot = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Tess · QA",
  face: { color: "teal", accessory: "dish" },
  description: "Revisa testes e caça bugs no carrinho",
  instructions: "Sempre reproduza falhas antes de abrir bug.",
  brain: { kind: "claude", model: "claude-sonnet-5-5" },
  status: "idle",
};

export const BOT_DEPLOY: Bot = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Deploy",
  face: { color: "sky", accessory: "prop" },
  description: "Sobe e acompanha versões",
  instructions: "",
  brain: { kind: "claude", model: "claude-sonnet-5-5" },
  status: "failed",
};

export function mountBotsSection(
  options: BotRosterOptions,
  sectionProps: Omit<BotsSectionProps, "roster"> = {},
  locale: "pt-BR" | "en" = "pt-BR",
) {
  const i18n = createI18n({ locale });
  let roster: BotRosterController | undefined;
  const mounted = mount(() => {
    const created = createBotRosterController(options);
    roster = created;
    return (
      <I18nProvider i18n={i18n}>
        {createComponent(BotRosterContext, {
          value: created,
          get children() {
            return <BotsSection {...sectionProps} />;
          },
        })}
      </I18nProvider>
    );
  });
  if (roster === undefined) throw new Error("roster not created");
  return { ...mounted, roster };
}

/** O formulário com o modo dado (Avançado por padrão: mostra todos os campos). */
export function mountBotForm(props: BotFormProps, locale: "pt-BR" | "en" = "pt-BR", mode: UiMode = "advanced") {
  const i18n = createI18n({ locale });
  const store = memoryStore({ [UI_MODE_STORAGE_KEY]: mode });
  const uiMode = createUiMode({ store });
  const mounted = mount(() => (
    <I18nProvider i18n={i18n}>
      <UiModeProvider controller={uiMode}>
        <BotForm {...props} />
      </UiModeProvider>
    </I18nProvider>
  ));
  return { ...mounted, uiMode, store };
}

/** O cabeçalho da DM de um bot, com o aviso de modelo aposentado (issue #348). */
export function mountBotDmHead(props: BotDmHeadProps, locale: "pt-BR" | "en" = "pt-BR") {
  const i18n = createI18n({ locale });
  const uiMode = createUiMode({ store: memoryStore({ [UI_MODE_STORAGE_KEY]: "advanced" }) });
  return mount(() => (
    <I18nProvider i18n={i18n}>
      <UiModeProvider controller={uiMode}>
        <BotDmHead {...props} />
      </UiModeProvider>
    </I18nProvider>
  ));
}
