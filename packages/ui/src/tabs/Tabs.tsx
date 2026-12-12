import { Tabs as KTabs } from "@kobalte/core/tabs";
import type { JSX } from "@solidjs/web";
import { For, omit, Show } from "solid-js";
import { Icon, type IconName } from "../icon/index.ts";

export interface TabItem {
  readonly value: string;
  readonly label: JSX.Element;
  readonly icon?: IconName | undefined;
  /** Optional count after the label ("Diff 6"). Hidden when zero. */
  readonly count?: number | undefined;
  /** Only when the tab can't exist right now (Browser with no preview running). */
  readonly disabled?: boolean | undefined;
}

export interface TabsProps {
  readonly items: readonly TabItem[];
  readonly value?: string;
  readonly defaultValue?: string;
  readonly onChange?: (value: string) => void;
  /** Accessible name of the tab list. */
  readonly "aria-label": string;
  readonly class?: JSX.ClassValue | undefined;
  /** `TabPanel`s, one per item. */
  readonly children?: JSX.Element | undefined;
}

/**
 * Panel tabs (Kobalte Tabs, design/guide-abas.html): no border, veil on hover, indigo when selected.
 * Arrows move the focus; Enter or Space selects (manual activation).
 */
export function Tabs(props: TabsProps): JSX.Element {
  const state = omit(props, "items", "aria-label", "class", "children");
  return (
    <KTabs {...state} activationMode="manual" class={["tabs-root", props.class]}>
      <KTabs.List class="tabs" aria-label={props["aria-label"]}>
        <For each={props.items}>
          {(item) => (
            <KTabs.Trigger class="tab" value={item.value} disabled={item.disabled ?? false}>
              <Show when={item.icon}>{(name) => <Icon name={name()} />}</Show>
              <span>{item.label}</span>
              <Show when={item.count !== undefined && item.count > 0}>
                <span class="n">{item.count}</span>
              </Show>
            </KTabs.Trigger>
          )}
        </For>
      </KTabs.List>
      {props.children}
    </KTabs>
  );
}

export interface TabPanelProps {
  readonly value: string;
  readonly class?: JSX.ClassValue | undefined;
  readonly children: JSX.Element;
}

export function TabPanel(props: TabPanelProps): JSX.Element {
  return (
    <KTabs.Content value={props.value} class={["tab-panel", props.class]}>
      {props.children}
    </KTabs.Content>
  );
}
