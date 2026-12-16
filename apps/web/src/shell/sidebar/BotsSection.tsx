/**
 * Bots section in the sidebar (issue #169, spec M2-05, screen 03; spec M3-04 [3.4.3], §F5):
 * shows the VPS connection state (connected, reconnecting, offline), the bots grouped in one collapsible
 * section per bot project ("Pessoal" last, a bot in two projects shows in both) with live BotFace
 * presence, and quick actions to create, open a DM in a project or edit a bot. Without the project list
 * (old server or still loading) the bots show in a flat list, as in the M2.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { BotFace, Button, Icon, IconButton, Menu, MenuContent, MenuItem, MenuTrigger } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createStore, createUniqueId, For, Match, Show, Switch } from "solid-js";

import {
  type Bot,
  type BotProjectGroup,
  type BotProjectsController,
  type BotRosterController,
  type BotVpsConnectionState,
  botPresence,
  groupBotsByProject,
  useBotProjects,
  useBotRoster,
} from "../../lib/bots/index.ts";

export interface BotsSectionProps {
  /** Injected in tests and gallery; defaults to `useBotRoster()`. */
  readonly roster?: BotRosterController | undefined;
  /** Injected in tests and gallery; defaults to `useBotProjects()`. */
  readonly projects?: BotProjectsController | undefined;
  readonly selectedBotId?: string | undefined;
  /** Project of the open DM (`?project=`); `undefined` means the default DM, in Pessoal. */
  readonly selectedProjectId?: string | undefined;
  /** Bot project page open in the center (`/bot-projects/:id`). */
  readonly openProjectId?: string | undefined;
  readonly creating?: boolean | undefined;
  readonly onCreate?: (() => void) | undefined;
  readonly onOpenBot?: ((botId: string, projectId?: string) => void) | undefined;
  readonly onEditBot?: ((botId: string) => void) | undefined;
  readonly onOpenProject?: ((projectId: string) => void) | undefined;
  readonly onCreateProject?: (() => void) | undefined;
  readonly onConnectVps?: (() => void) | undefined;
}

export function botIdFromPath(pathname: string): string | undefined {
  const match = /^\/bots\/([^/]+)/.exec(pathname);
  if (match?.[1] === undefined || match[1] === "new") return undefined;
  return decodeURIComponent(match[1]);
}

/** `/bot-projects/<id>` → the id (`new` is the creation page, not a project). */
export function botProjectIdFromPath(pathname: string): string | undefined {
  const match = /^\/bot-projects\/([^/]+)/.exec(pathname);
  if (match?.[1] === undefined || match[1] === "new") return undefined;
  return decodeURIComponent(match[1]);
}

/** DM route of a bot in a project: each (bot, project) pair keeps its own history. */
export function botProjectDmPath(botId: string, projectId?: string): string {
  const base = `/bots/${encodeURIComponent(botId)}`;
  return projectId === undefined ? base : `${base}?project=${encodeURIComponent(projectId)}`;
}

function connectionTone(state: BotVpsConnectionState): "ok" | "busy" | "off" {
  if (state === "connected") return "ok";
  if (state === "reconnecting") return "busy";
  return "off";
}

function BotSidebarRow(props: {
  readonly bot: Bot;
  readonly selected: boolean;
  /** Name of the project section the row sits in, for a distinct accessible name. */
  readonly projectName?: string | undefined;
  readonly onOpen: () => void;
  readonly onEdit: () => void;
}): JSX.Element {
  const i18n = useI18n();
  const statusText = () => i18n.t(`bots.status.${props.bot.status}` as TranslationKey);
  const rowAriaLabel = () =>
    props.projectName === undefined
      ? i18n.t("bots.status.faceLabel", { name: props.bot.name, status: statusText() })
      : i18n.t("botProjects.sidebar.row", { name: props.bot.name, status: statusText(), project: props.projectName });
  const actionsLabel = () =>
    props.projectName === undefined
      ? i18n.t("bots.sidebar.actions", { name: props.bot.name })
      : i18n.t("botProjects.sidebar.actions", { name: props.bot.name, project: props.projectName });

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
          aria-label={actionsLabel()}
          title={actionsLabel()}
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

/** One collapsible project section: a toggle button (aria-expanded) and the project's bots. */
function ProjectGroup(props: {
  readonly group: BotProjectGroup;
  readonly expanded: boolean;
  readonly open: boolean;
  readonly isSelected: (bot: Bot) => boolean;
  readonly onToggle: () => void;
  readonly onOpenProject: () => void;
  readonly onOpenBot: (botId: string) => void;
  readonly onEditBot: (botId: string) => void;
}): JSX.Element {
  const i18n = useI18n();
  const listId = `sb-bot-project-${createUniqueId()}`;
  const name = () => (props.group.project.personal ? i18n.t("botProjects.personal") : props.group.project.name);
  return (
    <li class="sb-bot-project" data-project-id={props.group.project.id}>
      <div class="sb-bot-project-head">
        <button
          type="button"
          class="nav-item sb-bot-project-toggle"
          aria-expanded={props.expanded ? "true" : "false"}
          aria-controls={listId}
          onClick={() => props.onToggle()}
        >
          <Icon name={props.expanded ? "chevron-down" : "chevron-right"} class="tree-chevron" />
          <span class="ellipsis">{name()}</span>
        </button>
        <IconButton
          size="sm"
          icon="settings"
          class={["sb-bot-project-open", { "is-active": props.open }]}
          label={i18n.t("botProjects.sidebar.open", { name: name() })}
          aria-current={props.open ? "page" : undefined}
          onClick={() => props.onOpenProject()}
        />
      </div>
      <Show when={props.expanded}>
        <ul class="nav sb-bots-list" id={listId}>
          <For
            each={props.group.bots}
            fallback={<li class="sb-note sb-bot-project-empty">{i18n.t("botProjects.sidebar.emptyProject")}</li>}
          >
            {(bot) => (
              <BotSidebarRow
                bot={bot}
                projectName={name()}
                selected={props.isSelected(bot)}
                onOpen={() => props.onOpenBot(bot.id)}
                onEdit={() => props.onEditBot(bot.id)}
              />
            )}
          </For>
        </ul>
      </Show>
    </li>
  );
}

export function BotsSection(props: BotsSectionProps): JSX.Element {
  const i18n = useI18n();
  const contextRoster = useBotRoster();
  const contextProjects = useBotProjects();
  const roster = () => props.roster ?? contextRoster;
  const projectStore = () => props.projects ?? contextProjects;
  const titleId = `sidebar-bots-title-${createUniqueId()}`;
  // Collapsed sections, by project id. Everything starts open.
  const [collapsed, setCollapsed] = createStore<Record<string, boolean>>({});

  const connection = (): BotVpsConnectionState => roster()?.state.connection ?? "offline";
  const connectionText = () => i18n.t(`bots.connection.${connection()}` as TranslationKey);
  const connectionLabel = () => i18n.t("bots.connection.label", { state: connectionText() });
  const status = () => roster()?.state.status ?? "ready";
  const items = () => roster()?.state.items ?? [];
  const groups = createMemo(() => groupBotsByProject(projectStore()?.state.items ?? [], items()));
  const personalId = createMemo(() => groups().find((group) => group.project.personal)?.project.id);
  const selectedIn = (projectId: string, bot: Bot) =>
    props.selectedBotId === bot.id &&
    (props.selectedProjectId === projectId || (props.selectedProjectId === undefined && projectId === personalId()));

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
        <div class="sb-head-actions">
          <Show when={props.onCreateProject}>
            {(create) => (
              <IconButton
                size="sm"
                icon="folder-plus"
                class="sb-bots-project-add"
                label={i18n.t("botProjects.sidebar.create")}
                onClick={() => create()()}
              />
            )}
          </Show>
          <IconButton
            size="sm"
            icon="plus"
            class={["sb-bots-add", { "is-active": props.creating === true }]}
            label={i18n.t("bots.sidebar.create")}
            onClick={() => props.onCreate?.()}
          />
        </div>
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
        <Match when={groups().length > 0}>
          <ul class="sb-bot-projects">
            <For each={groups()}>
              {(group) => (
                <ProjectGroup
                  group={group}
                  expanded={collapsed[group.project.id] !== true}
                  open={props.openProjectId === group.project.id}
                  isSelected={(bot) => selectedIn(group.project.id, bot)}
                  onToggle={() =>
                    setCollapsed((draft) => {
                      draft[group.project.id] = draft[group.project.id] !== true;
                    })
                  }
                  onOpenProject={() => props.onOpenProject?.(group.project.id)}
                  onOpenBot={(botId) => props.onOpenBot?.(botId, group.project.id)}
                  onEditBot={(botId) => props.onEditBot?.(botId)}
                />
              )}
            </For>
          </ul>
          <Show when={connection() === "offline"}>
            <p class="sb-note">{i18n.t("bots.sidebar.offlineNote")}</p>
          </Show>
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
