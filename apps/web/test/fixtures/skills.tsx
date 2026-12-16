import type { BotsApiRequest, BotsApiResponse } from "@disruptive/desktop";
import { createI18n, I18nProvider } from "@disruptive/i18n";
import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { BotSkills } from "../../src/bots/skills/BotSkills.tsx";
import { Skills } from "../../src/bots/skills/SkillsPage.tsx";
import { createBotsApi } from "../../src/lib/bots/api.ts";
import { memoryStore } from "../../src/lib/prefs/storage.ts";
import { createUiMode, UI_MODE_STORAGE_KEY, type UiMode, UiModeProvider } from "../../src/lib/prefs/uiMode.ts";

export type Transport = (request: BotsApiRequest) => Promise<BotsApiResponse>;

/** A tela de Skills com o transporte dado (modo simples por padrão). */
export function mountSkills(transport: Transport, mode: UiMode = "simple") {
  const uiMode = createUiMode({ store: memoryStore({ [UI_MODE_STORAGE_KEY]: mode }) });
  const api = createBotsApi(transport).skills;
  const mounted = mount(() => (
    <I18nProvider i18n={createI18n({ locale: "pt-BR" })}>
      <UiModeProvider controller={uiMode}>
        <Skills api={api} />
      </UiModeProvider>
    </I18nProvider>
  ));
  return { ...mounted, uiMode };
}

/** A seção Skills da tela do bot. */
export function mountBotSkills(botId: string, transport: Transport) {
  const api = createBotsApi(transport).skills;
  return mount(() => (
    <I18nProvider i18n={createI18n({ locale: "pt-BR" })}>
      <BotSkills botId={botId} api={api} />
    </I18nProvider>
  ));
}
