/**
 * The model of the thread in the composer bar (design/guide-composer.html "Seletor de modelo";
 * design/guide-seletor-modelo.html): the agent icon and the short model name; the menu groups the
 * agents (only Claude Code in M1, the others "em breve"), the models and the effort. Changing it calls
 * `thread.setModel`; the next turn opens a session with them (docs/contracts/ade-rpc.md §Agente).
 *
 * The models are Claude Code's aliases (`opus`, `sonnet`, `haiku`) plus `default`; the server has no
 * model list yet.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Icon, Menu, MenuCheckboxItem, MenuContent, MenuGroup, MenuItem, MenuTrigger } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For } from "solid-js";

import { modelLabel } from "../lib/thread/format.ts";

export const MODELS = ["default", "opus", "sonnet", "haiku"] as const;
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

const MODEL_KEYS: Record<(typeof MODELS)[number], TranslationKey> = {
  default: "thread.model.default",
  opus: "thread.model.opus",
  sonnet: "thread.model.sonnet",
  haiku: "thread.model.haiku",
};

export interface ModelMenuProps {
  /** `model` of the thread (`default`, an alias or a full id). */
  readonly model: string;
  readonly effort?: string | undefined;
  /** Model of the last turn, to name what `default` is. */
  readonly lastModel?: string | undefined;
  readonly disabled?: boolean | undefined;
  /** Resolves true when it changed. */
  readonly onChange: (model: string, effort: string | undefined) => Promise<boolean>;
  /** Open state, when the owner opens it (`/model`, `/permissions`). Default: the menu's own. */
  readonly open?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
}

export function ModelMenu(props: ModelMenuProps): JSX.Element {
  const i18n = useI18n();
  // Always controlled: by the owner when it passes `open`, else by itself.
  const [ownOpen, setOwnOpen] = createSignal(false);
  const menuOpen = () => props.open ?? ownOpen();
  const setMenuOpen = (open: boolean) => {
    setOwnOpen(open);
    props.onOpenChange?.(open);
  };
  const [saving, setSaving] = createSignal(false);
  const nameOf = (model: string): string => {
    const key = MODEL_KEYS[model as (typeof MODELS)[number]];
    return key === undefined ? (modelLabel(model) ?? model) : i18n.t(key);
  };
  const label = createMemo(() => {
    if (props.model !== "default") return nameOf(props.model);
    return modelLabel(props.lastModel) ?? nameOf("default");
  });
  const effortLabel = (effort: string) => i18n.t(`thread.model.effort.${effort}` as TranslationKey);
  const hint = createMemo(() =>
    i18n.t("thread.model.hint", {
      model: nameOf(props.model),
      effort: props.effort === undefined ? i18n.t("thread.model.effortDefault") : effortLabel(props.effort),
    }),
  );

  const change = async (model: string, effort: string | undefined) => {
    if (saving() || (model === props.model && effort === props.effort)) return;
    setSaving(true);
    try {
      await props.onChange(model, effort);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Menu placement="top-end" open={menuOpen()} onOpenChange={setMenuOpen}>
      <MenuTrigger
        variant="ghost"
        size="sm"
        class="picker"
        title={hint()}
        aria-label={hint()}
        disabled={props.disabled === true || saving()}
        data-model={props.model}
      >
        <Icon name="sparkles" />
        <span class="ellipsis">{label()}</span>
      </MenuTrigger>
      <MenuContent class="models">
        <MenuGroup label={i18n.t("thread.model.claude")}>
          <For each={MODELS}>
            {(model) => (
              <MenuCheckboxItem
                checked={props.model === model}
                closeOnSelect
                onChange={() => void change(model, props.effort)}
              >
                {nameOf(model)}
              </MenuCheckboxItem>
            )}
          </For>
        </MenuGroup>
        <MenuGroup label={i18n.t("thread.model.effortGroup")}>
          <MenuCheckboxItem
            checked={props.effort === undefined}
            closeOnSelect
            onChange={() => void change(props.model, undefined)}
          >
            {i18n.t("thread.model.effortDefault")}
          </MenuCheckboxItem>
          <For each={EFFORTS}>
            {(effort) => (
              <MenuCheckboxItem
                checked={props.effort === effort}
                closeOnSelect
                onChange={() => void change(props.model, effort)}
              >
                {effortLabel(effort)}
              </MenuCheckboxItem>
            )}
          </For>
        </MenuGroup>
        <MenuGroup label={i18n.t("thread.model.otherAgents")}>
          <MenuItem icon="robot" disabled detail={i18n.t("thread.model.soon")}>
            {i18n.t("thread.model.codex")}
          </MenuItem>
          <MenuItem icon="robot" disabled detail={i18n.t("thread.model.soon")}>
            {i18n.t("thread.model.gemini")}
          </MenuItem>
        </MenuGroup>
      </MenuContent>
    </Menu>
  );
}
