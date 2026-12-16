/**
 * Ajustes (issue 1.8.2, spec m1/08; screens 12, 13 and 08): a menu of sections on the left and the
 * section on the right, at `/settings/<section>`. Everything saves right away. Esc (outside a field)
 * goes back to the app.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Icon, IconButton, type IconName } from "@disruptive/ui";
import { useNavigate, useParams } from "@solidjs/router";
import { type JSX, Portal } from "@solidjs/web";
import { createComponent, createMemo, createSignal, For, Match, onCleanup, onSettled, Show, Switch } from "solid-js";

import { followEvents } from "../lib/ade/events.ts";
import { useAde } from "../lib/ade/index.ts";
import { AboutSection } from "./AboutSection.tsx";
import { AgentsSection, claudeState } from "./AgentsSection.tsx";
import { adeSettingsApi, desktopVault, type SettingsApi, type VaultApi } from "./api.ts";
import { ConnectionsSection } from "./ConnectionsSection.tsx";
import { DevicesSection } from "./DevicesSection.tsx";
import { GeneralSection } from "./GeneralSection.tsx";
import { GitHubSection } from "./GitHubSection.tsx";
import { HistorySection } from "./HistorySection.tsx";
import { KeysSection } from "./KeysSection.tsx";
import { ShortcutsSection } from "./ShortcutsSection.tsx";
import { isSettingsSection, type SettingsSection, settingsPath } from "./sections.ts";
import { createSettingsController, SettingsContext, type SettingsController, useSettings } from "./store.ts";

import "./settings.css";

interface NavGroup {
  readonly label: TranslationKey;
  readonly items: ReadonlyArray<{
    readonly id: SettingsSection;
    readonly icon: IconName;
    readonly label: TranslationKey;
  }>;
}

const NAV: ReadonlyArray<NavGroup> = [
  {
    label: "settings.nav.app",
    items: [
      { id: "general", icon: "adjustments", label: "settings.nav.general" },
      { id: "shortcuts", icon: "keyboard", label: "settings.nav.shortcuts" },
    ],
  },
  {
    label: "settings.nav.agents",
    items: [{ id: "agents", icon: "plug-connected", label: "settings.nav.agentsAccounts" }],
  },
  {
    label: "settings.nav.connections",
    items: [
      { id: "connections", icon: "list-check", label: "connections.title" },
      { id: "keys", icon: "lock", label: "settings.nav.keys" },
      { id: "github", icon: "brand-github", label: "settings.nav.github" },
      { id: "devices", icon: "devices", label: "settings.nav.devices" },
    ],
  },
  {
    label: "history.title",
    items: [
      { id: "usage", icon: "bolt", label: "history.usage" },
      { id: "audit", icon: "shield-check", label: "history.audit" },
    ],
  },
  {
    label: "settings.nav.more",
    items: [{ id: "about", icon: "info-circle", label: "settings.nav.about" }],
  },
];

const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.closest("[role='listbox'], [role='menu'], [role='dialog']") !== null);

export interface SettingsViewProps {
  readonly section: SettingsSection;
  readonly onNavigate: (section: SettingsSection) => void;
  readonly onBack: () => void;
}

/** The screen itself, over the controller in `SettingsContext` (tests mount it with fakes). */
export function SettingsView(props: SettingsViewProps): JSX.Element {
  const i18n = useI18n();
  const settings = useSettings();
  const agentsNeedAttention = createMemo(() => {
    const state = claudeState(settings.state.providers?.claude, false, settings.state.providersStatus === "failed");
    return state !== "ok" && state !== "checking";
  });

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.key !== "Escape" || isTyping(event.target)) return;
    event.preventDefault();
    props.onBack();
  };
  window.addEventListener("keydown", onKeyDown);
  onCleanup(() => window.removeEventListener("keydown", onKeyDown));

  return (
    <div class="set-screen">
      <nav class="set-nav" aria-label={i18n.t("settings.nav.label")}>
        <div class="set-nav-top">
          <IconButton size="sm" icon="arrow-left" label={i18n.t("settings.back")} onClick={() => props.onBack()} />
          <b>{i18n.t("settings.title")}</b>
        </div>
        <For each={NAV}>
          {(group) => (
            <div class="set-nav-group">
              <div class="set-nav-head">{i18n.t(group.label)}</div>
              <ul class="nav">
                <For each={group.items}>
                  {(item) => (
                    <li>
                      <a
                        class={["nav-item", { selected: props.section === item.id }]}
                        href={`#${settingsPath(item.id)}`}
                        aria-current={props.section === item.id ? "page" : undefined}
                        onClick={(event) => {
                          event.preventDefault();
                          props.onNavigate(item.id);
                        }}
                      >
                        <Icon name={item.icon} />
                        <span class="ellipsis">{i18n.t(item.label)}</span>
                        <Show when={item.id === "agents" && agentsNeedAttention()}>
                          <span class="count warn" title={i18n.t("settings.nav.attention")}>
                            1<span class="visually-hidden"> {i18n.t("settings.nav.attention")}</span>
                          </span>
                        </Show>
                      </a>
                    </li>
                  )}
                </For>
              </ul>
            </div>
          )}
        </For>
      </nav>
      <div class="set-main">
        <div class="set-col">
          <Switch>
            <Match when={props.section === "general"}>
              <GeneralSection />
            </Match>
            <Match when={props.section === "shortcuts"}>
              <ShortcutsSection />
            </Match>
            <Match when={props.section === "agents"}>
              <AgentsSection />
            </Match>
            <Match when={props.section === "connections"}>
              <ConnectionsSection navigate={props.onNavigate} />
            </Match>
            <Match when={props.section === "keys"}>
              <KeysSection />
            </Match>
            <Match when={props.section === "github"}>
              <GitHubSection />
            </Match>
            <Match when={props.section === "devices"}>
              <DevicesSection />
            </Match>
            <Match when={props.section === "usage"}>
              <HistorySection report="usage" />
            </Match>
            <Match when={props.section === "audit"}>
              <HistorySection report="audit" />
            </Match>
            <Match when={props.section === "about"}>
              <AboutSection />
            </Match>
          </Switch>
        </div>
      </div>
    </div>
  );
}

/** Creates the controller, loads what Ajustes shows and follows `settings.updated`. */
export function createSettingsSession(api: SettingsApi | undefined, vault: VaultApi | undefined): SettingsController {
  const controller = createSettingsController(api, vault);
  // After mount: Solid does not allow writes to the store while the component is being created.
  onSettled(() => {
    void controller.load();
    void controller.loadProviders(false);
  });
  return controller;
}

export function SettingsPage(): JSX.Element {
  const ade = useAde();
  const navigate = useNavigate();
  const params = useParams<{ section?: string }>();
  const client = ade.client;
  const controller = createSettingsSession(client === undefined ? undefined : adeSettingsApi(client), desktopVault());
  if (client !== undefined) {
    const follower = followEvents(client, {
      resyncOnReconnect: true,
      onEvent: (event) => controller.handleEvent(event),
      resync: () => controller.load(),
    });
    onCleanup(() => follower.stop());
  }
  const section = (): SettingsSection => (isSettingsSection(params.section) ? params.section : "general");
  const view = () =>
    createComponent(SettingsContext, {
      value: controller,
      get children() {
        return (
          <SettingsView
            section={section()}
            onNavigate={(next) => navigate(settingsPath(next))}
            onBack={() => navigate("/")}
          />
        );
      },
    });
  // Screens 12 and 13 take the whole window under the title bar: once the shell is in the document,
  // the page goes over its body. The panels stay mounted (terminals keep running) but inert, out of
  // reach of the keyboard and screen readers.
  const [host, setHost] = createSignal<HTMLElement | null | undefined>(undefined);
  onSettled(() => {
    const body = document.querySelector<HTMLElement>(".shell-body");
    const covered = body?.querySelector<HTMLElement>(":scope > .shell-split") ?? null;
    if (body === null || covered === null) {
      setHost(null);
      return;
    }
    covered.inert = true;
    setHost(body);
    return () => {
      covered.inert = false;
    };
  });
  return (
    <Show when={host() !== undefined}>
      <Show when={host()} fallback={view()}>
        {(mount) => <Portal mount={mount()}>{view()}</Portal>}
      </Show>
    </Show>
  );
}
