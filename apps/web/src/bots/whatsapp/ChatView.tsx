/**
 * Conversa aberta do WhatsApp, só leitura (spec M4-03 [4.3.4]), no painel lateral das Rotinas (`rt-detail`).
 *
 * - Conversa de terceiros: o nível de cada bot (por projeto) com o `LevelPicker`, os rascunhos esperando você e as
 *   mensagens. Conversa do dono (comigo mesmo ou grupo só seu): as ligações com os bots no lugar dos níveis.
 * - Mensagens, nomes e remetentes são conteúdo externo: só texto, nunca HTML; mídia aparece como "[imagem]" etc.,
 *   sem baixar nada. Nada aqui envia mensagem.
 * - Foco: ao abrir, vai ao título; `Esc` ou o botão de fechar devolvem o foco à conversa na lista.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, type IconName } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, For, Match, Show, Switch } from "solid-js";

import {
  isOwnerChat,
  WHATSAPP_LEVELS,
  type WhatsAppChat,
  type WhatsAppChatScope,
  type WhatsAppLevel,
  type WhatsAppMessage,
} from "../../lib/bots/whatsapp.ts";
import { chatLabel } from "./ChatList.tsx";
import { LevelPicker } from "./LevelPicker.tsx";

const KIND_ICON: Readonly<Record<WhatsAppChat["kind"], IconName>> = { self: "user", direct: "message", group: "users" };

export type LoadStatus = "loading" | "ready" | "failed";

export interface ChatViewProps {
  readonly id: string;
  readonly titleId: string;
  readonly chat: WhatsAppChat;
  /** Da mais nova para a mais antiga, como o servidor manda. */
  readonly messages: readonly WhatsAppMessage[];
  readonly messagesStatus: LoadStatus;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly scopes: readonly WhatsAppChatScope[];
  readonly scopesStatus: LoadStatus;
  /** `botId:projectId` com pedido em andamento. */
  readonly scopeBusy: string | undefined;
  readonly notice: TranslationKey | undefined;
  readonly botName: (botId: string) => string;
  readonly projectName: (projectId: string) => string;
  /** Rascunhos de resposta a esta conversa esperando você (cartões de Decisões). */
  readonly drafts?: JSX.Element | undefined;
  /** Ligações com os bots (só em conversa do dono). */
  readonly links?: JSX.Element | undefined;
  readonly onLevel: (scope: WhatsAppChatScope, level: WhatsAppLevel) => void;
  readonly onOlder: () => void;
  readonly onRetry: () => void;
  readonly onClose: () => void;
}

export function ChatView(props: ChatViewProps): JSX.Element {
  const i18n = useI18n();
  const name = () => chatLabel(props.chat, (key) => i18n.t(key));
  const ordered = createMemo(() => [...props.messages].reverse());
  const sender = (message: WhatsAppMessage) => {
    if (message.fromMe) return i18n.t("whatsapp.message.you");
    const value = message.senderName?.trim() ?? "";
    return value === "" ? name() : value;
  };
  const time = (iso: string) => {
    const at = new Date(iso);
    return Number.isNaN(at.getTime()) ? "" : i18n.format.dateTime(at);
  };

  return (
    <aside
      id={props.id}
      class="rt-detail wa-detail"
      aria-labelledby={props.titleId}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        props.onClose();
      }}
    >
      <div class="rt-detail-head">
        <span class="wa-chat-ico" aria-hidden="true">
          <Icon name={KIND_ICON[props.chat.kind]} />
        </span>
        <div class="rt-detail-who">
          <h2 id={props.titleId} tabindex="-1">
            {name()}
          </h2>
          <span class="cap">
            {i18n.t(`whatsapp.chat.kind.${props.chat.kind}`)}
            <Show when={props.chat.kind === "group" && props.chat.ownerOnly}>
              {` · ${i18n.t("whatsapp.chat.ownerOnly")}`}
            </Show>
          </span>
        </div>
        <Button
          size="sm"
          variant="ghost"
          icon="x"
          aria-label={i18n.t("whatsapp.chat.close")}
          onClick={() => props.onClose()}
        />
      </div>

      <Show when={props.notice}>
        {(key) => (
          <div class="notice warn wa-notice" role="status">
            <Icon name="alert-triangle" />
            <span class="notice-text">{i18n.t(key())}</span>
          </div>
        )}
      </Show>

      <Show
        when={isOwnerChat(props.chat)}
        fallback={
          <section class="rt-sec wa-section" aria-label={i18n.t("whatsapp.levels.title")}>
            <h3 class="wa-section-title">{i18n.t("whatsapp.levels.title")}</h3>
            <p class="cap wa-section-text">{i18n.t("whatsapp.levels.help")}</p>
            <Switch>
              <Match when={props.scopesStatus === "failed"}>
                <div class="notice danger wa-notice" role="alert">
                  <Icon name="alert-circle" />
                  <span class="notice-text">{i18n.t("whatsapp.errors.scopes")}</span>
                  <Button size="sm" variant="ghost" onClick={props.onRetry}>
                    {i18n.t("whatsapp.retry")}
                  </Button>
                </div>
              </Match>
              <Match when={props.scopesStatus === "loading" && props.scopes.length === 0}>
                <p class="cap" role="status">
                  {i18n.t("whatsapp.loading")}
                </p>
              </Match>
              <Match when={props.scopes.length === 0}>
                <p class="cap">{i18n.t("whatsapp.levels.noBots")}</p>
              </Match>
              <Match when={true}>
                <ul class="wa-rows">
                  <For each={props.scopes} keyed={(scope) => `${scope.botId}:${scope.projectId}`}>
                    {(scope) => (
                      <li class="wa-row wa-scope" data-scope={`${scope().botId}:${scope().projectId}`}>
                        <span class="wa-row-text">
                          <b class="ellipsis">{props.botName(scope().botId)}</b>
                          <span class="cap ellipsis">{props.projectName(scope().projectId)}</span>
                        </span>
                        <LevelPicker
                          levels={WHATSAPP_LEVELS}
                          value={scope().level}
                          busy={props.scopeBusy === `${scope().botId}:${scope().projectId}`}
                          label={i18n.t("whatsapp.levels.label", {
                            bot: props.botName(scope().botId),
                            project: props.projectName(scope().projectId),
                          })}
                          onPick={(level) => props.onLevel(scope(), level)}
                        />
                      </li>
                    )}
                  </For>
                </ul>
                <p class="cap wa-section-text">{i18n.t("whatsapp.levels.legend")}</p>
              </Match>
            </Switch>
          </section>
        }
      >
        {props.links}
      </Show>

      {props.drafts}

      <section class="rt-sec wa-section" aria-label={i18n.t("whatsapp.messages.title")}>
        <h3 class="wa-section-title">{i18n.t("whatsapp.messages.title")}</h3>
        <p class="cap wa-section-text">{i18n.t("whatsapp.messages.untrusted")}</p>
        <Show when={props.hasOlder}>
          <Button size="sm" variant="ghost" disabled={props.loadingOlder} onClick={props.onOlder}>
            {props.loadingOlder ? i18n.t("whatsapp.loading") : i18n.t("whatsapp.messages.older")}
          </Button>
        </Show>
        <Switch>
          <Match when={props.messagesStatus === "failed"}>
            <div class="notice danger wa-notice" role="alert">
              <Icon name="alert-circle" />
              <span class="notice-text">{i18n.t("whatsapp.errors.messages")}</span>
              <Button size="sm" variant="ghost" onClick={props.onRetry}>
                {i18n.t("whatsapp.retry")}
              </Button>
            </div>
          </Match>
          <Match when={props.messagesStatus === "loading" && props.messages.length === 0}>
            <p class="cap" role="status">
              {i18n.t("whatsapp.loading")}
            </p>
          </Match>
          <Match when={props.messages.length === 0}>
            <p class="cap">{i18n.t("whatsapp.messages.empty")}</p>
          </Match>
          <Match when={true}>
            <ol class="wa-msgs">
              <For each={ordered()}>
                {(message) => (
                  <li class={["wa-msg", { mine: message.fromMe }]} data-message={message.id}>
                    <span class="cap wa-msg-meta">
                      <b class="wa-msg-sender">{sender(message)}</b>
                      {` · ${time(message.sentAt)}`}
                    </span>
                    <Show when={message.kind !== "text"}>
                      <span class="cap wa-msg-media">
                        {i18n.t(`whatsapp.message.media.${message.kind}` as TranslationKey)}
                      </span>
                    </Show>
                    <Show when={message.text !== ""}>
                      <p class="wa-msg-text">{message.text}</p>
                    </Show>
                  </li>
                )}
              </For>
            </ol>
          </Match>
        </Switch>
      </section>
    </aside>
  );
}
