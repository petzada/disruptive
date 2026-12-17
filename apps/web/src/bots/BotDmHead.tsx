/**
 * The DM header of a bot (screen 03) and the retired-model notice under it (issue #348).
 *
 * The model shown is read from the bot itself, never from a fixed default. When the bot's model (or its fallback)
 * was retired, the bot already runs on the successor (the server maps it before `session.start`); the notice says
 * so and lets the owner save the switch, so nothing fails silently.
 */
import type { BotPatchRequest } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { BotFace, Button, Icon } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Match, Show, Switch } from "solid-js";
import { type Bot, botPresence } from "../lib/bots/index.ts";
import { UiModeSwitch } from "../shell/UiModeSwitch.tsx";
import { formatBrainLabel, formatModelName, retiredModels, retiredSwitchPatch } from "./catalog.ts";

export interface BotDmHeadProps {
  readonly bot: Bot;
  /** The project of this DM, already translated (`Pessoal` or the project's name). */
  readonly projectName?: string | undefined;
  readonly onEdit: () => void;
  /** Saves the retired → successor switch. Resolves `false` when it failed. */
  readonly onSaveSwitch: (patch: BotPatchRequest) => Promise<boolean>;
}

export function BotDmHead(props: BotDmHeadProps): JSX.Element {
  const i18n = useI18n();
  const retired = createMemo(() => retiredModels(props.bot));
  const [saving, setSaving] = createSignal(false);
  const [failed, setFailed] = createSignal(false);

  const save = async () => {
    const patch = retiredSwitchPatch(props.bot);
    if (patch === undefined || saving()) return;
    setSaving(true);
    setFailed(false);
    try {
      if (!(await props.onSaveSwitch(patch))) setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <header class="thread-head bot-head">
        <BotFace
          color={props.bot.face.color}
          accessory={props.bot.face.accessory}
          state={botPresence(props.bot.status)}
          size="lg"
          label={i18n.t("bots.status.faceLabel", {
            name: props.bot.name,
            status: i18n.t(`bots.status.${props.bot.status}` as TranslationKey),
          })}
        />
        <div class="who">
          <b class="ellipsis">{props.bot.name}</b>
          <span class="cap ellipsis">
            <Show when={props.bot.description !== ""}>{`${props.bot.description} · `}</Show>
            <span class="bot-head-model">{formatBrainLabel(props.bot.brain)}</span>
            <Show when={props.projectName}>{(name) => ` · ${i18n.t("botProjects.dm.in", { name: name() })}`}</Show>
          </span>
        </div>
        <span class="banner-spacer" />
        {/* Modo simples/Avançado no topo da tela do bot (spec M3-08 [3.8.3]). */}
        <UiModeSwitch />
        <Button size="sm" variant="secondary" icon="pencil" onClick={() => props.onEdit()}>
          {i18n.t("bots.dm.editBot")}
        </Button>
      </header>

      <Show when={retired().brain !== undefined || retired().fallback !== undefined}>
        <div class="notice warn bot-dm-banner bot-retired-banner" role="status">
          <Icon name="switch-horizontal" />
          <div class="notice-text">
            <b>{i18n.t("bots.dm.retiredTitle")}</b>{" "}
            <Switch>
              <Match when={retired().brain}>
                {(change) => (
                  <span>
                    {i18n.t("bots.dm.retiredBody", {
                      from: formatModelName(change().from),
                      to: formatModelName(change().to),
                    })}
                  </span>
                )}
              </Match>
              <Match when={retired().fallback}>
                {(change) => (
                  <span>
                    {i18n.t("bots.form.retiredFallback", {
                      from: formatModelName(change().from),
                      to: formatModelName(change().to),
                    })}
                  </span>
                )}
              </Match>
            </Switch>
            <Show when={failed()}>
              <span role="alert"> {i18n.t("bots.dm.retiredSaveFailed")}</span>
            </Show>
          </div>
          <Button size="sm" variant="secondary" loading={saving()} onClick={() => void save()}>
            {saving() ? i18n.t("bots.dm.retiredSaving") : i18n.t("bots.dm.retiredSave")}
          </Button>
        </div>
      </Show>
    </>
  );
}
