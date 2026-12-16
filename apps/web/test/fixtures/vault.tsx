import { createI18n, I18nProvider, type Locale } from "@disruptive/i18n";
import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { ConversationView } from "../../src/bots/Conversation.tsx";
import { createBotsApi } from "../../src/lib/bots/api.ts";
import { createInbox, InboxContext } from "../../src/lib/bots/conversation.ts";
import { BotProjectsProvider, createBotProjectsController } from "../../src/lib/bots/projects.ts";
import { BotRosterProvider, createBotRosterController } from "../../src/lib/bots/roster.ts";
import type { Vault } from "../../src/lib/bots/vault.ts";
import { DesktopVault } from "../../src/settings/KeysSection.tsx";
import { BOT_DEPLOY, BOT_TESS } from "./bots-form.tsx";

/** A bot project of the VPS: the vault grants access to these, never to ADE projects (spec M3-04). */
export const checkout = {
  id: "33333333-3333-4333-8333-333333333333",
  name: "Loja Checkout",
  description: "",
  context: "",
  personal: false,
  botIds: [BOT_TESS.id],
  repos: [],
  updatedAt: "2026-12-15T10:00:00.000Z",
};
export const personal = { ...checkout, id: "55555555-5555-4555-8555-555555555555", name: "Pessoal", personal: true };
function VaultFixture(props: { vault: Vault }) {
  const roster = createBotRosterController({ api: undefined, initialItems: [BOT_TESS, BOT_DEPLOY] });
  const projects = createBotProjectsController({ api: undefined, initialItems: [checkout, personal] });
  return (
    <BotRosterProvider controller={roster}>
      <BotProjectsProvider controller={projects}>
        <DesktopVault vault={props.vault} />
      </BotProjectsProvider>
    </BotRosterProvider>
  );
}
export function mountVault(vault: Vault) {
  return mount(() => (
    <I18nProvider i18n={createI18n({ locale: "pt-BR" })}>
      <VaultFixture vault={vault} />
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
