/**
 * Route pages for bot creation (`/bots/new`), edition (`/bots/:botId/edit`), and the DM route
 * (`/bots/:botId`).
 */
import { useI18n } from "@disruptive/i18n";
import { Button, Icon, Spinner } from "@disruptive/ui";
import { useNavigate, useParams, useSearchParams } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Match, Show, Switch, useContext } from "solid-js";
import { InboxContext } from "../lib/bots/conversation.ts";
import { OpenDecisionsContext } from "../lib/bots/decisions.ts";
import { useBotProjects, useBotRoster } from "../lib/bots/index.ts";
import { ReviewActionContext } from "./AdeSuggestionCard.tsx";
import { BotDmHead } from "./BotDmHead.tsx";
import { BotForm } from "./BotForm.tsx";
import { BotPermissions } from "./BotPermissions.tsx";
import { ClaudeLoginPanel } from "./ClaudeLogin.tsx";
import { DmPage } from "./Conversation.tsx";
import { DecisionsPage } from "./DecisionsPage.tsx";
import { OpenReview } from "./OpenReview.tsx";
import { BotSkills } from "./skills/BotSkills.tsx";

/** Decisões (`/decisions`, and the old `/approvals`): VPS items plus the local ADE requests. */
export function DesktopDecisionsPage(): JSX.Element {
  const navigate = useNavigate();
  return (
    <DecisionsPage
      onOpenBot={(botId, projectId) => navigate(`${botDmPath(botId)}?project=${encodeURIComponent(projectId)}`)}
      onOpenThread={(threadId) => navigate(`/thread/${encodeURIComponent(threadId)}`)}
    />
  );
}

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
  const botsApi = useContext(InboxContext)?.api;
  const skills = botsApi?.skills;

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
            permissionApi={roster?.permissionApi}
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
            after={
              <>
                <Show when={current().brain.kind === "claude" || current().fallback?.kind === "claude"}>
                  <ClaudeLoginPanel
                    variant="settings"
                    botId={current().id}
                    botName={current().name}
                    api={botsApi?.claudeLogin}
                    offline={roster?.state.connection === "offline"}
                  />
                </Show>
                <BotSkills botId={current().id} api={skills} />
                <BotPermissions botId={current().id} connectors={botsApi?.connectors} grants={botsApi?.grants} />
              </>
            }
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

export function BotDmPage(): JSX.Element {
  const i18n = useI18n();
  const navigate = useNavigate();
  const params = useParams<{ botId: string }>();
  const roster = useBotRoster();
  const botId = createMemo(() => decodeURIComponent(params.botId ?? ""));
  const bot = createMemo(() => roster?.byId(botId()));
  // `?draft=` (⌘K "Pedir a <bot> sobre…"): only fills the composer, never sends.
  const [query] = useSearchParams<{ project?: string; draft?: string }>();
  const [retrying, setRetrying] = createSignal(false);
  const botProjects = useBotProjects();
  // Each (bot, project) pair has its own DM: the header says which project this one belongs to.
  const projectName = createMemo(() => {
    const id = query.project;
    const project = id === undefined ? undefined : botProjects?.byId(id);
    if (project === undefined) return undefined;
    return project.personal ? i18n.t("botProjects.personal") : project.name;
  });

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
      <Match when={roster?.state.status === "loading" && !bot()}>
        <Spinner label={i18n.t("bots.sidebar.loading")} />
      </Match>
      <Match when={bot()}>
        {(current) => (
          <div class="bot-dm-page">
            <BotDmHead
              bot={current()}
              projectName={projectName()}
              onEdit={() => navigate(`/bots/${encodeURIComponent(current().id)}/edit`)}
              onSaveSwitch={async (patch) => {
                if (roster === undefined) return false;
                const result = await roster.update(current().id, patch);
                return result.ok;
              }}
            />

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

            <ReviewActionContext value={(card) => <OpenReview card={card} navigate={navigate} />}>
              <OpenDecisionsContext value={() => navigate("/decisions")}>
                <DmPage bot={current()} projectId={query.project} draft={query.draft} />
              </OpenDecisionsContext>
            </ReviewActionContext>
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
