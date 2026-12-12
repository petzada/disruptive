/**
 * Ajustes › Atalhos (screen 13; spec m1/08: the list of screen 13, read only in M1). A search filters
 * by action or key.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Icon, Kbd } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js";

export interface Shortcut {
  /** `settings.shortcuts.actions.<id>`. */
  readonly id: string;
  /** Keys pressed together. */
  readonly keys: ReadonlyArray<string>;
  /** "1 a 9": the last key is a range end. */
  readonly rangeTo?: string;
}

export interface ShortcutGroup {
  /** `settings.shortcuts.groups.<id>`. */
  readonly id: string;
  readonly items: ReadonlyArray<Shortcut>;
}

/** The shortcuts of screen 13, in its order. */
export const SHORTCUT_GROUPS: ReadonlyArray<ShortcutGroup> = [
  {
    id: "general",
    items: [
      { id: "search", keys: ["Ctrl", "K"] },
      { id: "newSession", keys: ["Ctrl", "N"] },
      { id: "approvals", keys: ["Ctrl", "Shift", "A"] },
      { id: "settings", keys: ["Ctrl", ","] },
      { id: "sidebar", keys: ["Ctrl", "B"] },
      { id: "panel", keys: ["Ctrl", "J"] },
    ],
  },
  {
    id: "tabs",
    items: [
      { id: "nextTab", keys: ["Ctrl", "Tab"] },
      { id: "previousTab", keys: ["Ctrl", "Shift", "Tab"] },
      { id: "closeTab", keys: ["Ctrl", "W"] },
      { id: "goToTab", keys: ["Ctrl", "1"], rangeTo: "9" },
    ],
  },
  {
    id: "conversation",
    items: [
      { id: "send", keys: ["Enter"] },
      { id: "newLine", keys: ["Shift", "Enter"] },
      { id: "stop", keys: ["Esc"] },
      { id: "switchModel", keys: ["Ctrl", "M"] },
      { id: "mention", keys: ["@"] },
    ],
  },
  {
    id: "approvals",
    items: [
      { id: "approve", keys: ["Ctrl", "Enter"] },
      { id: "deny", keys: ["Ctrl", "Backspace"] },
      { id: "nextPrevious", keys: ["J", "K"] },
    ],
  },
  {
    id: "review",
    items: [
      { id: "markSeen", keys: ["V"] },
      { id: "comment", keys: ["C"] },
      { id: "openPr", keys: ["Ctrl", "Shift", "P"] },
    ],
  },
];

const normalize = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim();

export function ShortcutsSection(): JSX.Element {
  const i18n = useI18n();
  const searchId = `set-keys-search-${createUniqueId()}`;
  const [query, setQuery] = createSignal("");
  const label = (item: Shortcut) => i18n.t(`settings.shortcuts.actions.${item.id}` as TranslationKey);
  const keysText = (item: Shortcut) => [...item.keys, ...(item.rangeTo === undefined ? [] : [item.rangeTo])].join(" ");
  const groups = createMemo(() => {
    const wanted = normalize(query());
    if (wanted === "") return SHORTCUT_GROUPS;
    return SHORTCUT_GROUPS.map((group) => ({
      ...group,
      items: group.items.filter(
        (item) => normalize(label(item)).includes(wanted) || normalize(keysText(item)).includes(wanted),
      ),
    })).filter((group) => group.items.length > 0);
  });

  return (
    <>
      <h1 class="set-title">{i18n.t("settings.shortcuts.title")}</h1>
      <p class="muted set-lead">{i18n.t("settings.shortcuts.intro")}</p>
      <div class="vault-bar">
        <label class="text search set-search" for={searchId}>
          <Icon name="search" />
          <input
            id={searchId}
            type="search"
            class="text-control"
            placeholder={i18n.t("settings.shortcuts.search")}
            aria-label={i18n.t("settings.shortcuts.search")}
            value={query()}
            onInput={(event) => setQuery(event.currentTarget.value)}
          />
        </label>
      </div>
      <Show
        when={groups().length > 0}
        fallback={<p class="muted set-empty">{i18n.t("settings.shortcuts.empty", { query: query().trim() })}</p>}
      >
        <table class="ktable keys-t">
          <caption class="visually-hidden">{i18n.t("settings.shortcuts.title")}</caption>
          <colgroup>
            <col />
            <col class="keys-col" />
          </colgroup>
          <For each={groups()}>
            {(group) => (
              <tbody>
                <tr class="grp">
                  <th colspan={2} scope="colgroup">
                    {i18n.t(`settings.shortcuts.groups.${group.id}` as TranslationKey)}
                  </th>
                </tr>
                <For each={group.items}>
                  {(item) => (
                    <tr class="row">
                      <td>{label(item)}</td>
                      <td class="keys">
                        <For each={item.keys}>{(key) => <Kbd>{key}</Kbd>}</For>
                        <Show when={item.rangeTo}>
                          {(to) => (
                            <>
                              {" "}
                              {i18n.t("settings.shortcuts.to")} <Kbd>{to()}</Kbd>
                            </>
                          )}
                        </Show>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            )}
          </For>
        </table>
      </Show>
    </>
  );
}
