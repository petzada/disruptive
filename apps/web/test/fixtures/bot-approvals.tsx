import type { Bot, BotApprovalCard } from "@disruptive/contracts";
import { createI18n, I18nProvider, type Locale } from "@disruptive/i18n";
import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { ApprovalsPage } from "../../src/bots/ApprovalsPage.tsx";
import { ConversationView } from "../../src/bots/Conversation.tsx";
import { type BotApprovalsController, BotApprovalsProvider } from "../../src/lib/bots/approvals.ts";
import type { Conversation } from "../../src/lib/bots/conversation.ts";
import { BOT_DEPLOY, BOT_TESS } from "./bots-form.tsx";

export { BOT_DEPLOY, BOT_TESS };

export function sampleApproval(overrides: Partial<BotApprovalCard> = {}): BotApprovalCard {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    botId: BOT_TESS.id,
    projectId: "22222222-2222-4222-8222-222222222222",
    runId: "33333333-3333-4333-8333-333333333333",
    action: "git.push",
    target: "origin/feat/checkout-tax",
    risk: "medium",
    cost: "US$ 0.12",
    expiresAt: "2026-12-15T23:00:00.000Z",
    state: "pending",
    version: 1,
    ...overrides,
  };
}

export function mountDmWithApprovals(
  chat: Conversation,
  approvals: BotApprovalsController,
  options: { readonly bot?: Bot; readonly locale?: Locale } = {},
) {
  const i18n = createI18n({ locale: options.locale ?? "pt-BR" });
  const bot = options.bot ?? BOT_TESS;
  return mount(() => (
    <I18nProvider i18n={i18n}>
      <BotApprovalsProvider controller={approvals}>
        <ConversationView bot={bot} chat={chat} />
      </BotApprovalsProvider>
    </I18nProvider>
  ));
}

export function mountApprovalsPage(
  approvals: BotApprovalsController,
  options: {
    readonly bots?: readonly Bot[];
    readonly locale?: Locale;
    readonly onOpenBot?: (botId: string) => void;
  } = {},
) {
  const i18n = createI18n({ locale: options.locale ?? "pt-BR" });
  return mount(() => (
    <I18nProvider i18n={i18n}>
      <BotApprovalsProvider controller={approvals}>
        <ApprovalsPage
          bots={options.bots ?? [BOT_TESS, BOT_DEPLOY]}
          {...(options.onOpenBot === undefined ? {} : { onOpenBot: options.onOpenBot })}
        />
      </BotApprovalsProvider>
    </I18nProvider>
  ));
}
