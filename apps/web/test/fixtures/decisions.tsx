import type { Bot } from "@disruptive/contracts";
import { createI18n, I18nProvider, type Locale } from "@disruptive/i18n";
import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { ConversationView } from "../../src/bots/Conversation.tsx";
import { DecisionsPage } from "../../src/bots/DecisionsPage.tsx";
import { type Conversation, type createInbox, InboxContext } from "../../src/lib/bots/conversation.ts";
import { type DecisionsController, DecisionsProvider, OpenDecisionsContext } from "../../src/lib/bots/decisions.ts";
import type { AdePending } from "../../src/lib/thread/pending.ts";
import { BOT_DEPLOY, BOT_TESS } from "./bots-form.tsx";

type Inbox = ReturnType<typeof createInbox>;

export function mountDecisions(
  decisions: DecisionsController,
  options: {
    readonly ade?: AdePending;
    readonly pwa?: boolean;
    readonly locale?: Locale;
    readonly inbox?: Inbox;
    readonly bots?: readonly Bot[];
    readonly now?: () => number;
  } = {},
) {
  const i18n = createI18n({ locale: options.locale ?? "pt-BR" });
  return mount(() => (
    <I18nProvider i18n={i18n}>
      <InboxContext value={options.inbox ?? null}>
        <DecisionsPage
          decisions={decisions}
          ade={options.ade}
          pwa={options.pwa}
          bots={options.bots ?? [BOT_TESS, BOT_DEPLOY]}
          now={options.now}
          onOpenBot={() => {}}
          onOpenThread={() => {}}
        />
      </InboxContext>
    </I18nProvider>
  ));
}

/** The DM of `bot` with the Decisões store and an opener of the screen. */
export function mountDmWithDecisions(
  chat: Conversation,
  decisions: DecisionsController,
  open: () => void,
  inbox?: Inbox,
) {
  const i18n = createI18n({ locale: "pt-BR" });
  return mount(() => (
    <I18nProvider i18n={i18n}>
      <InboxContext value={inbox ?? null}>
        <DecisionsProvider controller={decisions}>
          <OpenDecisionsContext value={open}>
            <ConversationView bot={BOT_TESS} chat={chat} />
          </OpenDecisionsContext>
        </DecisionsProvider>
      </InboxContext>
    </I18nProvider>
  ));
}
