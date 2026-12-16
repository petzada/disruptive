import { createI18n, I18nProvider, type Locale } from "@disruptive/i18n";
import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { ConversationView } from "../../src/bots/Conversation.tsx";
import { VaultSection } from "../../src/bots/Vault.tsx";
import { createBotsApi } from "../../src/lib/bots/api.ts";
import { createInbox, InboxContext } from "../../src/lib/bots/conversation.ts";
import type { Vault } from "../../src/lib/bots/vault.ts";
import { BOT_TESS } from "./bots-form.tsx";

export function mountVault(vault: Vault) {
  return mount(() => (
    <I18nProvider i18n={createI18n({ locale: "pt-BR" })}>
      <VaultSection vault={vault} />
    </I18nProvider>
  ));
}
export function mountRequest(vault: Vault, locale: Locale) {
  const runId = "run-a",
    conversationId = "dm-a";
  const api = createBotsApi(async (request) => {
    if (request.path.endsWith("/dm")) return { status: 200, body: { conversationId, projectId: "project-a" } };
    if (request.path.startsWith("/runs/"))
      return { status: 200, body: { id: runId, conversationId, sessionId: "session", state: "waiting", lastSeq: 1 } };
    return {
      status: 200,
      body: {
        items: [
          { id: "msg", conversationId, role: "owner", text: "test", runId, createdAt: "2026-12-15T22:45:00.000Z" },
        ],
        nextCursor: null,
      },
    };
  });
  const inbox = createInbox(
    api,
    () => true,
    () => {},
    vault,
  );
  const frame = {
    v: 1,
    eventId: "ev",
    seq: 1,
    type: "key-request.changed",
    at: "2026-12-15T22:51:00.000Z",
    data: { id: "request", runId, state: "pending" },
  };
  inbox.receive(frame);
  const chat = inbox.open(BOT_TESS.id);
  const view = mount(() => (
    <I18nProvider i18n={createI18n({ locale })}>
      <InboxContext value={inbox}>
        <ConversationView bot={BOT_TESS} chat={chat} />
      </InboxContext>
    </I18nProvider>
  ));
  return { ...view, chat, frame, botId: BOT_TESS.id };
}
