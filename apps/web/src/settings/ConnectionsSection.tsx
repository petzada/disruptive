import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon } from "@disruptive/ui";
import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import { useBotRoster } from "../lib/bots/roster.ts";
import { useBots } from "../lib/bots/store.ts";
import { onboardingPath } from "../lib/onboarding/state.ts";
import { openExternal } from "../lib/terminal/open.ts";
import { createConnections, type Device, type Provider } from "./connections.ts";
import { SetRow, SetSection } from "./parts.tsx";
import type { SettingsSection } from "./sections.ts";
import { useSettings } from "./store.ts";

const guides = ["github", "claude", "cloudflare", "tailscale"] as const;
type Guide = (typeof guides)[number];
const links = {
  github: "https://github.com/settings/tokens/new?scopes=repo,workflow,read:org&description=disruptive",
  anthropic: "https://platform.claude.com/keys/api-keys",
  cloudflare: "https://dash.cloudflare.com/profile/api-tokens",
  windows: "https://tailscale.com/download/windows",
  tags: "https://login.tailscale.com/admin/acls/file",
  host: "https://login.tailscale.com/admin/settings/keys",
  ci: "https://login.tailscale.com/admin/settings/oauth",
};
const resources: Record<Guide, readonly (keyof typeof links)[]> = {
  github: ["github"],
  claude: ["anthropic"],
  cloudflare: ["cloudflare"],
  tailscale: ["windows", "tags", "host", "ci"],
};
type Row = readonly [Device, Provider, SettingsSection | "login"];
const rows: Record<Guide, readonly Row[]> = {
  github: [
    ["pc", "github", "github"],
    ["vps", "github", "keys"],
  ],
  claude: [
    ["pc", "claude", "login"],
    ["vps", "claude", "devices"],
    ["vps", "anthropic", "keys"],
  ],
  cloudflare: [["vps", "cloudflare", "keys"]],
  tailscale: [["pc", "pairing", "devices"]],
};

export function ConnectionsSection(props: { navigate: (section: SettingsSection) => void }) {
  const i = useI18n();
  const bots = useBots();
  const checks = createConnections(useSettings().api?.check, bots?.native?.api);
  const roster = useBotRoster();
  const [selected, select] = createSignal("");
  const container = createMemo(() => roster?.byId(selected()) ?? roster?.state.items[0]);
  const refresh = () => void checks.refresh(container()?.id);
  createEffect(() => [bots?.state.deviceId, bots?.state.link.state, container()?.id], refresh);

  onSettled(() => {
    const stop = bots?.native?.onEvent((frame) => {
      if (
        frame &&
        typeof frame === "object" &&
        "type" in frame &&
        ["connection.changed", "resync.required", "device.revoked"].includes(String(frame.type))
      )
        refresh();
    });
    window.addEventListener("focus", refresh);
    // Vault writes from other devices do not always produce a connection event.
    const timer = setInterval(() => {
      if (!document.hidden && !checks.state.busy) refresh();
    }, 60000);
    return () => {
      stop?.();
      window.removeEventListener("focus", refresh);
      clearInterval(timer);
    };
  });
  onCleanup(checks.dispose);
  const t = (key: string) => i.t(`connections.${key}` as TranslationKey);
  return (
    <>
      <h1 class="set-title">{t("title")}</h1>
      <Button icon="refresh" variant="secondary" loading={checks.state.busy} onClick={refresh}>
        {i.t("onboarding.tools.recheck")}
      </Button>
      <For each={guides}>
        {(guide) => (
          <SetSection title={t(`${guide}.name`)}>
            <p>{t(`${guide}.gain`)}</p>
            <For each={rows[guide]}>
              {(row) => {
                const state = createMemo(() => checks.state[row[0]][row[1]] ?? "checking");
                const isContainer = row[0] === "vps" && row[1] === "claude";
                const label = () =>
                  isContainer && container()
                    ? i.t("connections.container", { bot: container()?.name ?? "" })
                    : t(`labels.${row[0]}_${row[1]}`);
                const actionLabel = () =>
                  t(`action.${state() === "ok" ? "manage" : state() === "absent" ? "connect" : "review"}`);
                return (
                  <SetRow
                    title={label()}
                    caption={
                      <span role="status">
                        <Show when={state() === "ok"}>
                          <Icon name="circle-check" />
                        </Show>
                        {t(`state.${state()}`)}
                      </span>
                    }
                  >
                    <Show when={isContainer && container()}>
                      <select
                        class="text"
                        aria-label={t("chooseBot")}
                        value={container()?.id}
                        onChange={(e) => select(e.currentTarget.value)}
                      >
                        <For each={roster?.state.items}>{(bot) => <option value={bot.id}>{bot.name}</option>}</For>
                      </select>
                    </Show>
                    <Show when={!isContainer}>
                      <Button
                        size="sm"
                        aria-label={`${actionLabel()} ${label()}`}
                        variant="secondary"
                        onClick={() => {
                          const target = row[2];
                          if (target === "login") location.hash = onboardingPath("tools");
                          else props.navigate(target);
                        }}
                      >
                        {actionLabel()}
                      </Button>
                    </Show>
                  </SetRow>
                );
              }}
            </For>
            <ol class="connection-steps">
              <For each={["first", "second", "third"]}>{(step) => <li>{t(`${guide}.${step}`)}</li>}</For>
            </ol>
            <div class="connection-links">
              <For each={resources[guide]}>
                {(id) => (
                  <Button variant="ghost" size="sm" icon="external-link" onClick={() => openExternal(links[id])}>
                    {t(`links.${id}`)}
                  </Button>
                )}
              </For>
            </div>
          </SetSection>
        )}
      </For>
    </>
  );
}
