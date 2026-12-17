/**
 * Padrão para conversas novas, por bot e projeto (spec M4-03 [4.3.4]): Bloqueado ou Rascunho (`auto` nunca é
 * padrão). Vale só para conversas que chegarem depois; mudar o padrão não mexe nas conversas que já existem.
 */
import { useI18n } from "@disruptive/i18n";
import { Button, Icon } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { For, Match, Show, Switch } from "solid-js";

import { WHATSAPP_DEFAULT_LEVELS, type WhatsAppDefault, type WhatsAppDefaultLevel } from "../../lib/bots/whatsapp.ts";
import type { LoadStatus } from "./ChatView.tsx";
import { LevelPicker } from "./LevelPicker.tsx";

export interface DefaultLevelsProps {
  readonly bots: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly defaults: Readonly<Record<string, readonly WhatsAppDefault[] | undefined>>;
  readonly status: Readonly<Record<string, LoadStatus | undefined>>;
  /** `botId:projectId` com pedido em andamento. */
  readonly busy: string | undefined;
  readonly projectName: (projectId: string) => string;
  readonly onPick: (botId: string, current: WhatsAppDefault, level: WhatsAppDefaultLevel) => void;
  readonly onRetry: (botId: string) => void;
}

export function DefaultLevels(props: DefaultLevelsProps): JSX.Element {
  const i18n = useI18n();
  return (
    <section class="wa-section">
      <p class="cap wa-section-text">{i18n.t("whatsapp.defaults.intro")}</p>
      <Show when={props.bots.length > 0} fallback={<p class="cap">{i18n.t("whatsapp.defaults.noBots")}</p>}>
        <ul class="wa-bots">
          <For each={props.bots} keyed={(bot) => bot.id}>
            {(bot) => (
              <li class="wa-bot" data-bot={bot().id}>
                <h3 class="wa-section-title">{bot().name}</h3>
                <Switch>
                  <Match when={props.status[bot().id] === "failed"}>
                    <div class="notice danger wa-notice" role="alert">
                      <Icon name="alert-circle" />
                      <span class="notice-text">{i18n.t("whatsapp.errors.defaults")}</span>
                      <Button size="sm" variant="ghost" onClick={() => props.onRetry(bot().id)}>
                        {i18n.t("whatsapp.retry")}
                      </Button>
                    </div>
                  </Match>
                  <Match when={props.defaults[bot().id] === undefined}>
                    <p class="cap" role="status">
                      {i18n.t("whatsapp.loading")}
                    </p>
                  </Match>
                  <Match when={(props.defaults[bot().id] ?? []).length === 0}>
                    <p class="cap">{i18n.t("whatsapp.defaults.noProjects")}</p>
                  </Match>
                  <Match when={true}>
                    <ul class="wa-rows">
                      <For each={props.defaults[bot().id] ?? []} keyed={(item) => item.projectId}>
                        {(item) => (
                          <li class="wa-row" data-default={`${bot().id}:${item().projectId}`}>
                            <span class="wa-row-text">
                              <b class="ellipsis">{props.projectName(item().projectId)}</b>
                            </span>
                            <LevelPicker
                              levels={WHATSAPP_DEFAULT_LEVELS}
                              value={item().level}
                              busy={props.busy === `${bot().id}:${item().projectId}`}
                              label={i18n.t("whatsapp.defaults.label", {
                                bot: bot().name,
                                project: props.projectName(item().projectId),
                              })}
                              onPick={(level) => {
                                if (level === "blocked" || level === "draft") props.onPick(bot().id, item(), level);
                              }}
                            />
                          </li>
                        )}
                      </For>
                    </ul>
                  </Match>
                </Switch>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}
