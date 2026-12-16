/**
 * Decisões (spec M3-07 [3.7.2], design/screens/04-aprovacoes.html): the single inbox of everything that waits
 * for you. Desktop (`/decisions`) and PWA (`/bots/decisions`).
 *
 * - Tabs "Esperando você" and "Resolvidas hoje", type filter (Tudo, Aprovações, Propostas, Chaves, Rascunhos)
 *   and a list paginated by cursor ("Carregar mais").
 * - Every card has its origin (bot or ADE session), the elapsed time and "Abrir conversa".
 * - On the desktop the pending approvals and questions of the local ADE join the list; with the VPS offline they
 *   keep working, with a discreet notice. The PWA shows only the VPS items.
 * - Keyboard: `J`/`K` move between cards (not while typing in a field), `Ctrl+Enter` confirms the focused one.
 *   Buttons wait during a submission; a 409 reloads the item and says so.
 */
import type { Bot } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { BotFace, Button, Icon, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Match, onCleanup, onSettled, Show, Switch, useContext } from "solid-js";
import { botPresence } from "../lib/bots/api.ts";
import { InboxContext } from "../lib/bots/conversation.ts";
import {
  type DecisionFilter,
  type DecisionItem,
  type DecisionsController,
  decisionFilters,
  isDecisionPending,
  isSameLocalDay,
  matchesFilter,
  useDecisions,
} from "../lib/bots/decisions.ts";
import { useBotProjects } from "../lib/bots/projects.ts";
import { useBotRoster } from "../lib/bots/roster.ts";
import { type AdePending, type AdePendingItem, useAdePending } from "../lib/thread/pending.ts";
import { ApprovalCard } from "../thread/ApprovalCard.tsx";
import { DecisionCard } from "./DecisionCard.tsx";

export interface DecisionsPageProps {
  readonly decisions?: DecisionsController | undefined;
  /** Local ADE requests (desktop). Leave out in the PWA. */
  readonly ade?: AdePending | undefined;
  readonly bots?: readonly Bot[] | undefined;
  readonly embedded?: boolean | undefined;
  /** PWA: only VPS items, even when an ADE store is around. */
  readonly pwa?: boolean | undefined;
  readonly onOpenBot?: ((botId: string, projectId: string) => void) | undefined;
  readonly onOpenThread?: ((threadId: string) => void) | undefined;
  /** Clock of the elapsed times (tests). */
  readonly now?: (() => number) | undefined;
}

type Entry =
  | { readonly key: string; readonly source: "vps"; readonly id: string; readonly at: string }
  | { readonly key: string; readonly source: "ade"; readonly id: string; readonly at: string };

const typing = (target: EventTarget | null): boolean =>
  target instanceof HTMLInputElement ||
  target instanceof HTMLTextAreaElement ||
  target instanceof HTMLSelectElement ||
  (target instanceof HTMLElement && target.isContentEditable);

const newestFirst = (a: Entry, b: Entry) => b.at.localeCompare(a.at) || b.key.localeCompare(a.key);

export function DecisionsPage(props: DecisionsPageProps): JSX.Element {
  const i18n = useI18n();
  const contextDecisions = useDecisions();
  const contextAde = useAdePending();
  const roster = useBotRoster();
  const botProjects = useBotProjects();
  const decisions = () => props.decisions ?? contextDecisions;
  const ade = () => (props.pwa === true ? undefined : (props.ade ?? contextAde));

  const [tab, setTab] = createSignal<"pending" | "resolved">("pending");
  const [filter, setFilter] = createSignal<DecisionFilter>("all");
  const [focusedKey, setFocusedKey] = createSignal<string | undefined>(undefined);
  // Cards decided here stay in place, resolved, until the page closes (the routine webhook secret is shown once).
  const [kept, setKept] = createSignal<ReadonlySet<string>>(new Set());
  const keep = (key: string) => setKept((current) => new Set([...current, key]));
  const refs = new Map<string, HTMLElement>();

  const botsList = () => props.bots ?? roster?.state.items ?? [];
  const botById = createMemo(() => new Map(botsList().map((bot) => [bot.id, bot])));
  const online = () => decisions()?.online() ?? false;
  const nowMs = () => (props.now === undefined ? (decisions()?.state.nowMs ?? Date.now()) : props.now());
  // Desktop with the VPS away: only the ADE items, which keep working.
  const vpsHidden = () => !online() && ade() !== undefined;
  const items = () => (vpsHidden() ? [] : (decisions()?.state.items ?? []));
  const adeItems = () => ade()?.state.items ?? [];
  const itemById = createMemo(() => new Map(items().map((item) => [item.id, item])));
  const adeById = createMemo(() => new Map(adeItems().map((item) => [item.approval.id, item])));

  const pendingEntries = createMemo<Entry[]>(() => {
    const now = nowMs();
    const stay = kept();
    const list: Entry[] = [];
    for (const item of items()) {
      const key = `vps:${item.id}`;
      if (!matchesFilter(filter(), item.kind)) continue;
      if (isDecisionPending(item, now) || stay.has(key))
        list.push({ key, source: "vps", id: item.id, at: item.createdAt });
    }
    if (matchesFilter(filter(), "approval")) {
      for (const item of adeItems()) {
        const key = `ade:${item.approval.id}`;
        if (item.approval.status === "pending" || stay.has(key)) {
          list.push({ key, source: "ade", id: item.approval.id, at: item.at });
        }
      }
    }
    return list.sort(newestFirst);
  });

  const resolvedEntries = createMemo<Entry[]>(() => {
    const now = nowMs();
    const list: Entry[] = [];
    for (const item of items()) {
      if (!matchesFilter(filter(), item.kind) || isDecisionPending(item, now)) continue;
      if (!isSameLocalDay(item.decidedAt ?? item.createdAt, now)) continue;
      list.push({ key: `vps:${item.id}`, source: "vps", id: item.id, at: item.decidedAt ?? item.createdAt });
    }
    if (matchesFilter(filter(), "approval")) {
      for (const item of adeItems()) {
        if (item.approval.status === "pending") continue;
        list.push({
          key: `ade:${item.approval.id}`,
          source: "ade",
          id: item.approval.id,
          at: item.approval.decidedAt ?? item.at,
        });
      }
    }
    return list.sort(newestFirst);
  });

  const pendingTotal = () => (vpsHidden() ? 0 : (decisions()?.pendingCount() ?? 0)) + (ade()?.pendingCount() ?? 0);

  const activeKey = createMemo(() => {
    const list = pendingEntries();
    const current = focusedKey();
    if (current !== undefined && list.some((entry) => entry.key === current)) return current;
    return list[0]?.key;
  });

  const selectTab = (next: "pending" | "resolved") => {
    setTab(next);
    if (next === "resolved" && decisions()?.state.resolvedStatus === "idle") void decisions()?.loadResolved();
  };

  // J / K and Ctrl+Enter (design/screens/04-aprovacoes.html). The cards with their own shortcut stop it first.
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || tab() !== "pending") return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key === "Enter") {
      if (event.repeat) return;
      const key = activeKey();
      const button =
        key === undefined ? null : (refs.get(key)?.querySelector<HTMLButtonElement>(".btn-pri:not(:disabled)") ?? null);
      if (button === null || button.getAttribute("aria-busy") === "true") return;
      event.preventDefault();
      button.click();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey || typing(event.target)) return;
    const letter = event.key.toLowerCase();
    if (letter !== "j" && letter !== "k") return;
    const list = pendingEntries();
    if (list.length === 0) return;
    event.preventDefault();
    const index = list.findIndex((entry) => entry.key === activeKey());
    const next = list[letter === "j" ? Math.min(list.length - 1, index + 1) : Math.max(0, index - 1)];
    if (next === undefined) return;
    setFocusedKey(next.key);
    refs.get(next.key)?.focus();
  };
  window.addEventListener("keydown", onKeyDown);
  onCleanup(() => window.removeEventListener("keydown", onKeyDown));

  onSettled(() => {
    const store = decisions();
    if (store !== undefined && store.state.status === "idle") void store.load();
  });

  const projectName = (projectId: string) => {
    const project = botProjects?.byId(projectId);
    if (project === undefined) return undefined;
    return project.personal ? i18n.t("botProjects.personal") : project.name;
  };
  const elapsed = (at: string) => {
    const ms = Date.parse(at);
    return Number.isNaN(ms) ? "" : i18n.format.relativeTime(ms, nowMs());
  };

  const renderEntry = (entry: () => Entry, interactive: boolean) => {
    const vps = () => {
      const current = entry();
      return current.source === "vps" ? itemById().get(current.id) : undefined;
    };
    const local = () => {
      const current = entry();
      return current.source === "ade" ? adeById().get(current.id) : undefined;
    };
    return (
      <li
        class={["ap-group", "dc-entry", { "is-focus": interactive && activeKey() === entry().key }]}
        tabindex={interactive ? -1 : undefined}
        data-decision-key={entry().key}
        ref={(el) => {
          if (interactive) refs.set(entry().key, el);
        }}
        onFocusIn={() => {
          if (interactive) setFocusedKey(entry().key);
        }}
      >
        <Switch>
          <Match when={vps()}>
            {(item) => (
              <VpsEntry
                item={item()}
                bot={botById().get(item().botId)}
                projectName={projectName(item().projectId)}
                elapsed={elapsed(entry().at)}
                nowMs={nowMs()}
                decisions={decisions()}
                onOpen={props.onOpenBot}
                onDecided={() => keep(entry().key)}
              />
            )}
          </Match>
          <Match when={local()}>
            {(item) => (
              <AdeEntry
                item={item()}
                elapsed={elapsed(entry().at)}
                ade={ade()}
                onOpen={props.onOpenThread}
                onDecided={() => keep(entry().key)}
              />
            )}
          </Match>
        </Switch>
      </li>
    );
  };

  return (
    <div class="ap-page dc-page">
      <Show when={props.embedded !== true}>
        <header class="thread-head ap-page-head">
          <Icon name="hand-stop" class="ap-head-icon" />
          <div class="who">
            <b>{i18n.t("decisions.title")}</b>
            <span class="cap">
              <Show when={pendingTotal() > 0} fallback={i18n.t("decisions.emptySubtitle")}>
                {i18n.t("decisions.subtitle", { count: pendingTotal() })}
              </Show>
            </span>
          </div>
          <span class="ap-head-spacer" />
          <Show when={tab() === "pending" && pendingEntries().length > 0}>
            <span class="cap">{i18n.t("decisions.hint")}</span>
          </Show>
        </header>
      </Show>

      <div class="ap-tabs" role="tablist" aria-label={i18n.t("decisions.tabs.label")}>
        <button
          type="button"
          id="decisions-tab-pending"
          class={["ap-tab", { selected: tab() === "pending" }]}
          role="tab"
          aria-selected={tab() === "pending" ? "true" : "false"}
          aria-controls="decisions-panel"
          onClick={() => selectTab("pending")}
        >
          {i18n.t("decisions.tabs.pending")}
          {/* String: o 0 numérico não cria nó de texto em alguns DOMs e quebra a atualização. */}
          <span class="ap-tab-count">{String(pendingTotal())}</span>
        </button>
        <button
          type="button"
          id="decisions-tab-resolved"
          class={["ap-tab", { selected: tab() === "resolved" }]}
          role="tab"
          aria-selected={tab() === "resolved" ? "true" : "false"}
          aria-controls="decisions-panel"
          onClick={() => selectTab("resolved")}
        >
          {i18n.t("decisions.tabs.resolved")}
          <span class="ap-tab-count">{String(resolvedEntries().length)}</span>
        </button>
        <span class="ap-head-spacer" />
        <fieldset class="dc-filters">
          <legend class="visually-hidden">{i18n.t("decisions.filter.label")}</legend>
          <For each={decisionFilters} keyed={false}>
            {(value) => (
              <Button
                size="sm"
                variant="ghost"
                pressed={filter() === value()}
                data-filter={value()}
                onClick={() => setFilter(value())}
              >
                {i18n.t(`decisions.filter.${value()}` as TranslationKey)}
              </Button>
            )}
          </For>
        </fieldset>
      </div>

      <div
        class="scroll ap-scroll"
        id="decisions-panel"
        role="tabpanel"
        aria-labelledby={tab() === "pending" ? "decisions-tab-pending" : "decisions-tab-resolved"}
      >
        <div class="col ap-col">
          <Show when={!online() && decisions() !== undefined}>
            <Show
              when={vpsHidden()}
              fallback={
                <div class="notice warn ap-banner" role="status">
                  <Icon name="plug-x" />
                  <span>{i18n.t("decisions.offline")}</span>
                  <Button size="sm" variant="secondary" onClick={() => void decisions()?.load()}>
                    {i18n.t("decisions.retry")}
                  </Button>
                </div>
              }
            >
              <p class="cap dc-vps-offline" role="status" data-vps-offline="true">
                <Icon name="plug-x" />
                {i18n.t("decisions.vpsOffline")}
              </p>
            </Show>
          </Show>

          <Show when={online() && decisions()?.state.status === "error"}>
            <div class="notice danger ap-banner" role="alert">
              <Icon name="alert-triangle" />
              <span>{i18n.t("decisions.loadFailed")}</span>
              <Button size="sm" variant="secondary" onClick={() => void decisions()?.load()}>
                {i18n.t("decisions.retry")}
              </Button>
            </div>
          </Show>

          <Switch>
            <Match
              when={
                tab() === "pending" &&
                online() &&
                decisions()?.state.status === "loading" &&
                pendingEntries().length === 0
              }
            >
              <div class="bot-empty-page" role="status">
                <Spinner label={i18n.t("decisions.loading")} />
                <span class="cap">{i18n.t("decisions.loading")}</span>
              </div>
            </Match>

            <Match when={tab() === "pending"}>
              <Show
                when={pendingEntries().length > 0}
                fallback={
                  <div class="bot-empty-page ap-empty">
                    <div class="ap-empty-ico">
                      <Icon name="hand-stop" />
                    </div>
                    <h1>{i18n.t("decisions.emptyTitle")}</h1>
                    <p class="cap">{i18n.t(filter() === "all" ? "decisions.emptyBody" : "decisions.emptyFiltered")}</p>
                    <Button variant="secondary" onClick={() => selectTab("resolved")}>
                      {i18n.t("decisions.emptyResolvedAction")}
                    </Button>
                  </div>
                }
              >
                <ul class="dc-list" aria-label={i18n.t("decisions.pendingList")}>
                  <For each={pendingEntries()} keyed={(entry) => entry.key}>
                    {(entry) => renderEntry(entry, true)}
                  </For>
                </ul>
              </Show>
              <Show when={!vpsHidden() && (decisions()?.state.pendingCursor ?? null) !== null}>
                <Button variant="ghost" icon="chevron-down" onClick={() => void decisions()?.loadMore()}>
                  {i18n.t("decisions.loadMore")}
                </Button>
              </Show>
            </Match>

            <Match when={true}>
              <Show
                when={resolvedEntries().length > 0}
                fallback={
                  <Show
                    when={decisions()?.state.resolvedStatus !== "loading"}
                    fallback={
                      <div class="bot-empty-page" role="status">
                        <Spinner label={i18n.t("decisions.loading")} />
                      </div>
                    }
                  >
                    <div class="bot-empty-page ap-empty">
                      <div class="ap-empty-ico">
                        <Icon name="shield-check" />
                      </div>
                      <h1>{i18n.t("decisions.emptyResolvedTitle")}</h1>
                      <p class="cap">{i18n.t("decisions.emptyResolvedBody")}</p>
                    </div>
                  </Show>
                }
              >
                <ul class="dc-list" aria-label={i18n.t("decisions.resolvedList")}>
                  <For each={resolvedEntries()} keyed={(entry) => entry.key}>
                    {(entry) => renderEntry(entry, false)}
                  </For>
                </ul>
              </Show>
              <Show when={!vpsHidden() && (decisions()?.state.resolvedCursor ?? null) !== null}>
                <Button variant="ghost" icon="chevron-down" onClick={() => void decisions()?.loadResolved(true)}>
                  {i18n.t("decisions.loadMore")}
                </Button>
              </Show>
            </Match>
          </Switch>
        </div>
      </div>
    </div>
  );
}

interface VpsEntryProps {
  readonly item: DecisionItem;
  bot: Bot | undefined;
  projectName: string | undefined;
  elapsed: string;
  nowMs: number;
  decisions: DecisionsController | undefined;
  onOpen: ((botId: string, projectId: string) => void) | undefined;
  onDecided: () => void;
}

function VpsEntry(entryProps: VpsEntryProps): JSX.Element {
  const i18n = useI18n();
  const inbox = useContext(InboxContext);
  const kind = () => i18n.t(`decisions.kind.${entryProps.item.kind}` as TranslationKey);
  return (
    <>
      <div class="ap-head">
        <Show when={entryProps.bot} fallback={<Icon name="robot" />}>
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
        <b class="ap-group-name ellipsis">
          {entryProps.bot?.name ?? i18n.t("decisions.unknownBot", { id: entryProps.item.botId.slice(0, 8) })}
        </b>
        <span class="cap ellipsis">
          {kind()}
          <Show when={entryProps.projectName}>{(name) => ` · ${name()}`}</Show>
        </span>
        <span class="ap-head-spacer" />
        <span class="cap dc-elapsed">{entryProps.elapsed}</span>
        <Show when={entryProps.onOpen}>
          {(open) => (
            <button
              type="button"
              class="ap-open-link cap"
              onClick={() => open()(entryProps.item.botId, entryProps.item.projectId)}
            >
              {i18n.t("decisions.openConversation")}
            </button>
          )}
        </Show>
      </div>
      <DecisionCard
        item={entryProps.item}
        bot={entryProps.bot}
        nowMs={entryProps.nowMs}
        offline={!(entryProps.decisions?.online() ?? false)}
        submitting={entryProps.decisions?.state.submitting[entryProps.item.id]}
        notice={entryProps.decisions?.state.notices[entryProps.item.id]}
        routine={entryProps.decisions?.state.routines[entryProps.item.id]}
        routinesApi={inbox?.api.routines}
        vault={inbox?.vault}
        onDecide={(action, edit) => {
          const store = entryProps.decisions;
          if (store === undefined) return Promise.resolve({ ok: false, code: "unavailable" } as const);
          entryProps.onDecided();
          return store.decide(entryProps.item.id, action, edit);
        }}
        onSettled={(next) => {
          entryProps.onDecided();
          entryProps.decisions?.settle(entryProps.item.id, next);
        }}
      />
    </>
  );
}

interface AdeEntryProps {
  item: AdePendingItem;
  elapsed: string;
  ade: AdePending | undefined;
  onOpen: ((threadId: string) => void) | undefined;
  onDecided: () => void;
}

function AdeEntry(entryProps: AdeEntryProps): JSX.Element {
  const i18n = useI18n();
  return (
    <>
      <div class="ap-head">
        <span class="dc-ade-mark" aria-hidden="true">
          <Icon name="sparkles" />
        </span>
        <b class="ap-group-name ellipsis">{entryProps.item.title || i18n.t("decisions.adeTitle")}</b>
        <span class="cap ellipsis">{i18n.t("decisions.adeOrigin")}</span>
        <span class="ap-head-spacer" />
        <span class="cap dc-elapsed">{entryProps.elapsed}</span>
        <Show when={entryProps.onOpen}>
          {(open) => (
            <button type="button" class="ap-open-link cap" onClick={() => open()(entryProps.item.threadId)}>
              {i18n.t("decisions.openConversation")}
            </button>
          )}
        </Show>
      </div>
      <ApprovalCard
        approval={entryProps.item.approval}
        approvalId={entryProps.item.approval.id}
        live={true}
        offline={!(entryProps.ade?.online() ?? false)}
        onDecide={(approvalId, decision) => {
          entryProps.onDecided();
          return entryProps.ade?.decide(approvalId, decision) ?? Promise.resolve({ key: "errors.unknown", vars: {} });
        }}
      />
    </>
  );
}
