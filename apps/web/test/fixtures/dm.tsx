import { createI18n, I18nProvider } from "@disruptive/i18n";
import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { ConversationView } from "../../src/bots/Conversation.tsx";
import { dmCases, galleryConversation } from "../../src/dev/dm.ts";
import type { Conversation } from "../../src/lib/bots/conversation.ts";
import { BOT_TESS } from "./bots-form.tsx";

export { dmCases };
export function mountChat(chat: Conversation) {
  return mount(() => (
    <I18nProvider locale="pt-BR">
      <ConversationView bot={BOT_TESS} chat={chat} />
    </I18nProvider>
  ));
}
export function mountCase(key: (typeof dmCases)[number], theme: "light" | "dark") {
  const i18n = createI18n({ locale: "pt-BR" });
  const chat = galleryConversation(key, i18n);
  return mount(() => (
    <I18nProvider i18n={i18n}>
      <div data-theme={theme}>
        <ConversationView bot={BOT_TESS} chat={chat} />
      </div>
    </I18nProvider>
  ));
}
