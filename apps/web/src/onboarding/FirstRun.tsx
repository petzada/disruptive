/**
 * First run (issue 1.8.1, spec m1/08 §Primeira abertura; screen 05): three skippable steps —
 * Boas-vindas (language and theme), Ferramentas (git, Claude Code and GitHub) and Primeiro projeto
 * (open, clone or detect) — then the main screen. Nothing is installed by the app: "Instalar" opens
 * the official page, "Entrar" opens a terminal with the command, "Verificar de novo" checks again.
 *
 * Esc never closes it: the way out is "Pular por agora", which counts as done (the sidebar strip
 * keeps what is missing) so it does not come back on every start.
 */
import type { DetectedProject, Project } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, type IconName, Input, Select } from "@disruptive/ui";
import { useNavigate } from "@solidjs/router";
import { type JSX, Portal } from "@solidjs/web";
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
} from "solid-js";
import { useAde } from "../lib/ade/context.ts";
import {
  INSTALL_URLS,
  type LoginTool,
  nextStep,
  type OnboardingStep,
  onboardingPath,
  onboardingSteps,
  stepMark,
  type ToolState,
} from "../lib/onboarding/state.ts";
import { useOnboarding } from "../lib/onboarding/store.ts";
import { usePrefs } from "../lib/prefs/context.ts";
import { isLocalePreference } from "../lib/prefs/locale.ts";
import { type ThemePreference, themePreferences } from "../lib/prefs/theme.ts";
import { useProjectActions } from "../lib/projects/actions.ts";
import { addProjectApi } from "../lib/projects/add.ts";
import { hasNativeFolderPicker, pickFolder } from "../lib/projects/native.ts";
import { failureOf, useProjects } from "../lib/projects/store.ts";
import { openExternal } from "../lib/terminal/open.ts";
import { type AddProject, AddProjectDialogs, createAddProject } from "../shell/sidebar/add/AddProjectDialogs.tsx";
import { LoginTerminal } from "./LoginTerminal.tsx";

import "../settings/settings.css";
import "./onboarding.css";

const THEME_ICON = { system: "device-desktop", light: "sun", dark: "moon" } as const;

export interface FirstRunViewProps {
  /** The first run is over (finished or skipped). `project`: the one step 3 added. */
  readonly onFinish: (project: Project | undefined) => void;
  /** Projects the app already has (step 3 is done when there is one). */
  readonly projects: ReadonlyArray<Project>;
  /**
   * The built-in dialogs of "+ Projeto" (1.1.3): Abrir pasta, Clonar do GitHub, Detectar. Without
   * them (tests, no server), step 3 keeps its own path field.
   */
  readonly add?: AddProject | undefined;
}

/** The screen itself, over `useOnboarding()` (tests mount it with fakes). */
export function FirstRunView(props: FirstRunViewProps): JSX.Element {
  const i18n = useI18n();
  const onboarding = useOnboarding();
  const [step, setStep] = createSignal<OnboardingStep>(onboarding.initialStep());
  const [skipped, setSkipped] = createSignal<ReadonlySet<OnboardingStep>>(new Set());
  const [finishing, setFinishing] = createSignal(false);
  const headingIds = Object.fromEntries(
    onboardingSteps.map((id) => [id, `ob-step-${id}-${createUniqueId()}`]),
  ) as Record<OnboardingStep, string>;
  const done = createMemo((): ReadonlySet<OnboardingStep> => {
    const set = new Set<OnboardingStep>();
    const tools = onboarding.tools();
    if (tools.git === "ok" && tools.claude === "ok") set.add("tools");
    if (props.projects.length > 0) set.add("project");
    return set;
  });

  onSettled(() => {
    const settings = onboarding.settings;
    if (settings.state.providersStatus === "idle") void settings.loadProviders(false);
    if (settings.state.githubStatus === "idle") void settings.loadGitHub();
  });

  /** Moves to `next` and puts the focus on its title, so keyboard and screen readers follow. */
  const goTo = (next: OnboardingStep) => {
    setStep(next);
    requestAnimationFrame(() => document.getElementById(headingIds[next])?.focus());
  };

  // Another `/welcome/<step>` while it is open (the sidebar strip, a link): go to that step.
  let routedStep = onboarding.initialStep();
  createEffect(
    () => onboarding.initialStep(),
    (next) => {
      if (next === routedStep) return;
      routedStep = next;
      goTo(next);
    },
  );

  const finish = async (project: Project | undefined) => {
    if (finishing()) return;
    setFinishing(true);
    // Saving can fail (server gone): the user still moves on; it shows again next time.
    await onboarding.complete();
    props.onFinish(project);
  };

  const advance = (from: OnboardingStep) => {
    const next = nextStep(from);
    if (next === undefined) void finish(undefined);
    else goTo(next);
  };

  const skip = (from: OnboardingStep) => {
    setSkipped((current) => new Set([...current, from]));
    advance(from);
  };

  // A project added from step 3 (its own buttons or the dialogs of "+ Projeto") ends the first run.
  const known = new Set(props.projects.map((project) => project.id));
  // While a dialog is open (Detectar can add several), wait for it to close.
  createEffect(
    () => (props.add?.dialog() === undefined ? props.projects.find((project) => !known.has(project.id)) : undefined),
    (added) => {
      if (added !== undefined && step() === "project") void finish(added);
    },
  );

  // Ferramentas left with git or Claude Code missing reads as skipped, not as done.
  const unfinished = createMemo((): ReadonlySet<OnboardingStep> => {
    const set = new Set(skipped());
    if (!done().has("tools")) set.add("tools");
    return set;
  });
  const mark = (id: OnboardingStep) => stepMark(id, step(), done(), unfinished());
  const stepNumber = () => onboardingSteps.indexOf(step()) + 1;

  return (
    <div class="first" role="dialog" aria-modal="true" aria-labelledby="ob-title">
      <div class="first-top">
        <span class="cap" aria-live="polite">
          {i18n.t("onboarding.progress", { step: stepNumber(), total: onboardingSteps.length })}
        </span>
        <span class="ob-spacer" />
        <Button size="sm" variant="ghost" disabled={finishing()} onClick={() => void finish(undefined)}>
          {i18n.t("onboarding.skipAll")}
        </Button>
      </div>
      <div class="first-scroll">
        <div class="onboard">
          <h1 id="ob-title" class="empty-title">
            {i18n.t("onboarding.title")}
          </h1>
          <p class="empty-text">{i18n.t("onboarding.lead")}</p>
          <ol class="ob-steps">
            <For each={onboardingSteps}>
              {(id, index) => (
                <li class={["check", mark(id)]} aria-current={mark(id) === "now" ? "step" : undefined}>
                  <Switch>
                    <Match when={mark(id) === "done"}>
                      <Icon name="circle-check" />
                    </Match>
                    <Match when={true}>
                      <span class="num" aria-hidden="true">
                        {index() + 1}
                      </span>
                    </Match>
                  </Switch>
                  <div class="ob-body">
                    <h2 id={headingIds[id]} class="ob-step-title" tabindex={-1}>
                      <span class="visually-hidden">{i18n.t("onboarding.stepLabel", { step: index() + 1 })} </span>
                      {i18n.t(`onboarding.${id}.title` as TranslationKey)}
                      <Show when={mark(id) === "skip"}>
                        <span class="cap"> · {i18n.t("onboarding.skipped")}</span>
                      </Show>
                    </h2>
                    <Show
                      when={mark(id) === "now"}
                      fallback={<p class="cap">{i18n.t(`onboarding.${id}.summary` as TranslationKey)}</p>}
                    >
                      <Switch>
                        <Match when={id === "welcome"}>
                          <WelcomeStep onNext={() => advance("welcome")} onSkip={() => skip("welcome")} />
                        </Match>
                        <Match when={id === "tools"}>
                          <ToolsStep onNext={() => advance("tools")} onSkip={() => skip("tools")} />
                        </Match>
                        <Match when={id === "project"}>
                          <ProjectStep
                            hasProject={props.projects.length > 0}
                            busy={finishing()}
                            add={props.add}
                            onAdded={(project) => void finish(project)}
                            onSkip={() => void finish(undefined)}
                          />
                        </Match>
                      </Switch>
                    </Show>
                  </div>
                  <Show when={mark(id) === "done" || mark(id) === "skip"}>
                    <Button size="sm" variant="ghost" aria-describedby={headingIds[id]} onClick={() => goTo(id)}>
                      {i18n.t("onboarding.change")}
                    </Button>
                  </Show>
                </li>
              )}
            </For>
          </ol>
        </div>
      </div>
    </div>
  );
}

function StepFoot(props: {
  readonly next: string;
  readonly onNext: () => void;
  readonly onSkip?: (() => void) | undefined;
  readonly note?: string | undefined;
  readonly children?: JSX.Element;
}): JSX.Element {
  const i18n = useI18n();
  return (
    <div class="foot">
      <Button variant="primary" onClick={() => props.onNext()}>
        {props.next}
      </Button>
      {props.children}
      <Show when={props.onSkip}>
        {(onSkip) => (
          <Button variant="ghost" onClick={() => onSkip()()}>
            {i18n.t("onboarding.skipStep")}
          </Button>
        )}
      </Show>
      <Show when={props.note}>{(note) => <span class="cap">{note()}</span>}</Show>
    </div>
  );
}

/** Step 1: language and theme, applied at once (same preferences as Ajustes › Geral). */
function WelcomeStep(props: { readonly onNext: () => void; readonly onSkip: () => void }): JSX.Element {
  const i18n = useI18n();
  const prefs = usePrefs();
  const themeId = `ob-theme-${createUniqueId()}`;
  const localeOptions = createMemo(() => [
    { value: "system", label: i18n.t("settings.language.system") },
    { value: "pt-BR", label: i18n.t("settings.language.ptBR") },
    { value: "en", label: i18n.t("settings.language.en") },
  ]);
  return (
    <>
      <p class="cap">{i18n.t("onboarding.welcome.text")}</p>
      <div class="ob-field">
        <span class="ob-label">{i18n.t("settings.language.label")}</span>
        <Select
          class="set-select"
          aria-label={i18n.t("settings.language.label")}
          options={localeOptions()}
          value={prefs.locale()}
          onChange={(value) => {
            if (isLocalePreference(value) && value !== prefs.locale()) prefs.setLocale(value);
          }}
        />
      </div>
      <div class="ob-field ob-field-stacked">
        <span id={themeId} class="ob-label">
          {i18n.t("settings.theme.label")}
        </span>
        <fieldset class="theme-pick" aria-labelledby={themeId}>
          <For each={themePreferences}>
            {(theme) => (
              <button
                type="button"
                class={`tp tp-${theme}`}
                aria-pressed={prefs.theme() === theme ? "true" : "false"}
                onClick={() => prefs.setTheme(theme as ThemePreference)}
              >
                <span class="pv" aria-hidden="true">
                  <i />
                  <i />
                </span>
                <span class="lbl">
                  <Icon name={THEME_ICON[theme]} />
                  {i18n.t(`settings.theme.${theme}` as TranslationKey)}
                </span>
              </button>
            )}
          </For>
        </fieldset>
      </div>
      <StepFoot next={i18n.t("onboarding.continue")} onNext={props.onNext} onSkip={props.onSkip} />
    </>
  );
}

/** One row of step 2: logo, name, what was found, the state and the action that fixes it. */
function ToolRow(props: {
  readonly icon: IconName;
  readonly name: string;
  readonly caption: string;
  readonly state: ToolState;
  readonly stateLabel: string;
  readonly children?: JSX.Element;
}): JSX.Element {
  return (
    <div class="arow">
      <span class="logo" aria-hidden="true">
        <Icon name={props.icon} />
      </span>
      <div class="meta">
        <b>{props.name}</b>
        <span class="cap" title={props.caption}>
          {props.caption}
        </span>
      </div>
      <span
        class={[
          "st",
          {
            ok: props.state === "ok",
            warn: props.state === "signedOut" || props.state === "outdated",
            err: props.state === "failed" || props.state === "missing",
          },
        ]}
      >
        <Show when={props.state === "ok"}>
          <Icon name="circle-check" />
        </Show>
        {props.stateLabel}
      </span>
      {props.children}
    </div>
  );
}

/** Step 2: git, Claude Code (installed and signed in) and GitHub (`gh` or a pasted token). */
function ToolsStep(props: { readonly onNext: () => void; readonly onSkip: () => void }): JSX.Element {
  const i18n = useI18n();
  const onboarding = useOnboarding();
  const settings = onboarding.settings;
  const tools = () => onboarding.tools();
  const [login, setLogin] = createSignal<LoginTool | undefined>(undefined);
  const [pasting, setPasting] = createSignal(false);
  const [token, setToken] = createSignal("");
  const [tokenBusy, setTokenBusy] = createSignal(false);
  const tokenId = `ob-gh-token-${createUniqueId()}`;
  const checking = () => settings.state.providersStatus === "loading" || settings.state.githubStatus === "loading";

  // Back from the browser or another window (an install, a sign-in): check again by itself.
  const onFocus = () => {
    if (!checking()) void onboarding.recheck();
  };
  window.addEventListener("focus", onFocus);
  onCleanup(() => window.removeEventListener("focus", onFocus));

  // A sign-in that went through closes its terminal.
  createEffect(
    () => ({ which: login(), claude: tools().claude, github: tools().github }),
    (current) => {
      if (current.which === "claude" && current.claude === "ok") setLogin(undefined);
      if (current.which === "github" && current.github === "ok") setLogin(undefined);
    },
  );

  const stateLabel = (state: ToolState) => i18n.t(`onboarding.tools.state.${state}` as TranslationKey);
  const claude = () => settings.state.providers?.claude;
  const git = () => settings.state.providers?.git;

  const gitCaption = () => {
    const status = git();
    if (tools().git === "missing") return i18n.t("onboarding.tools.git.missing");
    if (status?.version !== undefined) return i18n.t("onboarding.tools.version", { version: status.version });
    return i18n.t("onboarding.tools.git.what");
  };
  const claudeCaption = () => {
    const status = claude();
    switch (tools().claude) {
      case "missing":
        return i18n.t("onboarding.tools.claude.missing");
      case "outdated":
        return i18n.t("onboarding.tools.claude.outdated", {
          version: status?.version ?? "",
          minVersion: status?.minVersion ?? "",
        });
      case "signedOut":
        return i18n.t("onboarding.tools.claude.signedOut");
      default: {
        const parts = [
          status?.version === undefined ? undefined : i18n.t("onboarding.tools.version", { version: status.version }),
          status?.path,
        ].filter((part): part is string => part !== undefined);
        return parts.length === 0 ? i18n.t("onboarding.tools.claude.what") : parts.join(" · ");
      }
    }
  };
  const githubCaption = () => {
    const status = settings.state.github;
    if (tools().github === "ok" && status?.login !== undefined) {
      return i18n.t("onboarding.tools.github.as", {
        login: status.login,
        source: i18n.t(`onboarding.tools.github.source.${status.source ?? "keyring"}` as TranslationKey),
      });
    }
    if (status?.source !== null && status?.source !== undefined) return i18n.t("onboarding.tools.github.refused");
    return i18n.t("onboarding.tools.github.optional");
  };
  const tokenFailure = () => {
    const failure = settings.state.githubFailure;
    if (failure === undefined || !pasting()) return undefined;
    if (failure.key === "errors.GitHubError" && failure.vars.status === 401)
      return i18n.t("settings.github.refusedToken");
    return i18n.t(failure.key as TranslationKey, failure.vars);
  };

  const connect = async () => {
    const value = token().trim();
    if (value === "") return;
    setTokenBusy(true);
    const connected = await settings.connectGitHub(value);
    // The token leaves the page's memory either way.
    setToken("");
    setTokenBusy(false);
    if (connected !== undefined) setPasting(false);
  };

  const ready = () => tools().git === "ok" && tools().claude === "ok";

  return (
    <>
      <p class="cap">{i18n.t("onboarding.tools.text")}</p>
      <Show when={settings.api === undefined}>
        <div class="notice ob-notice">
          <Icon name="plug-x" />
          <span class="notice-text">{i18n.t("settings.unavailable")}</span>
        </div>
      </Show>
      <ul class="arows" aria-busy={checking() ? "true" : "false"}>
        <li>
          <ToolRow
            icon="git-branch"
            name={i18n.t("onboarding.tools.git.name")}
            caption={gitCaption()}
            state={tools().git}
            stateLabel={stateLabel(tools().git)}
          >
            <Show when={tools().git === "missing"}>
              <Button size="sm" variant="secondary" icon="external-link" onClick={() => openExternal(INSTALL_URLS.git)}>
                {i18n.t("onboarding.tools.install")}
              </Button>
            </Show>
          </ToolRow>
        </li>
        <li>
          <ToolRow
            icon="sparkles"
            name={i18n.t("onboarding.tools.claude.name")}
            caption={claudeCaption()}
            state={tools().claude}
            stateLabel={stateLabel(tools().claude)}
          >
            <Switch>
              <Match when={tools().claude === "missing" || tools().claude === "outdated"}>
                <Button
                  size="sm"
                  variant="secondary"
                  icon="external-link"
                  onClick={() => openExternal(INSTALL_URLS.claude)}
                >
                  {tools().claude === "outdated"
                    ? i18n.t("onboarding.tools.update")
                    : i18n.t("onboarding.tools.install")}
                </Button>
              </Match>
              <Match when={tools().claude === "signedOut" && login() !== "claude"}>
                <Button size="sm" variant="secondary" icon="terminal-2" onClick={() => setLogin("claude")}>
                  {i18n.t("onboarding.tools.signIn")}
                </Button>
              </Match>
            </Switch>
          </ToolRow>
          <Show when={login() === "claude"}>
            <LoginTerminal tool="claude" onClose={() => setLogin(undefined)} />
          </Show>
        </li>
        <li>
          <ToolRow
            icon="brand-github"
            name={i18n.t("onboarding.tools.github.name")}
            caption={githubCaption()}
            state={tools().github}
            stateLabel={stateLabel(tools().github)}
          >
            <Show when={tools().github === "signedOut" && login() !== "github" && !pasting()}>
              <Button size="sm" variant="secondary" icon="terminal-2" onClick={() => setLogin("github")}>
                {i18n.t("onboarding.tools.signIn")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setPasting(true)}>
                {i18n.t("onboarding.tools.github.paste")}
              </Button>
            </Show>
          </ToolRow>
          <Show when={login() === "github"}>
            <p class="cap ob-hint">
              {i18n.t("onboarding.tools.github.noGh")}{" "}
              <button type="button" class="link" onClick={() => openExternal(INSTALL_URLS.gh)}>
                {i18n.t("onboarding.tools.github.installGh")}
              </button>
            </p>
            <LoginTerminal tool="github" onClose={() => setLogin(undefined)} />
          </Show>
          <Show when={pasting() && tools().github !== "ok"}>
            <form
              class="ob-token"
              onSubmit={(event) => {
                event.preventDefault();
                void connect();
              }}
            >
              <label class="ob-label" for={tokenId}>
                {i18n.t("settings.github.token.label")}
              </label>
              <div class="ob-token-row">
                <Input
                  id={tokenId}
                  mono
                  type="password"
                  autocomplete="off"
                  spellcheck={false}
                  placeholder={i18n.t("settings.github.token.placeholder")}
                  value={token()}
                  maxlength={512}
                  error={tokenFailure()}
                  onInput={(event) => setToken(event.currentTarget.value)}
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  loading={tokenBusy()}
                  disabled={token().trim() === ""}
                >
                  {i18n.t("settings.github.connect")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setToken("");
                    setPasting(false);
                  }}
                >
                  {i18n.t("settings.cancel")}
                </Button>
              </div>
              <p class="cap ob-token-help">{i18n.t("settings.github.token.help")}</p>
            </form>
          </Show>
        </li>
      </ul>
      <Show when={settings.state.providersStatus === "failed"}>
        <div class="notice danger ob-notice" role="alert">
          <Icon name="alert-circle" />
          <span class="notice-text">{i18n.t("onboarding.tools.checkFailed")}</span>
        </div>
      </Show>
      <StepFoot
        next={ready() ? i18n.t("onboarding.continue") : i18n.t("onboarding.continueAnyway")}
        onNext={props.onNext}
        note={ready() ? undefined : i18n.t("onboarding.tools.later")}
      >
        <Button
          variant="ghost"
          icon="refresh"
          loading={checking()}
          disabled={settings.api === undefined}
          onClick={() => void onboarding.recheck()}
        >
          {i18n.t("onboarding.tools.recheck")}
        </Button>
      </StepFoot>
      <span class="visually-hidden" role="status">
        {checking() ? i18n.t("onboarding.tools.state.checking") : ""}
      </span>
    </>
  );
}

/**
 * Step 3: the repositories `project.detect` finds (pick one and open it), another folder (the native
 * picker of "+ Projeto" when there is one, else a typed path) or a clone from GitHub (the dialog of
 * "+ Projeto", when there is one). A project added any of these ways finishes the first run.
 */
function ProjectStep(props: {
  readonly hasProject: boolean;
  readonly busy: boolean;
  readonly add?: AddProject | undefined;
  readonly onAdded: (project: Project) => void;
  readonly onSkip: () => void;
}): JSX.Element {
  const i18n = useI18n();
  const onboarding = useOnboarding();
  const actions = useProjectActions();
  const api = onboarding.api;
  const [found, setFound] = createSignal<ReadonlyArray<DetectedProject> | undefined>(undefined);
  const [detectFailed, setDetectFailed] = createSignal(false);
  const [selected, setSelected] = createSignal(0);
  const [typing, setTyping] = createSignal(false);
  const [path, setPath] = createSignal("");
  const [adding, setAdding] = createSignal(false);
  const [error, setError] = createSignal<string | undefined>(undefined);
  const pathId = `ob-path-${createUniqueId()}`;
  const listId = `ob-found-${createUniqueId()}`;

  const detect = async () => {
    if (api === undefined) return;
    setDetectFailed(false);
    setFound(undefined);
    try {
      const repos = await api.detect();
      setFound(repos);
      setSelected(0);
    } catch {
      setDetectFailed(true);
      setFound([]);
    }
  };
  onSettled(() => {
    if (!props.hasProject) void detect();
  });

  const add = async (folder: string) => {
    if (api === undefined || folder.trim() === "") return;
    setAdding(true);
    setError(undefined);
    try {
      const project = await api.addFolder(folder.trim());
      props.onAdded(project);
    } catch (cause) {
      const failure = failureOf(cause);
      setError(i18n.t(failure.key as TranslationKey, failure.vars));
    } finally {
      setAdding(false);
    }
  };

  const chosen = () => found()?.[selected()];
  // An action given by the app wins; then the built-in dialogs; else the path field right here.
  const openFolder = () => actions.openFolder ?? props.add?.openFolder;
  const clone = () => actions.cloneFromGitHub ?? props.add?.cloneFromGitHub;
  const detectMore = () => actions.detectRepositories ?? props.add?.detectRepositories;
  const otherFolder = () => {
    const open = openFolder();
    if (open !== undefined) open();
    else setTyping(true);
  };
  // Errors of the native picker land in the dialogs' notice.
  const addError = () => {
    const notice = props.add?.notice();
    return notice?.tone === "error" ? i18n.t(notice.key as TranslationKey, notice.vars) : undefined;
  };

  return (
    <Switch>
      <Match when={props.hasProject}>
        <p class="cap">{i18n.t("onboarding.project.already")}</p>
        <StepFoot next={i18n.t("onboarding.finish")} onNext={props.onSkip} />
      </Match>
      <Match when={api === undefined}>
        <div class="notice ob-notice">
          <Icon name="plug-x" />
          <span class="notice-text">{i18n.t("settings.unavailable")}</span>
        </div>
        <StepFoot next={i18n.t("onboarding.finish")} onNext={props.onSkip} />
      </Match>
      <Match when={true}>
        <Switch>
          <Match when={found() === undefined}>
            <p class="cap" role="status">
              {i18n.t("onboarding.project.detecting")}
            </p>
          </Match>
          <Match when={(found()?.length ?? 0) > 0}>
            <p class="cap" id={`${listId}-label`}>
              {i18n.t("onboarding.project.found")}
            </p>
            <fieldset class="folders" aria-labelledby={`${listId}-label`}>
              <For each={found() ?? []}>
                {(repo, index) => (
                  <label class={["nav-item", "ob-folder", { selected: selected() === index() }]}>
                    <input
                      type="radio"
                      class="visually-hidden"
                      name={listId}
                      checked={selected() === index()}
                      onChange={() => setSelected(index())}
                    />
                    <Icon name="folder" />
                    <span class="ob-folder-text">
                      <span class="ellipsis">{repo.name}</span>
                      <span class="cap ellipsis">{repo.path}</span>
                    </span>
                  </label>
                )}
              </For>
            </fieldset>
          </Match>
          <Match when={true}>
            <p class="cap">
              {detectFailed() ? i18n.t("onboarding.project.detectFailed") : i18n.t("onboarding.project.none")}
            </p>
          </Match>
        </Switch>

        <Show when={typing() || (found() !== undefined && found()?.length === 0 && openFolder() === undefined)}>
          <form
            class="ob-token"
            onSubmit={(event) => {
              event.preventDefault();
              void add(path());
            }}
          >
            <label class="ob-label" for={pathId}>
              {i18n.t("onboarding.project.pathLabel")}
            </label>
            <div class="ob-token-row">
              <Input
                id={pathId}
                mono
                spellcheck={false}
                autocomplete="off"
                placeholder={i18n.t("onboarding.project.pathPlaceholder")}
                value={path()}
                maxlength={1024}
                onInput={(event) => setPath(event.currentTarget.value)}
              />
              <Button type="submit" size="sm" variant="primary" loading={adding()} disabled={path().trim() === ""}>
                {i18n.t("onboarding.project.add")}
              </Button>
            </div>
          </form>
        </Show>

        <Show when={error() ?? addError()}>
          {(message) => (
            <div class="notice danger ob-notice" role="alert">
              <Icon name="alert-circle" />
              <span class="notice-text">{message()}</span>
            </div>
          )}
        </Show>

        <div class="foot">
          <Show when={chosen()}>
            {(repo) => (
              <Button
                variant={typing() ? "secondary" : "primary"}
                loading={adding() || props.busy}
                onClick={() => void add(repo().path)}
              >
                {i18n.t("onboarding.project.open", { name: repo().name })}
              </Button>
            )}
          </Show>
          <Show when={!typing()}>
            <Button variant={chosen() === undefined ? "primary" : "secondary"} icon="folder-open" onClick={otherFolder}>
              {i18n.t("onboarding.project.otherFolder")}
            </Button>
          </Show>
          <Show when={clone()}>
            {(cloneRepo) => (
              <Button variant="secondary" icon="brand-github" onClick={() => cloneRepo()()}>
                {i18n.t("onboarding.project.clone")}
              </Button>
            )}
          </Show>
          <Show when={detectMore()}>
            {(open) => (
              <Button variant="ghost" icon="search" onClick={() => open()()}>
                {i18n.t("onboarding.project.detectMore")}
              </Button>
            )}
          </Show>
          <Button variant="ghost" disabled={props.busy} onClick={props.onSkip}>
            {i18n.t("onboarding.project.later")}
          </Button>
        </div>
      </Match>
    </Switch>
  );
}

/**
 * The first run over the shell body, like Ajustes: the panels stay mounted (terminals keep running)
 * but inert, out of reach of the keyboard and screen readers.
 */
export function FirstRunHost(props: FirstRunViewProps): JSX.Element {
  const i18n = useI18n();
  const ade = useAde();
  const projects = useProjects();
  const navigate = useNavigate();
  const [host, setHost] = createSignal<HTMLElement | null | undefined>(undefined);
  onSettled(() => {
    const body = document.querySelector<HTMLElement>(".shell-body");
    const covered = body?.querySelector<HTMLElement>(":scope > .shell-split") ?? null;
    if (body === null || covered === null) {
      setHost(null);
      return;
    }
    covered.inert = true;
    setHost(body);
    return () => {
      covered.inert = false;
    };
  });

  // The dialogs of "+ Projeto", its own copy: the sidebar's sit under the inert shell. No drop
  // handling here (the sidebar already adds dropped folders).
  const native = hasNativeFolderPicker();
  const addApi = createMemo(() => {
    const client = ade.client;
    return client === undefined ? undefined : addProjectApi(client, projects.onCloneProgress);
  });
  const add = createAddProject({
    api: addApi,
    onAdded: projects.added,
    native,
    pickFolder,
    pickerTitle: () => i18n.t("addProject.openFolder.pickerTitle"),
    onDrop: () => () => undefined,
  });

  const view = () => <FirstRunView onFinish={props.onFinish} projects={props.projects} add={add} />;
  return (
    <>
      <Show when={host() !== undefined}>
        <Show when={host()} fallback={view()}>
          {(mount) => <Portal mount={mount()}>{view()}</Portal>}
        </Show>
      </Show>
      <AddProjectDialogs
        add={add}
        api={addApi()}
        onAdded={projects.added}
        onConnectGitHub={() => {
          add.close();
          navigate(onboardingPath("tools"));
        }}
        pickFolder={native ? pickFolder : undefined}
      />
    </>
  );
}
