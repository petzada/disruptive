/**
 * Route pages for bot creation (`/bots/new`), edition (`/bots/:botId/edit`), and the DM route
 * placeholder (`/bots/:botId`, full conversation timeline arrives in #170).
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { BotFace, Button, Icon, Spinner } from "@disruptive/ui";
import { useNavigate, useParams } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Match, Show, Switch } from "solid-js";

import { botPresence, useBotRoster } from "../lib/bots/index.ts";
import { BotForm } from "./BotForm.tsx";
import { formatBrainLabel } from "./catalog.ts";

export function botDmPath(botId: string, conversationId?: string): string {
  const base = `/bots/${encodeURIComponent(botId)}`;
  return conversationId === undefined ? base : `${base}?dm=${encodeURIComponent(conversationId)}`;
}

export function NewBotPage(): JSX.Element {
  const navigate = useNavigate();
  const roster = useBotRoster();

  return (
    <BotForm
      mode="create"
      existingBots={roster?.state.items ?? []}
      connection={roster?.state.connection ?? "offline"}
      onSubmitCreate={(input) =>
        roster === undefined ? Promise.resolve({ ok: false, error: { code: "unavailable" } }) : roster.create(input)
      }
      onRetryProvision={(botId) =>
        roster === undefined
          ? Promise.resolve({ ok: false, error: { code: "unavailable" } })
          : roster.retryProvision(botId)
      }
      onOpenDm={(botId, conversationId) => navigate(botDmPath(botId, conversationId))}
      onCancel={() => navigate("/")}
    />
  );
}

export function EditBotPage(): JSX.Element {
  const i18n = useI18n();
  const navigate = useNavigate();
  const params = useParams<{ botId: string }>();
  const roster = useBotRoster();
  const botId = createMemo(() => decodeURIComponent(params.botId ?? ""));
  const bot = createMemo(() => roster?.byId(botId()));

  return (
    <Switch>
      <Match when={roster?.state.status === "loading" && bot() === undefined}>
        <div class="bot-empty-page" role="status">
          <Spinner label={i18n.t("bots.sidebar.loading")} />
          <span class="muted small">{i18n.t("bots.sidebar.loading")}</span>
        </div>
      </Match>
      <Match when={bot()}>
        {(current) => (
          <BotForm
            mode="edit"
            bot={current()}
            existingBots={roster?.state.items ?? []}
            connection={roster?.state.connection ?? "offline"}
            onSubmitUpdate={(id, patch) =>
              roster === undefined
                ? Promise.resolve({ ok: false, error: { code: "unavailable" } })
                : roster.update(id, patch)
            }
            onRetryProvision={(id) =>
              roster === undefined
                ? Promise.resolve({ ok: false, error: { code: "unavailable" } })
                : roster.retryProvision(id)
            }
            onOpenDm={(id) => navigate(botDmPath(id))}
            onCancel={() => navigate(botDmPath(current().id))}
          />
        )}
      </Match>
      <Match when={true}>
        <div class="bot-empty-page">
          <Icon name="robot" />
          <h1>{i18n.t("bots.form.notFound")}</h1>
          <Button variant="secondary" onClick={() => navigate("/bots/new")}>
            {i18n.t("bots.dm.newBot")}
          </Button>
        </div>
      </Match>
    </Switch>
  );
}

/** Placeholder DM page opened after creating/selecting a bot (full DM streaming is issue #170). */
export function BotDmPlaceholderPage(): JSX.Element {
  const i18n = useI18n();
  const navigate = useNavigate();
  const params = useParams<{ botId: string }>();
  const roster = useBotRoster();
  const botId = createMemo(() => decodeURIComponent(params.botId ?? ""));
  const bot = createMemo(() => roster?.byId(botId()));
  const [retrying, setRetrying] = createSignal(false);

  const retry = async () => {
    const current = bot();
    if (current === undefined || roster === undefined || retrying()) return;
    setRetrying(true);
    try {
      await roster.retryProvision(current.id);
    } finally {
      setRetrying(false);
    }
  };

  return (
    <Switch>
      <Match when={bot()}>
        {(current) => (
          <div class="bot-dm-page">
            <header class="thread-head bot-head">
              <BotFace
                color={current().face.color}
                accessory={current().face.accessory}
                state={botPresence(current().status)}
                size="lg"
                label={i18n.t("bots.status.faceLabel", {
                  name: current().name,
                  status: i18n.t(`bots.status.${current().status}` as TranslationKey),
                })}
              />
              <div class="who">
                <b class="ellipsis">{current().name}</b>
                <span class="cap ellipsis">
                  <Show when={current().description !== ""} fallback={formatBrainLabel(current().brain)}>
                    {current().description}
                  </Show>
                </span>
              </div>
              <span class="banner-spacer" />
              <Button
                size="sm"
                variant="secondary"
                icon="pencil"
                onClick={() => navigate(`/bots/${encodeURIComponent(current().id)}/edit`)}
              >
                {i18n.t("bots.dm.editBot")}
              </Button>
            </header>

            <Show when={current().status === "failed"}>
              <div class="notice danger bot-dm-banner" role="alert">
                <Icon name="alert-circle" />
                <div class="notice-text">
                  <b>{i18n.t("bots.form.provisionFailedTitle")}</b>
                  <span> {i18n.t("bots.form.provisionFailedBody")}</span>
                </div>
                <Button size="sm" variant="secondary" loading={retrying()} onClick={() => void retry()}>
                  {retrying() ? i18n.t("bots.form.provisionRetrying") : i18n.t("bots.form.provisionRetry")}
                </Button>
              </div>
            </Show>

            <div class="bot-empty-page">
              <BotFace
                color={current().face.color}
                accessory={current().face.accessory}
                state={botPresence(current().status)}
                size="xl"
                decorative
              />
              <h1>{i18n.t("bots.dm.placeholderTitle", { name: current().name })}</h1>
              <p class="muted small bot-dm-placeholder-body">{i18n.t("bots.dm.placeholderBody")}</p>
            </div>
          </div>
        )}
      </Match>
      <Match when={true}>
        <div class="bot-empty-page">
          <Icon name="robot" />
          <h1>{i18n.t("bots.form.notFound")}</h1>
          <Button variant="secondary" onClick={() => navigate("/bots/new")}>
            {i18n.t("bots.dm.newBot")}
          </Button>
        </div>
      </Match>
    </Switch>
  );
}
