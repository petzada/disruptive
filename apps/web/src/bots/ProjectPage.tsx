/**
 * Bot project page (spec M3-04 [3.4.3], `/bot-projects/:projectId` and `/bot-projects/new`): name,
 * description and context (with the warning not to paste keys), linked bots, repositories, a safe summary of
 * the vault secrets granted to the project (names and types, never values), shared memory, archive and
 * shortcuts. Everything that comes from the server is shown as text.
 *
 * Simple mode (spec M3-08 [3.8.3]) hides the secrets summary; Advanced shows it. Only visual.
 */

import {
  BOT_PROJECT_CONTEXT_MAX_LENGTH,
  BOT_PROJECT_DESCRIPTION_MAX_LENGTH,
  BOT_PROJECT_NAME_MAX_LENGTH,
  PROJECT_MEMORY_CONTENT_MAX_LENGTH,
} from "@disruptive/contracts";
import type { BotsErrorCode } from "@disruptive/desktop";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Badge, BotFace, Button, Icon, Input, Spinner, Textarea } from "@disruptive/ui";
import { useNavigate, useParams } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  createStore,
  createUniqueId,
  For,
  Match,
  Show,
  Switch,
  useContext,
} from "solid-js";
import { botPresence } from "../lib/bots/api.ts";
import { InboxContext } from "../lib/bots/conversation.ts";
import {
  type BotProject,
  type ProjectMemoryItem,
  type ProjectResult,
  REPO_PATTERN,
  useBotProjects,
} from "../lib/bots/projects.ts";
import { useBotRoster } from "../lib/bots/roster.ts";
import type { Secret } from "../lib/bots/vault.ts";
import { useUiMode } from "../lib/prefs/uiMode.ts";
import { SetSection } from "../settings/parts.tsx";
import { settingsPath } from "../settings/sections.ts";
import { botProjectDmPath } from "../shell/sidebar/BotsSection.tsx";
import { SimpleModeHint, UiModeSwitch } from "../shell/UiModeSwitch.tsx";
import "../settings/settings.css";

export type ProjectAction = "save" | "create" | "archive" | "link" | "unlink" | "repo" | "memory";

/** Clear message for a failed project request (409 by cause, 403 Pessoal, offline). */
export function projectErrorKey(code: BotsErrorCode, action: ProjectAction): TranslationKey {
  switch (code) {
    case "conflict":
      if (action === "save" || action === "create") return "botProjects.errors.nameTaken";
      if (action === "link") return "botProjects.errors.linked";
      if (action === "repo") return "botProjects.errors.repoTaken";
      return "botProjects.errors.changed";
    case "forbidden":
      return action === "unlink" ? "botProjects.errors.personalUnlink" : "botProjects.errors.forbidden";
    case "not_found":
      return "botProjects.errors.notFound";
    case "invalid_input":
      return "botProjects.errors.invalid";
    case "unavailable":
    case "network":
    case "not_paired":
      return "botProjects.errors.offline";
    default:
      return "botProjects.errors.generic";
  }
}

type Section = "about" | "bots" | "repos" | "memory" | "head";
type Feedback = { readonly section: Section; readonly key: TranslationKey; readonly ok?: boolean };

function Notice(props: { feedback: Feedback | undefined; section: Section }): JSX.Element {
  const i18n = useI18n();
  return (
    <Show when={props.feedback?.section === props.section ? props.feedback : undefined}>
      {(current) => (
        <Show
          when={current().ok === true}
          fallback={
            <div class="notice danger bp-notice" role="alert">
              <Icon name="alert-circle" />
              <span class="notice-text">{i18n.t(current().key)}</span>
            </div>
          }
        >
          <p class="cap bp-notice" role="status">
            {i18n.t(current().key)}
          </p>
        </Show>
      )}
    </Show>
  );
}

function ContextWarning(): JSX.Element {
  const i18n = useI18n();
  const navigate = useContext(ProjectNavigate);
  return (
    <div class="notice bp-notice">
      <Icon name="key" />
      <span class="notice-text">{i18n.t("botProjects.about.contextWarning")}</span>
      <Button size="sm" variant="ghost" onClick={() => navigate(settingsPath("keys"))}>
        {i18n.t("botProjects.about.openVault")}
      </Button>
    </div>
  );
}

/** Navigation of the page, injected so the screen also renders outside the router (tests, gallery). */
export const ProjectNavigate = createContext<(path: string) => void>(() => {});

export function ProjectPage(): JSX.Element {
  const params = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  return (
    <ProjectNavigate value={(path) => navigate(path)}>
      <ProjectScreen id={decodeURIComponent(params.projectId ?? "")} />
    </ProjectNavigate>
  );
}

/** `/bot-projects/new` creates; any other id shows that project. */
export function ProjectScreen(props: { id: string }): JSX.Element {
  return (
    <Show when={props.id !== "new"} fallback={<NewProjectPage />}>
      <ProjectDetail id={props.id} />
    </Show>
  );
}

function NewProjectPage(): JSX.Element {
  const i18n = useI18n();
  const navigate = useContext(ProjectNavigate);
  const store = useBotProjects();
  const [name, setName] = createSignal("");
  const [description, setDescription] = createSignal("");
  const [context, setContext] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [tried, setTried] = createSignal(false);
  const [feedback, setFeedback] = createSignal<Feedback>();

  const submit = async () => {
    setTried(true);
    if (busy() || name().trim() === "" || store === undefined) return;
    setBusy(true);
    setFeedback(undefined);
    const result = await store.mutate(
      (api) =>
        api.create({
          name: name().trim(),
          ...(description() === "" ? {} : { description: description() }),
          ...(context() === "" ? {} : { context: context() }),
        }),
      "list",
    );
    setBusy(false);
    if (result.ok) navigate(`/bot-projects/${encodeURIComponent(result.data.id)}`);
    else setFeedback({ section: "about", key: projectErrorKey(result.error.code, "create") });
  };

  return (
    <div class="ap-page bp-page">
      <header class="thread-head ap-page-head">
        <Icon name="folder-plus" />
        <div class="who">
          <b>{i18n.t("botProjects.page.newTitle")}</b>
        </div>
      </header>
      <div class="ap-scroll">
        <div class="set-col">
          <p class="muted set-lead">{i18n.t("botProjects.page.newLead")}</p>
          <SetSection title={i18n.t("botProjects.about.section")}>
            <form
              class="bp-form"
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <Input
                label={i18n.t("botProjects.about.name")}
                value={name()}
                maxlength={BOT_PROJECT_NAME_MAX_LENGTH}
                required
                error={tried() && name().trim() === "" ? i18n.t("botProjects.about.nameRequired") : undefined}
                onInput={(event) => setName(event.currentTarget.value)}
              />
              <Textarea
                label={i18n.t("botProjects.about.description")}
                value={description()}
                maxlength={BOT_PROJECT_DESCRIPTION_MAX_LENGTH}
                showCount
                onInput={(event) => setDescription(event.currentTarget.value)}
              />
              <Textarea
                label={i18n.t("botProjects.about.context")}
                help={i18n.t("botProjects.about.contextHelp")}
                value={context()}
                maxlength={BOT_PROJECT_CONTEXT_MAX_LENGTH}
                onInput={(event) => setContext(event.currentTarget.value)}
              />
              <ContextWarning />
              <Notice feedback={feedback()} section="about" />
              <div class="card-actions">
                <Button type="submit" variant="primary" loading={busy()}>
                  {i18n.t("botProjects.about.create")}
                </Button>
                <Button variant="ghost" onClick={() => navigate("/")}>
                  {i18n.t("botProjects.about.cancel")}
                </Button>
              </div>
            </form>
          </SetSection>
        </div>
      </div>
    </div>
  );
}

function ProjectDetail(props: { id: string }): JSX.Element {
  const i18n = useI18n();
  const navigate = useContext(ProjectNavigate);
  const store = useBotProjects();
  const project = createMemo(() => store?.byId(props.id));
  const status = () => store?.state.status ?? "idle";
  return (
    <Switch>
      <Match when={project()}>{(current) => <ProjectView project={current()} />}</Match>
      <Match when={status() === "loading" || status() === "idle"}>
        <div class="bot-empty-page" role="status">
          <Spinner label={i18n.t("botProjects.page.loading")} />
          <span class="muted small">{i18n.t("botProjects.page.loading")}</span>
        </div>
      </Match>
      <Match when={status() === "error"}>
        <div class="bot-empty-page" role="alert">
          <Icon name="alert-circle" />
          <h1>{i18n.t("botProjects.page.loadFailed")}</h1>
          <Button variant="secondary" onClick={() => void store?.load()}>
            {i18n.t("botProjects.page.retry")}
          </Button>
        </div>
      </Match>
      <Match when={true}>
        <div class="bot-empty-page">
          <Icon name="folder" />
          <h1>{i18n.t("botProjects.page.notFound")}</h1>
          <Button variant="secondary" onClick={() => navigate("/")}>
            {i18n.t("botProjects.page.back")}
          </Button>
        </div>
      </Match>
    </Switch>
  );
}

type Draft = { name?: string; description?: string; context?: string };

function ProjectView(props: { project: BotProject }): JSX.Element {
  const i18n = useI18n();
  const navigate = useContext(ProjectNavigate);
  const store = useBotProjects();
  const roster = useBotRoster();
  const vault = useContext(InboxContext)?.vault;
  const uiMode = useUiMode();
  const [busy, setBusy] = createSignal(false);
  const [feedback, setFeedback] = createSignal<Feedback>();
  const [confirmArchive, setConfirmArchive] = createSignal(false);
  // Unsaved edits, by project: moving to another project never carries a draft along.
  const [drafts, setDrafts] = createStore<Record<string, Draft>>({});
  const [repo, setRepo] = createSignal("");
  const [repoTried, setRepoTried] = createSignal(false);
  const [pick, setPick] = createSignal("");
  const [fact, setFact] = createSignal("");
  const [memory, setMemory] = createSignal<readonly ProjectMemoryItem[]>([]);
  const [memoryStatus, setMemoryStatus] = createSignal<"loading" | "ready" | "failed">("loading");
  const [confirmMemory, setConfirmMemory] = createSignal<string>();
  const [secrets, setSecrets] = createSignal<readonly Secret[]>([]);
  const [secretStatus, setSecretStatus] = createSignal<"loading" | "ready" | "failed">("loading");
  const botSelectId = `bp-bot-${createUniqueId()}`;

  const id = () => props.project.id;
  const personal = () => props.project.personal;
  const archived = () => props.project.archivedAt !== undefined;
  const title = () => (personal() ? i18n.t("botProjects.personal") : props.project.name);
  const offline = () => roster !== undefined && roster.state.connection !== "connected";
  const draft = (): Draft => drafts[id()] ?? {};
  const name = () => draft().name ?? props.project.name;
  const description = () => draft().description ?? props.project.description;
  const context = () => draft().context ?? props.project.context;
  const changes = createMemo(() => {
    const patch: Draft = {};
    if (!personal() && name().trim() !== props.project.name) patch.name = name().trim();
    if (description() !== props.project.description) patch.description = description();
    if (context() !== props.project.context) patch.context = context();
    return patch;
  });
  const dirty = () => Object.keys(changes()).length > 0;
  const linked = createMemo(() => (roster?.state.items ?? []).filter((bot) => props.project.botIds.includes(bot.id)));
  const unlinked = createMemo(() =>
    (roster?.state.items ?? []).filter((bot) => !props.project.botIds.includes(bot.id)),
  );
  const chosen = () => (unlinked().some((bot) => bot.id === pick()) ? pick() : (unlinked()[0]?.id ?? ""));
  const granted = createMemo(() =>
    secrets().filter((secret) => secret.access.projectIds.some((projectId) => projectId.toLowerCase() === id())),
  );
  const repoValid = () => REPO_PATTERN.test(repo().trim());
  const date = (value: string) =>
    new Date(value).toLocaleString(i18n.locale(), { dateStyle: "short", timeStyle: "short" });

  const edit = (field: keyof Draft, value: string) =>
    setDrafts((all) => {
      all[id()] = { ...(all[id()] ?? {}), [field]: value };
    });

  async function run<T>(
    section: Section,
    action: ProjectAction,
    work: () => Promise<ProjectResult<T> | undefined>,
    done?: (data: T) => void,
    ok?: TranslationKey,
  ) {
    if (busy() || store === undefined) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      const result = await work();
      if (result === undefined) return;
      if (result.ok) {
        done?.(result.data);
        if (ok !== undefined) setFeedback({ section, key: ok, ok: true });
      } else {
        setFeedback({ section, key: projectErrorKey(result.error.code, action) });
      }
    } finally {
      setBusy(false);
    }
  }

  const loadMemory = async (projectId: string, alive: () => boolean) => {
    const api = store?.api;
    if (api === undefined) {
      setMemoryStatus("failed");
      return;
    }
    setMemoryStatus("loading");
    try {
      const items = await api.memory(projectId);
      if (!alive()) return;
      setMemory(items);
      setMemoryStatus("ready");
    } catch {
      if (alive()) setMemoryStatus("failed");
    }
  };

  // Memory and the vault summary live on the VPS: fetch them again whenever the project changes.
  createEffect(
    () => id(),
    (projectId) => {
      let alive = true;
      setMemory([]);
      setConfirmMemory(undefined);
      setConfirmArchive(false);
      setFeedback(undefined);
      void loadMemory(projectId, () => alive);
      if (vault !== undefined) {
        setSecretStatus("loading");
        vault.list().then(
          (items) => {
            if (!alive) return;
            setSecrets(items);
            setSecretStatus("ready");
          },
          () => {
            if (alive) setSecretStatus("failed");
          },
        );
      }
      return () => {
        alive = false;
      };
    },
  );

  const save = () =>
    run(
      "about",
      "save",
      async () => {
        if (!dirty()) return undefined;
        return store?.mutate((api) => api.patch(id(), changes()));
      },
      () =>
        setDrafts((all) => {
          delete all[id()];
        }),
      "botProjects.about.saved",
    );

  const toggleArchive = () => {
    if (personal()) return;
    if (!archived() && !confirmArchive()) {
      setConfirmArchive(true);
      return;
    }
    void run(
      "head",
      "archive",
      async () => store?.mutate((api) => (archived() ? api.unarchive(id()) : api.archive(id()))),
      () => setConfirmArchive(false),
    );
  };

  return (
    <div class="ap-page bp-page">
      <header class="thread-head ap-page-head">
        <Icon name="folder" />
        <div class="who">
          <b class="ellipsis">{title()}</b>
          <span class="cap">
            {i18n.t("botProjects.page.summary", { count: linked().length, repos: props.project.repos.length })}
          </span>
        </div>
        <Show when={personal()}>
          <Badge>{i18n.t("botProjects.page.personalBadge")}</Badge>
        </Show>
        <Show when={archived()}>
          <Badge tone="warn">{i18n.t("botProjects.page.archivedBadge")}</Badge>
        </Show>
        <span class="ap-head-spacer" />
        <UiModeSwitch />
        <Button
          size="sm"
          variant="secondary"
          icon="list-check"
          onClick={() => navigate(`/bot-projects/${encodeURIComponent(id())}/board`)}
        >
          {i18n.t("botProjects.page.board")}
        </Button>
        <Button size="sm" variant="secondary" icon="calendar-time" onClick={() => navigate("/routines")}>
          {i18n.t("botProjects.page.routines")}
        </Button>
        <Show when={!personal()}>
          <Button
            size="sm"
            variant={archived() || !confirmArchive() ? "secondary" : "danger"}
            icon="archive"
            disabled={busy() || offline()}
            onClick={toggleArchive}
          >
            {i18n.t(
              archived()
                ? "botProjects.page.unarchive"
                : confirmArchive()
                  ? "botProjects.page.archiveConfirm"
                  : "botProjects.page.archive",
            )}
          </Button>
        </Show>
      </header>
      <div class="ap-scroll">
        <div class="set-col">
          <Show when={offline()}>
            <div class="notice bp-notice" role="status">
              <Icon name="plug-x" />
              <span class="notice-text">{i18n.t("botProjects.page.offline")}</span>
            </div>
          </Show>
          <Show when={personal()}>
            <p class="muted set-lead">{i18n.t("botProjects.page.personalHint")}</p>
          </Show>
          <Show when={archived()}>
            <p class="muted set-lead">{i18n.t("botProjects.page.archivedNote")}</p>
          </Show>
          <Show when={confirmArchive()}>
            <p class="cap bp-notice" role="status">
              {i18n.t("botProjects.page.archiveHint")}
            </p>
          </Show>
          <Notice feedback={feedback()} section="head" />

          <SetSection title={i18n.t("botProjects.about.section")}>
            <form
              class="bp-form"
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
            >
              <Input
                label={i18n.t("botProjects.about.name")}
                value={personal() ? title() : name()}
                maxlength={BOT_PROJECT_NAME_MAX_LENGTH}
                readonly={personal()}
                required
                onInput={(event) => edit("name", event.currentTarget.value)}
              />
              <Textarea
                label={i18n.t("botProjects.about.description")}
                value={description()}
                maxlength={BOT_PROJECT_DESCRIPTION_MAX_LENGTH}
                showCount
                onInput={(event) => edit("description", event.currentTarget.value)}
              />
              <Textarea
                label={i18n.t("botProjects.about.context")}
                help={i18n.t("botProjects.about.contextHelp")}
                value={context()}
                maxlength={BOT_PROJECT_CONTEXT_MAX_LENGTH}
                onInput={(event) => edit("context", event.currentTarget.value)}
              />
              <ContextWarning />
              <Notice feedback={feedback()} section="about" />
              <div class="card-actions">
                <Button
                  type="submit"
                  variant="primary"
                  loading={busy()}
                  disabled={!dirty() || offline() || (!personal() && name().trim() === "")}
                >
                  {i18n.t("botProjects.about.save")}
                </Button>
              </div>
            </form>
          </SetSection>

          <SetSection title={i18n.t("botProjects.bots.section")}>
            <p class="cap bp-lead">{i18n.t("botProjects.bots.lead")}</p>
            <ul class="bp-list">
              <For each={linked()} fallback={<li class="muted bp-row">{i18n.t("botProjects.bots.empty")}</li>}>
                {(bot) => (
                  <li class="bp-row" data-bot-id={bot.id}>
                    <BotFace
                      color={bot.face.color}
                      accessory={bot.face.accessory}
                      state={botPresence(bot.status)}
                      size="md"
                      decorative
                    />
                    <span class="bp-row-main ellipsis">{bot.name}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="message"
                      aria-label={i18n.t("botProjects.bots.openDmLabel", { name: bot.name })}
                      onClick={() => navigate(botProjectDmPath(bot.id, id()))}
                    >
                      {i18n.t("botProjects.bots.openDm")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={i18n.t("botProjects.bots.removeLabel", { name: bot.name })}
                      disabled={busy() || offline()}
                      onClick={() =>
                        void run("bots", "unlink", async () =>
                          store?.mutate((api) => api.unlinkBot(id(), bot.id), "list"),
                        )
                      }
                    >
                      {i18n.t("botProjects.bots.remove")}
                    </Button>
                  </li>
                )}
              </For>
            </ul>
            <p class="cap bp-lead">{i18n.t("botProjects.bots.removeHint")}</p>
            <Show when={unlinked().length > 0} fallback={<p class="cap">{i18n.t("botProjects.bots.allLinked")}</p>}>
              <form
                class="bp-inline"
                onSubmit={(event) => {
                  event.preventDefault();
                  const botId = chosen();
                  if (botId === "") return;
                  void run(
                    "bots",
                    "link",
                    async () => store?.mutate((api) => api.linkBot(id(), botId), "list"),
                    () => setPick(""),
                  );
                }}
              >
                <label class="bp-inline-label" for={botSelectId}>
                  {i18n.t("botProjects.bots.choose")}
                </label>
                <select
                  id={botSelectId}
                  class="text"
                  value={chosen()}
                  onChange={(event) => setPick(event.currentTarget.value)}
                >
                  <For each={unlinked()}>{(bot) => <option value={bot.id}>{bot.name}</option>}</For>
                </select>
                <Button type="submit" size="sm" variant="secondary" icon="plus" disabled={busy() || offline()}>
                  {i18n.t("botProjects.bots.add")}
                </Button>
              </form>
            </Show>
            <Notice feedback={feedback()} section="bots" />
          </SetSection>

          <SetSection title={i18n.t("botProjects.repos.section")}>
            <p class="cap bp-lead">{i18n.t("botProjects.repos.lead")}</p>
            <ul class="bp-list">
              <For
                each={props.project.repos}
                fallback={<li class="muted bp-row">{i18n.t("botProjects.repos.empty")}</li>}
              >
                {(item) => (
                  <li class="bp-row">
                    <Icon name="git-branch" />
                    <span class="bp-row-main mono ellipsis">{item.repo}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={i18n.t("botProjects.repos.removeLabel", { repo: item.repo })}
                      disabled={busy() || offline()}
                      onClick={() =>
                        void run("repos", "repo", async () =>
                          store?.mutate((api) => api.removeRepo(id(), item.id), id()),
                        )
                      }
                    >
                      {i18n.t("botProjects.repos.remove")}
                    </Button>
                  </li>
                )}
              </For>
            </ul>
            <form
              class="bp-inline"
              onSubmit={(event) => {
                event.preventDefault();
                setRepoTried(true);
                if (!repoValid()) return;
                void run(
                  "repos",
                  "repo",
                  async () => store?.mutate((api) => api.addRepo(id(), repo().trim()), id()),
                  () => {
                    setRepo("");
                    setRepoTried(false);
                  },
                );
              }}
            >
              <Input
                mono
                label={i18n.t("botProjects.repos.field")}
                value={repo()}
                maxlength={200}
                spellcheck={false}
                autocomplete="off"
                error={repoTried() && !repoValid() ? i18n.t("botProjects.repos.invalid") : undefined}
                onInput={(event) => setRepo(event.currentTarget.value)}
              />
              <Button type="submit" size="sm" variant="secondary" icon="plus" disabled={busy() || offline()}>
                {i18n.t("botProjects.repos.add")}
              </Button>
            </form>
            <Notice feedback={feedback()} section="repos" />
          </SetSection>

          <Show when={uiMode.advanced()}>
            <SetSection title={i18n.t("botProjects.secrets.section")}>
              <p class="cap bp-lead">{i18n.t("botProjects.secrets.lead")}</p>
              <Switch>
                <Match when={vault === undefined}>
                  <p class="muted">{i18n.t("botProjects.secrets.unavailable")}</p>
                </Match>
                <Match when={secretStatus() === "loading"}>
                  <Spinner label={i18n.t("botProjects.memory.loading")} />
                </Match>
                <Match when={secretStatus() === "failed"}>
                  <p role="alert">{i18n.t("botProjects.secrets.loadFailed")}</p>
                </Match>
                <Match when={true}>
                  <ul class="bp-list">
                    <For
                      each={granted()}
                      fallback={<li class="muted bp-row">{i18n.t("botProjects.secrets.empty")}</li>}
                    >
                      {(secret) => (
                        <li class="bp-row">
                          <Icon name="key" />
                          <span class="bp-row-main mono ellipsis">{secret.name}</span>
                          <span class="cap">{i18n.t(`vault.${secret.type}` as TranslationKey)}</span>
                        </li>
                      )}
                    </For>
                  </ul>
                </Match>
              </Switch>
              <div class="card-actions">
                <Button size="sm" variant="secondary" icon="lock" onClick={() => navigate(settingsPath("keys"))}>
                  {i18n.t("botProjects.secrets.manage")}
                </Button>
              </div>
            </SetSection>
          </Show>

          <SetSection title={i18n.t("botProjects.memory.section")}>
            <p class="cap bp-lead">{i18n.t("botProjects.memory.lead")}</p>
            <Switch>
              <Match when={memoryStatus() === "loading"}>
                <Spinner label={i18n.t("botProjects.memory.loading")} />
              </Match>
              <Match when={memoryStatus() === "failed"}>
                <div role="alert">
                  {i18n.t("botProjects.memory.loadFailed")}{" "}
                  <Button size="sm" variant="ghost" onClick={() => void loadMemory(id(), () => true)}>
                    {i18n.t("botProjects.page.retry")}
                  </Button>
                </div>
              </Match>
              <Match when={true}>
                <ul class="bp-list">
                  <For each={memory()} fallback={<li class="muted bp-row">{i18n.t("botProjects.memory.empty")}</li>}>
                    {(item) => (
                      <li class="bp-row bp-memory" data-memory-id={item.id}>
                        <div class="bp-row-main">
                          <p class="bp-memory-text">{item.content}</p>
                          <span class="cap">
                            {date(item.createdAt)} ·{" "}
                            {item.authorBotId === undefined
                              ? i18n.t("botProjects.memory.byOwner")
                              : i18n.t("botProjects.memory.byBot", {
                                  name: roster?.byId(item.authorBotId)?.name ?? item.authorBotId,
                                })}
                          </span>
                          <Show when={item.external}>
                            <Badge tone="warn">{i18n.t("botProjects.memory.external")}</Badge>
                          </Show>
                          <Show when={item.pending}>
                            <Badge>{i18n.t("botProjects.memory.pending")}</Badge>
                          </Show>
                        </div>
                        <Button
                          size="sm"
                          variant={confirmMemory() === item.id ? "danger" : "ghost"}
                          icon="trash"
                          aria-label={
                            confirmMemory() === item.id
                              ? i18n.t("botProjects.memory.confirm")
                              : i18n.t("botProjects.memory.removeLabel", { date: date(item.createdAt) })
                          }
                          disabled={busy() || offline()}
                          onClick={() => {
                            if (confirmMemory() !== item.id) {
                              setConfirmMemory(item.id);
                              return;
                            }
                            void run(
                              "memory",
                              "memory",
                              async () => store?.mutate((api) => api.removeMemory(id(), item.id)),
                              () => {
                                setMemory((old) => old.filter((entry) => entry.id !== item.id));
                                setConfirmMemory(undefined);
                              },
                            );
                          }}
                        >
                          {i18n.t(
                            confirmMemory() === item.id ? "botProjects.memory.confirm" : "botProjects.memory.remove",
                          )}
                        </Button>
                      </li>
                    )}
                  </For>
                </ul>
              </Match>
            </Switch>
            <form
              class="bp-form"
              onSubmit={(event) => {
                event.preventDefault();
                const content = fact().trim();
                if (content === "") return;
                void run(
                  "memory",
                  "memory",
                  async () => store?.mutate((api) => api.addMemory(id(), content)),
                  (created) => {
                    setMemory((old) => [created, ...old]);
                    setFact("");
                  },
                );
              }}
            >
              <Textarea
                label={i18n.t("botProjects.memory.field")}
                value={fact()}
                maxlength={PROJECT_MEMORY_CONTENT_MAX_LENGTH}
                onInput={(event) => setFact(event.currentTarget.value)}
              />
              <div class="card-actions">
                <Button
                  type="submit"
                  size="sm"
                  variant="secondary"
                  icon="plus"
                  disabled={busy() || offline() || fact().trim() === ""}
                >
                  {i18n.t("botProjects.memory.add")}
                </Button>
              </div>
            </form>
            <Notice feedback={feedback()} section="memory" />
          </SetSection>
          <SimpleModeHint text={i18n.t("uiMode.projectHint")} />
        </div>
      </div>
    </div>
  );
}
