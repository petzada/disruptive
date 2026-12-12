/**
 * The first run and the "Deixe tudo pronto" strip in Solid (issue 1.8.1): when the first run shows,
 * the state of git, Claude Code and GitHub, and marking it done (`onboardingCompletedAt`, saved on
 * the server through `settings.update`). One instance per shell, shared with `<OnboardingProvider>`
 * by the first run (over the shell body) and the strip (sidebar foot).
 */
import type { DetectedProject, Project } from "@disruptive/contracts";
import type { AdeClient } from "@disruptive/contracts/client";
import {
  type Accessor,
  createComponent,
  createContext,
  createMemo,
  createSignal,
  type Element as SolidElement,
  useContext,
} from "solid-js";

import type { SettingsController } from "../../settings/store.ts";
import {
  claudeToolState,
  githubState,
  gitState,
  isOnboardingPath,
  type OnboardingStep,
  type ReadyItem,
  readyItems,
  shouldAutoOpen,
  stepOfPath,
  stripVisible,
  type ToolState,
} from "./state.ts";

/** What the step Primeiro projeto needs from the ade-server. Tests pass a fake. */
export interface OnboardingApi {
  readonly detect: () => Promise<ReadonlyArray<DetectedProject>>;
  readonly addFolder: (path: string) => Promise<Project>;
}

export function adeOnboardingApi(client: Pick<AdeClient, "run">): OnboardingApi {
  return {
    detect: () => client.run((rpc) => rpc["project.detect"]({})),
    addFolder: (path) => client.run((rpc) => rpc["project.addFolder"]({ path })),
  };
}

export interface ToolStates {
  readonly git: ToolState;
  readonly claude: ToolState;
  readonly github: ToolState;
}

export interface Onboarding {
  /** Settings, providers and GitHub (the same controller Ajustes uses, its own instance). */
  readonly settings: SettingsController;
  /** `undefined` without the server. */
  readonly api: OnboardingApi | undefined;
  /** The first run is on screen: its route (`/welcome`), or opened by itself on a first start. */
  readonly open: Accessor<boolean>;
  /** Step to start on: the one in the route, else Boas-vindas. */
  readonly initialStep: Accessor<OnboardingStep>;
  readonly tools: Accessor<ToolStates>;
  readonly ready: Accessor<ReadonlyArray<ReadyItem>>;
  /** "Deixe tudo pronto (n de 4)" stays in the sidebar until git, Claude and GitHub are green. */
  readonly showStrip: Accessor<boolean>;
  /** Checks git, Claude Code (`refresh`, not the cached answer) and GitHub again. */
  readonly recheck: () => Promise<void>;
  /** Finished or skipped: saves `onboardingCompletedAt` and closes. Resolves false if it was not saved. */
  readonly complete: () => Promise<boolean>;
}

export interface OnboardingOptions {
  readonly settings: SettingsController;
  readonly api: OnboardingApi | undefined;
  readonly projectsLoaded: Accessor<boolean>;
  readonly projectCount: Accessor<number>;
  readonly pathname: Accessor<string>;
  /** Time source of `onboardingCompletedAt` (tests). */
  readonly now?: () => Date;
}

export function createOnboarding(options: OnboardingOptions): Onboarding {
  const settings = options.settings;
  const state = settings.state;
  const [closed, setClosed] = createSignal(false);

  const completedAt = () => state.current?.settings.onboardingCompletedAt;
  // Once it opened by itself it stays until finished or skipped, even after step 3 adds a project.
  let latched = false;
  const auto = createMemo(() => {
    if (
      shouldAutoOpen({
        settingsLoaded: state.current !== undefined,
        completedAt: completedAt(),
        projectsLoaded: options.projectsLoaded(),
        projectCount: options.projectCount(),
      })
    )
      latched = true;
    return latched && completedAt() === null;
  });
  const routed = createMemo(() => isOnboardingPath(options.pathname()));
  const open = createMemo(() => routed() || (!closed() && auto()));

  const tools = createMemo(
    (): ToolStates => ({
      git: gitState(state.providers, state.providersStatus === "loading", state.providersStatus === "failed"),
      claude: claudeToolState(
        state.providers?.claude,
        state.providersStatus === "loading",
        state.providersStatus === "failed",
      ),
      github: githubState(state.github, state.githubStatus === "loading", state.githubStatus === "failed"),
    }),
  );
  const ready = createMemo(() => readyItems(tools()));
  // Hidden while a first answer is missing; a later re-check keeps the strip as it was.
  const showStrip = createMemo(() => {
    if (settings.api === undefined) return false;
    const unknown = state.providers === undefined || state.github === undefined;
    return stripVisible(ready(), unknown);
  });

  const recheck = async () => {
    await Promise.all([settings.loadProviders(true), settings.loadGitHub()]);
  };

  const complete = async () => {
    setClosed(true);
    const at = (options.now?.() ?? new Date()).toISOString();
    return settings.save({ onboardingCompletedAt: at });
  };

  return {
    settings,
    api: options.api,
    open,
    initialStep: () => stepOfPath(options.pathname()) ?? "welcome",
    tools,
    ready,
    showStrip,
    recheck,
    complete,
  };
}

export const OnboardingContext = createContext<Onboarding>();

export function OnboardingProvider(props: {
  readonly onboarding: Onboarding;
  readonly children?: SolidElement;
}): SolidElement {
  return createComponent(OnboardingContext, {
    value: props.onboarding,
    get children() {
      return props.children;
    },
  });
}

export function useOnboarding(): Onboarding {
  try {
    return useContext(OnboardingContext);
  } catch (cause) {
    throw new Error("useOnboarding() must be called inside an <OnboardingProvider>.", { cause });
  }
}

/** The shared instance, or `undefined` outside the app (a sidebar mounted alone in a test). */
export function useOptionalOnboarding(): Onboarding | undefined {
  try {
    return useContext(OnboardingContext);
  } catch {
    return undefined;
  }
}
