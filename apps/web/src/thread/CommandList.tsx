/**
 * The list of `/` (spec m1/04 §Composer; same piece as the `@` list, design/guide-mencao.html): the
 * disruptive's commands and Claude Code's commands and skills, grouped by where they come from. It is
 * the listbox of the composer's combobox: the focus stays in the text box, which moves the active
 * option (`aria-activedescendant`); each group is a `group` labelled by its heading. The mouse picks
 * too (without taking the focus).
 *
 * Names and descriptions of commands come from the user's files: they are shown as text only.
 */
import type { BuiltinCommand, CommandSource, SlashCommand } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Icon, type IconName, Spinner } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, For, Match, Show, Switch } from "solid-js";

import { groupCommands } from "../lib/composer/commands.ts";

export interface CommandListState {
  readonly open: boolean;
  /** What was typed after the `/`. */
  readonly query: string;
  /** The matching commands, in display order. */
  readonly items: ReadonlyArray<SlashCommand>;
  /** Index of the active option, -1 for none. */
  readonly active: number;
  readonly loading: boolean;
  readonly failed: boolean;
}

export interface CommandListProps {
  readonly id: string;
  readonly optionId: (index: number) => string;
  readonly state: CommandListState;
  readonly onPick: (command: SlashCommand) => void;
  readonly onHover: (index: number) => void;
}

const GROUP_KEYS: Readonly<Record<CommandSource, TranslationKey>> = {
  builtin: "thread.commands.group.builtin",
  project: "thread.commands.group.project",
  user: "thread.commands.group.user",
  plugin: "thread.commands.group.plugin",
  claude: "thread.commands.group.claude",
};

const BUILTIN_ICONS: Readonly<Record<BuiltinCommand, IconName>> = {
  clear: "square-rounded-plus",
  compact: "arrows-minimize",
  model: "sparkles",
  permissions: "shield",
  review: "file-diff",
};

/** The icon of a command: the built-in's own, a bolt for skills, a terminal for the rest. */
export function commandIcon(command: SlashCommand): IconName {
  if (command.source === "builtin") return BUILTIN_ICONS[command.name as BuiltinCommand] ?? "terminal-2";
  if (command.kind === "skill") return "bolt";
  return command.source === "claude" ? "sparkles" : "terminal-2";
}

export function CommandList(props: CommandListProps): JSX.Element {
  const i18n = useI18n();
  const groups = createMemo(() => groupCommands(props.state.items));
  const describe = (command: SlashCommand) =>
    command.source === "builtin"
      ? i18n.t(`thread.commands.builtin.${command.name}` as TranslationKey)
      : command.description;
  // The active option stays in view while the keyboard moves it.
  createEffect(
    () => props.state.active,
    (active) => {
      if (active < 0) return;
      document.getElementById(props.optionId(active))?.scrollIntoView?.({ block: "nearest" });
    },
  );

  return (
    <div class="mention-pop command-pop" role="presentation">
      <div class="mention-head" aria-hidden="true">
        <span>
          {props.state.query === ""
            ? i18n.t("thread.commands.title")
            : i18n.t("thread.commands.titleQuery", { query: props.state.query })}
        </span>
        <Show when={props.state.loading}>
          <Spinner />
        </Show>
      </div>
      <div
        class="mention-list"
        id={props.id}
        role="listbox"
        aria-label={i18n.t("thread.commands.label")}
        aria-busy={props.state.loading ? "true" : "false"}
        onMouseDown={(event) => event.preventDefault()}
      >
        <For each={groups()}>
          {(group) => (
            // biome-ignore lint/a11y/useSemanticElements: a group of options inside a listbox (ARIA listbox pattern), not a form fieldset
            <div role="group" aria-labelledby={`${props.id}-${group.source}`}>
              <div class="command-grp" id={`${props.id}-${group.source}`} role="presentation">
                {i18n.t(GROUP_KEYS[group.source])}
              </div>
              <For each={group.items}>
                {(entry) => (
                  // biome-ignore lint/a11y/useKeyWithClickEvents: the keys go to the combobox (the text box), as the pattern says
                  <div
                    id={props.optionId(entry.index)}
                    role="option"
                    tabindex={-1}
                    class={["mention-opt", "command-opt", { active: entry.index === props.state.active }]}
                    aria-selected={entry.index === props.state.active ? "true" : "false"}
                    data-command={entry.command.name}
                    data-source={entry.command.source}
                    onMouseMove={() => {
                      if (entry.index !== props.state.active) props.onHover(entry.index);
                    }}
                    onClick={() => props.onPick(entry.command)}
                  >
                    <Icon name={commandIcon(entry.command)} />
                    <span class="command-name">/{entry.command.name}</span>
                    <Show when={entry.command.argumentHint}>
                      {(hint) => <span class="command-hint">{hint()}</span>}
                    </Show>
                    <span class="command-desc" title={describe(entry.command)}>
                      {describe(entry.command)}
                    </span>
                  </div>
                )}
              </For>
            </div>
          )}
        </For>
      </div>
      <Switch>
        <Match when={props.state.failed}>
          <p class="mention-empty" role="status">
            {i18n.t("thread.commands.failed")}
          </p>
        </Match>
        <Match when={!props.state.loading && props.state.items.length === 0}>
          <p class="mention-empty" role="status">
            {i18n.t("thread.commands.none", { query: props.state.query })}
          </p>
        </Match>
      </Switch>
    </div>
  );
}
