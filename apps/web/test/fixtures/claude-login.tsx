import { I18nProvider } from "@disruptive/i18n";
import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { ClaudeLoginPanel } from "../../src/bots/ClaudeLogin.tsx";
import { ConversationView } from "../../src/bots/Conversation.tsx";
import type { ClaudeLoginApi } from "../../src/lib/bots/claude-login.ts";
import { type Conversation, type createInbox, InboxContext } from "../../src/lib/bots/conversation.ts";
import { BOT_TESS } from "./bots-form.tsx";

export function mountPanel(api: ClaudeLoginApi | undefined, onSignedIn?: () => void) {
  return mount(() => (
    <I18nProvider locale="pt-BR">
      <ClaudeLoginPanel
        variant="settings"
        botId={BOT_TESS.id}
        botName={BOT_TESS.name}
        api={api}
        {...(onSignedIn ? { onSignedIn } : {})}
      />
    </I18nProvider>
  ));
}

export function mountDm(inbox: ReturnType<typeof createInbox>, chat: Conversation) {
  return mount(() => (
    <I18nProvider locale="pt-BR">
      <InboxContext value={inbox}>
        <ConversationView bot={BOT_TESS} chat={chat} />
      </InboxContext>
    </I18nProvider>
  ));
}
