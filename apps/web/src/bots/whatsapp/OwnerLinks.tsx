/**
 * Ligações do dono (spec M4-03 [4.3.4]): onde você fala com os bots pelo WhatsApp. Só a conversa comigo mesmo
 * (vários bots, escolhidos pelo nome no início da mensagem) e grupos onde o único humano é você (um bot por grupo).
 *
 * - `ChatLinks`: dentro da conversa aberta, um interruptor por bot ("Falar com Tess aqui") e o projeto da DM.
 * - `OwnerLinks`: a aba com todas as ligações, cada uma com "Desligar".
 */
import { useI18n } from "@disruptive/i18n";
import { Button, Icon, Switch as Toggle } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createUniqueId, For, Show } from "solid-js";

import type { WhatsAppChat, WhatsAppLink } from "../../lib/bots/whatsapp.ts";

export interface LinkBot {
  readonly id: string;
  readonly name: string;
  /** Projetos ativos do bot, na ordem do seletor. */
  readonly projects: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

export interface ChatLinksProps {
  readonly chat: WhatsAppChat;
  readonly links: readonly WhatsAppLink[];
  readonly bots: readonly LinkBot[];
  /** `chatId:botId` em andamento. */
  readonly busy: string | undefined;
  readonly onLink: (botId: string, projectId: string) => void;
  readonly onUnlink: (botId: string) => void;
}

export function ChatLinks(props: ChatLinksProps): JSX.Element {
  const i18n = useI18n();
  const linkOf = (botId: string) => props.links.find((link) => link.botId === botId);
  // Um grupo liga exatamente um bot; a conversa comigo mesmo liga vários.
  const takenBy = () => (props.chat.kind === "group" ? props.links[0]?.botId : undefined);
  const blocked = (botId: string) => takenBy() !== undefined && takenBy() !== botId;

  return (
    <section class="rt-sec wa-section" aria-label={i18n.t("whatsapp.links.inChat")}>
      <h3 class="wa-section-title">{i18n.t("whatsapp.links.inChat")}</h3>
      <p class="cap wa-section-text">
        {props.chat.kind === "self" ? i18n.t("whatsapp.links.selfHelp") : i18n.t("whatsapp.links.groupHelp")}
      </p>
      <Show when={props.bots.length > 0} fallback={<p class="cap">{i18n.t("whatsapp.links.noBots")}</p>}>
        <ul class="wa-rows">
          <For each={props.bots} keyed={(bot) => bot.id}>
            {(bot) => {
              const selectId = `wa-link-project-${createUniqueId()}`;
              let select: HTMLSelectElement | undefined;
              const linked = () => linkOf(bot().id);
              const busy = () => props.busy === `${props.chat.id}:${bot().id}`;
              const chosen = () => select?.value || linked()?.projectId || bot().projects[0]?.id;
              return (
                <li class="wa-row" data-bot={bot().id}>
                  <Toggle
                    checked={linked() !== undefined}
                    disabled={busy() || blocked(bot().id) || bot().projects.length === 0}
                    aria-label={i18n.t("whatsapp.links.toggle", { bot: bot().name })}
                    onChange={(on) => {
                      const projectId = chosen();
                      if (on && projectId !== undefined) props.onLink(bot().id, projectId);
                      if (!on) props.onUnlink(bot().id);
                    }}
                  />
                  <span class="wa-row-text">
                    <b class="ellipsis">{bot().name}</b>
                    <Show when={blocked(bot().id)}>
                      <span class="cap">{i18n.t("whatsapp.links.groupTaken")}</span>
                    </Show>
                  </span>
                  <Show when={bot().projects.length > 1}>
                    <label class="wa-row-picker" for={selectId}>
                      <span class="visually-hidden">{i18n.t("whatsapp.links.project", { bot: bot().name })}</span>
                      <select
                        id={selectId}
                        ref={(el) => {
                          select = el;
                        }}
                        class="text"
                        disabled={busy() || blocked(bot().id)}
                        value={linked()?.projectId ?? bot().projects[0]?.id ?? ""}
                        onChange={(event) => {
                          // Repetir o PUT com outro projeto troca o projeto da ligação.
                          if (linked() !== undefined) props.onLink(bot().id, event.currentTarget.value);
                        }}
                      >
                        <For each={bot().projects}>
                          {(project) => <option value={project.id}>{project.name}</option>}
                        </For>
                      </select>
                    </label>
                  </Show>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
    </section>
  );
}

export interface OwnerLinksProps {
  readonly links: readonly WhatsAppLink[];
  readonly status: "loading" | "ready" | "failed";
  readonly chatName: (link: WhatsAppLink) => string;
  readonly botName: (botId: string) => string;
  readonly projectName: (projectId: string) => string;
  readonly busy: string | undefined;
  readonly onUnlink: (link: WhatsAppLink) => void;
  readonly onRetry: () => void;
}

export function OwnerLinks(props: OwnerLinksProps): JSX.Element {
  const i18n = useI18n();
  return (
    <section class="wa-section">
      <p class="cap wa-section-text">{i18n.t("whatsapp.links.intro")}</p>
      <Show
        when={props.status !== "failed"}
        fallback={
          <div class="notice danger wa-notice" role="alert">
            <Icon name="alert-circle" />
            <span class="notice-text">{i18n.t("whatsapp.errors.links")}</span>
            <Button size="sm" variant="ghost" onClick={props.onRetry}>
              {i18n.t("whatsapp.retry")}
            </Button>
          </div>
        }
      >
        <Show
          when={props.links.length > 0}
          fallback={
            <p class="cap" role="status">
              {props.status === "loading" ? i18n.t("whatsapp.loading") : i18n.t("whatsapp.links.empty")}
            </p>
          }
        >
          <ul class="wa-rows">
            <For each={props.links} keyed={(link) => `${link.chatId}:${link.botId}`}>
              {(link) => (
                <li class="wa-row" data-link={`${link().chatId}:${link().botId}`}>
                  <span class="wa-chat-ico" aria-hidden="true">
                    <Icon name={link().chatKind === "self" ? "user" : "users"} />
                  </span>
                  <span class="wa-row-text">
                    <b class="ellipsis">{props.chatName(link())}</b>
                    <span class="cap ellipsis">
                      {i18n.t("whatsapp.links.line", {
                        bot: props.botName(link().botId),
                        project: props.projectName(link().projectId),
                      })}
                    </span>
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={props.busy === `${link().chatId}:${link().botId}`}
                    aria-label={i18n.t("whatsapp.links.unlinkLabel", {
                      bot: props.botName(link().botId),
                      chat: props.chatName(link()),
                    })}
                    onClick={() => props.onUnlink(link())}
                  >
                    {i18n.t("whatsapp.links.unlink")}
                  </Button>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Show>
    </section>
  );
}
