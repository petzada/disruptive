/**
 * "Deixe tudo pronto (n de 4)" at the foot of the sidebar (spec m1/08): lists git, Claude, GitHub
 * and "VPS (em breve)", and stays until the first three are green. A pending item opens the first
 * run on Ferramentas.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Icon, Menu, MenuContent, MenuItem, MenuTrigger } from "@disruptive/ui";
import { useNavigate } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";

import { onboardingPath, type ReadyItem } from "../lib/onboarding/state.ts";
import { type Onboarding, useOptionalOnboarding } from "../lib/onboarding/store.ts";

import "./onboarding.css";

const itemIcon = (item: ReadyItem) => {
  if (item.soon) return "server" as const;
  return item.done ? ("circle-check" as const) : ("circle-dashed" as const);
};

export function SetupStrip(): JSX.Element {
  const onboarding = useOptionalOnboarding();
  return <Show when={onboarding}>{(current) => <Strip onboarding={current()} />}</Show>;
}

function Strip(props: { readonly onboarding: Onboarding }): JSX.Element {
  const i18n = useI18n();
  const navigate = useNavigate();
  const items = () => props.onboarding.ready();
  const doneCount = () => items().filter((item) => item.done).length;
  const label = () => i18n.t("onboarding.strip.label", { done: doneCount(), total: items().length });
  const detail = (item: ReadyItem) => {
    if (item.soon) return i18n.t("onboarding.strip.soon");
    return item.done ? i18n.t("onboarding.strip.done") : i18n.t("onboarding.strip.pending");
  };

  return (
    <Show when={props.onboarding.showStrip()}>
      <div class="ob-strip">
        <Menu placement="top-start">
          <MenuTrigger variant="ghost" size="sm" class="ob-strip-trigger" aria-label={label()}>
            <Icon name="list-check" />
            <span class="ob-strip-text">{i18n.t("onboarding.strip.title")}</span>
            <span class="ob-strip-count" aria-hidden="true">
              {i18n.t("onboarding.strip.count", { done: doneCount(), total: items().length })}
            </span>
          </MenuTrigger>
          <MenuContent class="ob-strip-menu">
            <For each={items()}>
              {(item) => (
                <MenuItem
                  icon={itemIcon(item)}
                  class={["ob-strip-item", { done: item.done }]}
                  disabled={item.soon}
                  detail={detail(item)}
                  onSelect={() => navigate(onboardingPath("tools"))}
                >
                  {i18n.t(`onboarding.strip.items.${item.id}` as TranslationKey)}
                </MenuItem>
              )}
            </For>
          </MenuContent>
        </Menu>
        <div class="ob-strip-meter" aria-hidden="true">
          <i style={{ width: `${(doneCount() / items().length) * 100}%` }} />
        </div>
      </div>
    </Show>
  );
}
