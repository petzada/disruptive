/**
 * Approvals list page (design/screens/04-aprovacoes.html, spec M2-07, issue #176).
 * Shared by both Desktop (`/approvals`) and PWA (`/bots/approvals`).
 *
 * - Tabs: "Esperando você" (pending) and "Resolvidas" (resolved/expired/cancelled).
 * - Pending requests grouped by bot with "Abrir conversa" link.
 * - Keyboard navigation: `J` / `K` move focus between pending cards; the focused card receives the
 *   primary button and `Ctrl+Enter` approves it.
 * - Offline banner disables all card actions and offers "Tentar agora".
 */
import type { Bot, BotApprovalCard } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { BotFace, Button, Icon, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import { botPresence } from "../lib/bots/api.ts";
import { type BotApprovalsController, isApprovalPending, useBotApprovals } from "../lib/bots/approvals.ts";
import { useBotRoster } from "../lib/bots/roster.ts";
import { BotApprovalCardView } from "./BotApprovalCard.tsx";

export interface ApprovalsPageProps {
  readonly approvals?: BotApprovalsController | undefined;
  readonly bots?: readonly Bot[] | undefined;
  readonly embedded?: boolean | undefined;
  readonly onOpenBot?: ((botId: string) => void) | undefined;
}

interface BotApprovalGroup {
  readonly botId: string;
  readonly bot: Bot | undefined;
  readonly cards: BotApprovalCard[];
}

export function ApprovalsPage(props: ApprovalsPageProps): JSX.Element {
  const i18n = useI18n();
  const contextApprovals = useBotApprovals();
  const roster = useBotRoster();
  const controller = () => props.approvals ?? contextApprovals;
  const botsList = () => props.bots ?? roster?.state.items ?? [];
  const botById = createMemo(() => new Map(botsList().map((bot) => [bot.id, bot])));

  const [tab, setTab] = createSignal<"pending" | "resolved">("pending");
  const [focusedId, setFocusedId] = createSignal<string | undefined>(undefined);
  const cardRefs = new Map<string, HTMLElement>();

  const offline = () => !(controller()?.online() ?? false);
  const nowMs = () => controller()?.state.nowMs ?? Date.now();
  const items = () => controller()?.state.items ?? [];

  const pendingCards = createMemo(() => {
    const now = nowMs();
    return items().filter((card) => isApprovalPending(card, now));
  });

  const resolvedCards = createMemo(() => {
    const now = nowMs();
    return items().filter((card) => !isApprovalPending(card, now));
  });

  const pendingGroups = createMemo<BotApprovalGroup[]>(() => {
    const grouped = new Map<string, BotApprovalCard[]>();
    for (const card of pendingCards()) {
      const list = grouped.get(card.botId);
      if (list === undefined) grouped.set(card.botId, [card]);
      else list.push(card);
    }
    const map = botById();
    return Array.from(grouped.entries()).map(([botId, cards]) => ({
      botId,
      bot: map.get(botId),
      cards,
    }));
  });

  const activeFocusedId = createMemo(() => {
    const list = pendingCards();
    if (list.length === 0) return undefined;
    const current = focusedId();
    if (current !== undefined && list.some((card) => card.id === current)) return current;
    return list[0]?.id;
  });

  createEffect(
    () => pendingCards().length,
    () => {
      const current = focusedId();
      if (current !== undefined && !pendingCards().some((card) => card.id === current)) {
        setFocusedId(pendingCards()[0]?.id);
      }
    },
  );

  // J / K keyboard navigation across pending cards (design/screens/04-aprovacoes.html).
  const onKeyDown = (event: KeyboardEvent) => {
    if (tab() !== "pending" || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement
    ) {
      return;
    }
    const list = pendingCards();
    if (list.length === 0) return;
    const key = event.key.toLowerCase();
    if (key !== "j" && key !== "k") return;
    event.preventDefault();
    const current = activeFocusedId();
    const idx = list.findIndex((card) => card.id === current);
    const nextIdx = key === "j" ? Math.min(list.length - 1, idx + 1) : Math.max(0, idx - 1);
    const nextCard = list[nextIdx];
    if (nextCard !== undefined) {
      setFocusedId(nextCard.id);
      cardRefs.get(nextCard.id)?.focus();
    }
  };
  window.addEventListener("keydown", onKeyDown);
  onCleanup(() => window.removeEventListener("keydown", onKeyDown));

  return (
    <div class="ap-page">
      <Show when={props.embedded !== true}>
        <header class="thread-head ap-page-head">
          <Icon name="hand-stop" class="ap-head-icon" />
          <div class="who">
            <b>{i18n.t("bots.approvals.title")}</b>
            <span class="cap">
              <Show when={pendingCards().length > 0} fallback={i18n.t("bots.approvals.emptySubtitle")}>
                {i18n.t("bots.approvals.subtitle", { count: pendingCards().length })}
              </Show>
            </span>
          </div>
          <span class="ap-head-spacer" />
          <Show when={tab() === "pending" && pendingCards().length > 0}>
            <span class="cap">{i18n.t("bots.approvals.hint")}</span>
          </Show>
        </header>
      </Show>

      <div class="ap-tabs" role="tablist" aria-label={i18n.t("bots.approvals.title")}>
        <button
          type="button"
          class={["ap-tab", { selected: tab() === "pending" }]}
          role="tab"
          aria-selected={tab() === "pending" ? "true" : "false"}
          onClick={() => setTab("pending")}
        >
          {i18n.t("bots.approvals.tabs.pending")}
          <span class="ap-tab-count">{pendingCards().length}</span>
        </button>
        <button
          type="button"
          class={["ap-tab", { selected: tab() === "resolved" }]}
          role="tab"
          aria-selected={tab() === "resolved" ? "true" : "false"}
          onClick={() => setTab("resolved")}
        >
          {i18n.t("bots.approvals.tabs.resolved")}
          <span class="ap-tab-count">{resolvedCards().length}</span>
        </button>
      </div>

      <div class="scroll ap-scroll">
        <div class="col ap-col">
          <Show when={offline()}>
            <div class="notice warn ap-banner" role="status">
              <Icon name="alert-triangle" />
              <span>{i18n.t("bots.approvals.offlineBanner")}</span>
              <Button size="sm" variant="secondary" onClick={() => void controller()?.load()}>
                {i18n.t("bots.approvals.retry")}
              </Button>
            </div>
          </Show>

          <Show when={!offline() && controller()?.state.status === "error"}>
            <div class="notice danger ap-banner" role="alert">
              <Icon name="alert-triangle" />
              <span>{i18n.t("bots.approvals.loadFailed")}</span>
              <Button size="sm" variant="secondary" onClick={() => void controller()?.load()}>
                {i18n.t("bots.approvals.retry")}
              </Button>
            </div>
          </Show>

          <Switch>
            <Match when={controller()?.state.status === "loading" && items().length === 0 && !offline()}>
              <div class="bot-empty-page" role="status">
                <Spinner label={i18n.t("bots.approvals.loading")} />
                <span class="cap">{i18n.t("bots.approvals.loading")}</span>
              </div>
            </Match>

            <Match when={tab() === "pending"}>
              <Show
                when={pendingGroups().length > 0}
                fallback={
                  <div class="bot-empty-page ap-empty">
                    <div class="ap-empty-ico">
                      <Icon name="hand-stop" />
                    </div>
                    <h1>{i18n.t("bots.approvals.emptyTitle")}</h1>
                    <p class="cap">{i18n.t("bots.approvals.emptyBody")}</p>
                    <Show when={resolvedCards().length > 0}>
                      <Button variant="secondary" onClick={() => setTab("resolved")}>
                        {i18n.t("bots.approvals.emptyResolvedAction")}
                      </Button>
                    </Show>
                  </div>
                }
              >
                <For each={pendingGroups()} keyed={(group) => group.botId}>
                  {(group) => (
                    <div class="ap-group">
                      <div class="ap-head">
                        <Show when={group().bot}>
                          {(bot) => (
                            <BotFace
                              color={bot().face.color}
                              accessory={bot().face.accessory}
                              state={botPresence(bot().status)}
                              size="sm"
                              decorative
                            />
                          )}
                        </Show>
                        <b class="ap-group-name ellipsis">{group().bot?.name ?? group().botId.slice(0, 8)}</b>
                        <span class="ap-head-spacer" />
                        <Show when={props.onOpenBot !== undefined}>
                          <button
                            type="button"
                            class="ap-open-link cap"
                            onClick={() => props.onOpenBot?.(group().botId)}
                          >
                            {i18n.t("bots.approvals.openConversation")}
                          </button>
                        </Show>
                      </div>
                      <For each={group().cards} keyed={(card) => card.id}>
                        {(card) => {
                          const ctrl = controller();
                          const isPrimary = () => activeFocusedId() === card().id;
                          return (
                            <BotApprovalCardView
                              ref={(el) => cardRefs.set(card().id, el)}
                              card={card()}
                              botName={group().bot?.name}
                              nowMs={nowMs()}
                              offline={offline()}
                              submitting={ctrl?.state.submitting[card().id]}
                              error={ctrl?.state.cardErrors[card().id]}
                              conflictReloaded={ctrl?.state.conflictReloaded[card().id]}
                              primary={isPrimary()}
                              focused={isPrimary() && focusedId() === card().id}
                              onFocusCard={() => setFocusedId(card().id)}
                              onDecide={(decision, reason) =>
                                ctrl === undefined
                                  ? Promise.resolve({ ok: false, error: { code: "unavailable" } })
                                  : ctrl.decide(card().id, decision, reason)
                              }
                            />
                          );
                        }}
                      </For>
                    </div>
                  )}
                </For>
              </Show>
            </Match>

            <Match when={true}>
              <Show
                when={resolvedCards().length > 0}
                fallback={
                  <div class="bot-empty-page ap-empty">
                    <div class="ap-empty-ico">
                      <Icon name="shield-check" />
                    </div>
                    <h1>{i18n.t("bots.approvals.emptyResolvedTitle")}</h1>
                    <p class="cap">{i18n.t("bots.approvals.emptyResolvedBody")}</p>
                  </div>
                }
              >
                <div class="ap-list">
                  <For each={resolvedCards()} keyed={(card) => card.id}>
                    {(card) => {
                      const ctrl = controller();
                      return (
                        <BotApprovalCardView
                          card={card()}
                          botName={botById().get(card().botId)?.name}
                          nowMs={nowMs()}
                          offline={offline()}
                          conflictReloaded={ctrl?.state.conflictReloaded[card().id]}
                          onDecide={() => Promise.resolve({ ok: false, error: { code: "expired" } })}
                        />
                      );
                    }}
                  </For>
                </div>
              </Show>
            </Match>
          </Switch>
        </div>
      </div>
    </div>
  );
}
