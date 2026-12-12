/**
 * First run (issue 1.8.1, spec m1/08 §Primeira abertura): the three skippable steps, the state of
 * each tool the ADE needs and the "Deixe tudo pronto" strip of the sidebar. Pure logic (no Solid).
 */
import type { ClaudeStatus, GitHubAuthStatus, ProvidersStatus } from "@disruptive/contracts";

export const onboardingSteps = ["welcome", "tools", "project"] as const;
export type OnboardingStep = (typeof onboardingSteps)[number];

export function isOnboardingStep(value: unknown): value is OnboardingStep {
  return typeof value === "string" && (onboardingSteps as readonly string[]).includes(value);
}

/** Route of the first run. `/welcome/tools` opens it on Ferramentas (the sidebar strip). */
export const onboardingPath = (step?: OnboardingStep): string => (step === undefined ? "/welcome" : `/welcome/${step}`);

/** Whether `pathname` is the first run's route. */
export const isOnboardingPath = (pathname: string): boolean => /^\/welcome(\/|$)/.test(pathname);

/** The step named in `/welcome/<step>`, if any. */
export function stepOfPath(pathname: string): OnboardingStep | undefined {
  const step = /^\/welcome\/([^/]+)/.exec(pathname)?.[1];
  return isOnboardingStep(step) ? step : undefined;
}

/** Where a step stands in the list: done (✓, collapsed), now (open), later or skipped. */
export type StepMark = "done" | "now" | "later" | "skip";

/**
 * Mark of `step` given the current one: `done` when its goal is met (even ahead of the current
 * step), else a step behind is `done` or `skip` (skipped, or left with something missing).
 */
export function stepMark(
  step: OnboardingStep,
  current: OnboardingStep,
  done: ReadonlySet<OnboardingStep>,
  skipped: ReadonlySet<OnboardingStep>,
): StepMark {
  if (step === current) return "now";
  if (done.has(step)) return "done";
  if (onboardingSteps.indexOf(step) > onboardingSteps.indexOf(current)) return "later";
  return skipped.has(step) ? "skip" : "done";
}

/** The step after `step`, or `undefined` after the last one. */
export function nextStep(step: OnboardingStep): OnboardingStep | undefined {
  return onboardingSteps[onboardingSteps.indexOf(step) + 1];
}

/**
 * Whether the app opens the first run by itself: the server answered, the first run was never
 * finished nor skipped, and there is no project yet. Without a server it never opens.
 */
export function shouldAutoOpen(input: {
  readonly settingsLoaded: boolean;
  readonly completedAt: string | null | undefined;
  readonly projectsLoaded: boolean;
  readonly projectCount: number;
}): boolean {
  return input.settingsLoaded && input.completedAt === null && input.projectsLoaded && input.projectCount === 0;
}

/** State of one tool row (step Ferramentas and the strip). */
export type ToolState = "ok" | "checking" | "missing" | "outdated" | "signedOut" | "failed";

export function gitState(providers: ProvidersStatus | undefined, loading: boolean, failed: boolean): ToolState {
  if (providers === undefined) return failed ? "failed" : "checking";
  if (loading) return "checking";
  return providers.git.installed ? "ok" : "missing";
}

export function claudeToolState(status: ClaudeStatus | undefined, loading: boolean, failed: boolean): ToolState {
  if (status === undefined) return failed ? "failed" : "checking";
  if (loading) return "checking";
  if (status.outdated) return "outdated";
  if (!status.installed) return "missing";
  return status.loggedIn ? "ok" : "signedOut";
}

/**
 * GitHub: connected when some source has a token GitHub accepted (`login` present). `signedOut`
 * covers both "no token" and "token refused": either way the way out is to sign in.
 */
export function githubState(status: GitHubAuthStatus | undefined, loading: boolean, failed: boolean): ToolState {
  if (status === undefined) return failed ? "failed" : "checking";
  if (loading) return "checking";
  return status.source !== null && status.login !== undefined ? "ok" : "signedOut";
}

/** One line of the "Deixe tudo pronto" strip. `soon`: listed, never counted as done (VPS in M1). */
export interface ReadyItem {
  readonly id: "git" | "claude" | "github" | "vps";
  readonly done: boolean;
  readonly soon: boolean;
}

/** The strip's items, in the spec's order: git, Claude, GitHub and "VPS (em breve)". */
export function readyItems(states: {
  readonly git: ToolState;
  readonly claude: ToolState;
  readonly github: ToolState;
}): ReadonlyArray<ReadyItem> {
  return [
    { id: "git", done: states.git === "ok", soon: false },
    { id: "claude", done: states.claude === "ok", soon: false },
    { id: "github", done: states.github === "ok", soon: false },
    { id: "vps", done: false, soon: true },
  ];
}

/**
 * Whether the strip shows: until everything available is green ("em breve" items do not hold it).
 * While a check is still running it stays hidden, so it never flashes at start.
 */
export function stripVisible(items: ReadonlyArray<ReadyItem>, checking: boolean): boolean {
  if (checking) return false;
  return items.some((item) => !item.soon && !item.done);
}

/** Official pages for "Instalar" (opened outside the app; the app never installs anything). */
export const INSTALL_URLS = {
  git: "https://git-scm.com/downloads",
  claude: "https://docs.claude.com/en/docs/claude-code/setup",
  gh: "https://cli.github.com/",
} as const;

/** Commands "Entrar" types in a terminal. */
export const LOGIN_COMMANDS = {
  claude: "claude auth login",
  github: "gh auth login",
} as const;
export type LoginTool = keyof typeof LOGIN_COMMANDS;

/**
 * The command "Entrar" types. For Claude Code, the executable `providers.status` found when its path
 * has no spaces (it may be in `~/.local/bin` without being on the PATH); else the bare command.
 */
export function loginCommand(tool: LoginTool, claudePath?: string): string {
  if (tool === "claude" && claudePath !== undefined && claudePath !== "" && !/\s/.test(claudePath)) {
    return `${claudePath} auth login`;
  }
  return LOGIN_COMMANDS[tool];
}

/** While a sign-in terminal is open, the tools are checked again this often. */
export const LOGIN_POLL_MS = 4000;
