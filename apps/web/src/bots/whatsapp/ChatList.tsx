/**
 * Lista de conversas do WhatsApp com busca (spec M4-03 [4.3.4]), no padrão das linhas de bot
 * (`guide-linhas-bot.html`): ícone do tipo (você, pessoa, grupo), nome e a hora da última mensagem.
 *
 * - O nome vem do WhatsApp: conteúdo externo, sempre mostrado como texto.
 * - Teclado: setas, Home e End andam entre as conversas; Enter abre. "Carregar mais" traz a próxima página.
 */
import { useI18n } from "@disruptive/i18n";
import { Badge, Button, Icon, type IconName, Input } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createUniqueId, For, Match, Show, Switch } from "solid-js";

import type { WhatsAppChat } from "../../lib/bots/whatsapp.ts";
import { rowKeyTarget } from "../skills/SkillsPage.tsx";

const KIND_ICON: Readonly<Record<WhatsAppChat["kind"], IconName>> = {
  self: "user",
  direct: "message",
  group: "users",
};

/** O nome que a tela mostra: "Conversa comigo mesmo", o nome do contato ou do grupo, ou "Sem nome". */
export function chatLabel(
  chat: Pick<WhatsAppChat, "kind" | "name">,
  t: (key: "whatsapp.chat.self" | "whatsapp.chat.unnamed") => string,
) {
  if (chat.kind === "self") return t("whatsapp.chat.self");
  return chat.name.trim() === "" ? t("whatsapp.chat.unnamed") : chat.name;
}

export interface ChatListProps {
  readonly chats: readonly WhatsAppChat[];
  readonly status: "loading" | "ready" | "failed";
  readonly query: string;
  readonly selectedId: string | undefined;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  /** Id do painel da conversa aberta (para `aria-controls`). */
  readonly panelId: string;
  readonly onQuery: (value: string) => void;
  readonly onOpen: (chat: WhatsAppChat) => void;
  readonly onMore: () => void;
  readonly onRetry: () => void;
  /** Esc numa linha com a conversa aberta fecha a conversa. */
  readonly onEscape: () => void;
}

export function ChatList(props: ChatListProps): JSX.Element {
  const i18n = useI18n();
  const hintId = `wa-chats-hint-${createUniqueId()}`;
  const label = (chat: WhatsAppChat) => chatLabel(chat, (key) => i18n.t(key));
  const when = (chat: WhatsAppChat) => {
    if (chat.lastMessageAt === null) return "";
    const at = new Date(chat.lastMessageAt);
    if (Number.isNaN(at.getTime())) return "";
    const today = new Date();
    return at.toDateString() === today.toDateString() ? i18n.format.time(at) : i18n.format.date(at);
  };

  const onKeyDown = (event: KeyboardEvent & { currentTarget: HTMLButtonElement }) => {
    if (event.key === "Escape" && props.selectedId !== undefined) {
      event.preventDefault();
      props.onEscape();
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const list = event.currentTarget.closest(".wa-chat-list");
    const rows = list === null ? [] : Array.from(list.querySelectorAll<HTMLButtonElement>(".wa-chat"));
    const next = rowKeyTarget(event.key, rows.indexOf(event.currentTarget), rows.length);
    if (next === undefined) return;
    event.preventDefault();
    rows[next]?.focus();
  };

  return (
    <div class="wa-chats">
      <Input
        type="search"
        autocomplete="off"
        maxlength={120}
        label={i18n.t("whatsapp.chats.search")}
        placeholder={i18n.t("whatsapp.chats.searchPlaceholder")}
        value={props.query}
        onInput={(event) => props.onQuery(event.currentTarget.value)}
      />
      <Switch>
        <Match when={props.status === "failed"}>
          <div class="notice danger wa-notice" role="alert">
            <Icon name="alert-circle" />
            <span class="notice-text">{i18n.t("whatsapp.errors.chats")}</span>
            <Button size="sm" variant="ghost" onClick={props.onRetry}>
              {i18n.t("whatsapp.retry")}
            </Button>
          </div>
        </Match>
        <Match when={props.status === "loading" && props.chats.length === 0}>
          <p class="cap" role="status">
            {i18n.t("whatsapp.loading")}
          </p>
        </Match>
        <Match when={props.chats.length === 0}>
          <p class="cap wa-chats-empty" role="status">
            {props.query.trim() === "" ? i18n.t("whatsapp.chats.empty") : i18n.t("whatsapp.chats.noMatch")}
          </p>
        </Match>
        <Match when={true}>
          <p id={hintId} class="visually-hidden">
            {i18n.t("whatsapp.chats.keyboardHint")}
          </p>
          <ul class="wa-chat-list" aria-label={i18n.t("whatsapp.chats.title")} aria-describedby={hintId}>
            <For each={props.chats}>
              {(chat) => (
                <li>
                  <button
                    type="button"
                    class={["wa-chat", { selected: props.selectedId === chat.id }]}
                    data-chat={chat.id}
                    aria-expanded={props.selectedId === chat.id ? "true" : "false"}
                    aria-controls={props.selectedId === chat.id ? props.panelId : undefined}
                    onClick={() => props.onOpen(chat)}
                    onKeyDown={onKeyDown}
                  >
                    <span class="wa-chat-ico" aria-hidden="true">
                      <Icon name={KIND_ICON[chat.kind]} />
                    </span>
                    <span class="wa-chat-text">
                      <span class="ellipsis wa-chat-name">{label(chat)}</span>
                      <span class="cap ellipsis">
                        {i18n.t(`whatsapp.chat.kind.${chat.kind}`)}
                        <Show
                          when={chat.kind === "group" && chat.ownerOnly}
                        >{` · ${i18n.t("whatsapp.chat.ownerOnly")}`}</Show>
                      </span>
                    </span>
                    <Show when={when(chat) !== ""}>
                      <span class="cap wa-chat-when">{when(chat)}</span>
                    </Show>
                    <Show when={chat.kind === "self"}>
                      <Badge>{i18n.t("whatsapp.chat.you")}</Badge>
                    </Show>
                  </button>
                </li>
              )}
            </For>
          </ul>
          <Show when={props.hasMore}>
            <Button size="sm" variant="ghost" disabled={props.loadingMore} onClick={props.onMore}>
              {props.loadingMore ? i18n.t("whatsapp.loading") : i18n.t("whatsapp.chats.more")}
            </Button>
          </Show>
        </Match>
      </Switch>
    </div>
  );
}
