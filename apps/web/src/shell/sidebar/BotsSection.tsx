/**
 * Bots section in the sidebar (issue #169, spec M2-05, screen 03):
 * shows the VPS connection state (connected, reconnecting, offline), the bots list with live
 * BotFace presence, and quick actions to create, open DM or edit a bot.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { BotFace, Button, IconButton, Menu, MenuContent, MenuItem, MenuTrigger } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createUniqueId, For, Match, Show, Switch } from "solid-js";

import {
  type Bot,
  type BotRosterController,
  type BotVpsConnectionState,
  botPresence,
  useBotRoster,
} from "../../lib/bots/index.ts";

export interface BotsSectionProps {
  /** Injected in tests and gallery; defaults to `useBotRoster()`. */
  readonly roster?: BotRosterController | undefined;
  readonly selectedBotId?: string | undefined;
  readonly creating?: boolean | undefined;
  readonly onCreate?: (() => void) | undefined;
  readonly onOpenBot?: ((botId: string) => void) | undefined;
  readonly onEditBot?: ((botId: string) => void) | undefined;
  readonly onConnectVps?: (() => void) | undefined;
}

export function botIdFromPath(pathname: string): string | undefined {
  const match = /^\/bots\/([^/]+)/.exec(pathname);
  if (match?.[1] === undefined || match[1] === "new") return undefined;
  return decodeURIComponent(match[1]);
}

function connectionTone(state: BotVpsConnectionState): "ok" | "busy" | "off" {
  if (state === "connected") return "ok";
  if (state === "reconnecting") return "busy";
  return "off";
}

function BotSidebarRow(props: {
  readonly bot: Bot;
  readonly selected: boolean;
  readonly onOpen: () => void;
  readonly onEdit: () => void;
}): JSX.Element {
  const i18n = useI18n();
  const statusText = () => i18n.t(`bots.status.${props.bot.status}` as TranslationKey);
  const rowAriaLabel = () => i18n.t("bots.status.faceLabel", { name: props.bot.name, status: statusText() });

  return (
    <li class="sb-bot-row">
      <button
        type="button"
        class={["nav-item", "sb-bot-item", { selected: props.selected, "is-off": props.bot.status === "stopped" }]}
        aria-current={props.selected ? "page" : undefined}
        aria-label={rowAriaLabel()}
        data-bot-id={props.bot.id}
        onClick={() => props.onOpen()}
      >
        <BotFace
          color={props.bot.face.color}
          accessory={props.bot.face.accessory}
          state={botPresence(props.bot.status)}
          size="md"
          decorative
        />
        <span class="ellipsis">{props.bot.name}</span>
        <Switch>
          <Match when={props.bot.status === "waiting"}>
            <span class="pip warn" title={statusText()} aria-hidden="true" />
          </Match>
          <Match when={props.bot.status === "failed"}>
            <span class="pip err" title={statusText()} aria-hidden="true" />
          </Match>
          <Match when={props.bot.status === "starting" || props.bot.status === "busy"}>
            <span class="pip busy" title={statusText()} aria-hidden="true" />
          </Match>
        </Switch>
      </button>
      <Menu placement="bottom-end">
        <MenuTrigger
          variant="ghost"
          size="sm"
          icon="dots"
          class="btn-icon sb-bot-menu"
          aria-label={i18n.t("bots.sidebar.actions", { name: props.bot.name })}
          title={i18n.t("bots.sidebar.actions", { name: props.bot.name })}
        />
        <MenuContent>
          <MenuItem icon="message" onSelect={() => props.onOpen()}>
            {i18n.t("bots.sidebar.openDm")}
          </MenuItem>
          <MenuItem icon="pencil" onSelect={() => props.onEdit()}>
            {i18n.t("bots.sidebar.edit")}
          </MenuItem>
        </MenuContent>
      </Menu>
    </li>
  );
}

export function BotsSection(props: BotsSectionProps): JSX.Element {
  const i18n = useI18n();
  const contextRoster = useBotRoster();
  const roster = () => props.roster ?? contextRoster;
  const titleId = `sidebar-bots-title-${createUniqueId()}`;

  const connection = (): BotVpsConnectionState => roster()?.state.connection ?? "offline";
  const connectionText = () => i18n.t(`bots.connection.${connection()}` as TranslationKey);
  const connectionLabel = () => i18n.t("bots.connection.label", { state: connectionText() });
  const status = () => roster()?.state.status ?? "ready";
  const items = () => roster()?.state.items ?? [];

  return (
    <section class="sb-section sb-bots" aria-labelledby={titleId}>
      <div class="sb-head">
        <div class="sb-head-meta">
          <h2 id={titleId} class="sb-title">
            {i18n.t("bots.sidebar.title")}
          </h2>
          <span
            class="sb-vps-status"
            data-state={connection()}
            data-tone={connectionTone(connection())}
            role="status"
            aria-label={connectionLabel()}
            title={connectionLabel()}
          >
            <span class="sb-vps-dot" aria-hidden="true" />
            <span class="sb-vps-text">{connectionText()}</span>
          </span>
        </div>
        <IconButton
          size="sm"
          icon="plus"
          class={["sb-bots-add", { "is-active": props.creating === true }]}
          label={i18n.t("bots.sidebar.create")}
          onClick={() => props.onCreate?.()}
        />
      </div>

      <Switch>
        <Match when={status() === "loading"}>
          <div class="sb-skeleton" role="status" aria-label={i18n.t("bots.sidebar.loading")}>
            <For each={[0, 1, 2]}>
              {() => (
                <div class="sb-skel-bot">
                  <span class="sb-skel-avatar" />
                  <span class="sb-skel sb-skel-bot-name" />
                </div>
              )}
            </For>
          </div>
        </Match>
        <Match when={status() === "error"}>
          <div class="sb-empty" role="alert">
            <p>{i18n.t("bots.sidebar.loadFailed")}</p>
            <Button size="sm" onClick={() => void roster()?.load()}>
              {i18n.t("bots.sidebar.retry")}
            </Button>
          </div>
        </Match>
        <Match when={items().length === 0}>
          <div class="sb-empty">
            <p>{i18n.t("bots.sidebar.empty")}</p>
            <Show
              when={connection() !== "offline"}
              fallback={
                <>
                  <p class="sb-empty-note">{i18n.t("bots.sidebar.offlineNote")}</p>
                  <Show when={props.onConnectVps}>
                    {(connect) => (
                      <Button size="sm" variant="ghost" onClick={() => connect()()}>
                        {i18n.t("bots.sidebar.connectVps")}
                      </Button>
                    )}
                  </Show>
                </>
              }
            >
              <Button size="sm" variant="ghost" icon="plus" onClick={() => props.onCreate?.()}>
                {i18n.t("bots.sidebar.emptyCta")}
              </Button>
            </Show>
          </div>
        </Match>
        <Match when={true}>
          <ul class="nav sb-bots-list">
            <For each={items()}>
              {(bot) => (
                <BotSidebarRow
                  bot={bot}
                  selected={props.selectedBotId === bot.id}
                  onOpen={() => props.onOpenBot?.(bot.id)}
                  onEdit={() => props.onEditBot?.(bot.id)}
                />
              )}
            </For>
          </ul>
          <Show when={connection() === "offline"}>
            <p class="sb-note">{i18n.t("bots.sidebar.offlineNote")}</p>
          </Show>
        </Match>
      </Switch>
    </section>
  );
}
