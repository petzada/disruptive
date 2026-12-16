import type { GitHubAuthStatus, ProvidersStatus, SettingsPatch, SettingsState } from "@disruptive/contracts";
import { createI18n, I18nProvider } from "@disruptive/i18n";
import { createComponent } from "solid-js";

import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { BotsContext, type BotsController } from "../../src/lib/bots/store.ts";
import { createPrefs, PrefsProvider } from "../../src/lib/prefs/context.ts";
import { memoryStore } from "../../src/lib/prefs/storage.ts";
import {
  createUiMode,
  UI_MODE_STORAGE_KEY,
  type UiMode,
  UiModeProvider,
  type UiModeRemote,
} from "../../src/lib/prefs/uiMode.ts";
import type { SettingsApi, VaultApi } from "../../src/settings/api.ts";
import { createSettingsSession, SettingsView } from "../../src/settings/SettingsPage.tsx";
import type { SettingsSection } from "../../src/settings/sections.ts";
import { SettingsContext } from "../../src/settings/store.ts";

export const settingsState = (over: Partial<SettingsState["settings"]> = {}): SettingsState => ({
  settings: {
    terminalShell: null,
    worktreesDir: null,
    detectRoots: null,
    cloneDir: null,
    defaultModel: "default",
    defaultEffort: null,
    defaultPermissionMode: "auto",
    autoCompact: true,
    autoCompactPercent: 85,
    claudeAiConnectors: false,
    onboardingCompletedAt: null,
    ...over,
  },
  defaults: {
    terminalShell: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    worktreesDir: "C:\\Users\\teste\\.disruptive\\worktrees",
    detectRoots: ["C:\\dev"],
    cloneDir: "C:\\dev",
  },
});

export const providers = (over: Partial<ProvidersStatus["claude"]> = {}): ProvidersStatus => ({
  claude: { installed: true, loggedIn: true, version: "2.1.0", minVersion: "2.0.0", outdated: false, ...over },
  git: { installed: true, version: "2.47.0" },
});

/** A server in memory that records every call. `failNext` makes the next `update` throw it. */
export function fakeApi(github: GitHubAuthStatus = { source: null }) {
  let state = settingsState();
  let auth = github;
  const calls = {
    update: [] as SettingsPatch[],
    setToken: [] as string[],
    clearToken: 0,
    providers: [] as boolean[],
  };
  const control = { failNext: undefined as unknown, refuseToken: undefined as unknown };
  const api: SettingsApi = {
    get: async () => state,
    update: async (patch) => {
      calls.update.push(patch);
      if (control.failNext !== undefined) {
        const error = control.failNext;
        control.failNext = undefined;
        throw error;
      }
      state = { ...state, settings: { ...state.settings, ...patch } };
      return state;
    },
    providers: async (refresh) => {
      calls.providers.push(refresh);
      return providers();
    },
    githubStatus: async () => auth,
    githubSetToken: async (token) => {
      calls.setToken.push(token);
      if (control.refuseToken !== undefined) throw control.refuseToken;
      auth = { source: "keyring", login: "octo", scopes: ["repo"] };
      return { login: "octo" };
    },
    githubClearToken: async () => {
      calls.clearToken++;
      auth = { source: null };
      return { removed: true };
    },
  };
  return { api, calls, control, current: () => state };
}

/** The OS keyring in memory. Never returns a value, like the real one. */
export function fakeVault() {
  const saved = new Map<string, string>();
  const vault: VaultApi = {
    has: async (account) => saved.has(account),
    set: async (account, value) => {
      saved.set(account, value);
    },
    remove: async (account) => saved.delete(account),
  };
  return { vault, saved };
}

export function mountSettings(options: {
  readonly bots?: BotsController;
  readonly locale?: "en" | "pt-BR";
  readonly section: SettingsSection;
  readonly api?: SettingsApi | undefined;
  readonly vault?: VaultApi | undefined;
  /** Modo simples/Avançado ao abrir. Padrão: Avançado (mostra todos os ajustes). */
  readonly uiMode?: UiMode;
  readonly uiModeRemote?: UiModeRemote;
}) {
  const store = memoryStore({ [UI_MODE_STORAGE_KEY]: options.uiMode ?? "advanced" });
  const i18n = createI18n({ locale: options.locale ?? "pt-BR" });
  const prefs = createPrefs(i18n, store);
  const uiMode = createUiMode({ store, remote: options.uiModeRemote });
  const navigated: SettingsSection[] = [];
  let back = 0;
  const mounted = mount(() => (
    <I18nProvider i18n={i18n}>
      <PrefsProvider prefs={prefs} i18n={i18n}>
        <UiModeProvider controller={uiMode}>
          {createComponent(SettingsContext, {
            value: createSettingsSession(options.api, options.vault),
            get children() {
              const view = () => (
                <SettingsView
                  section={options.section}
                  onNavigate={(section) => navigated.push(section)}
                  onBack={() => back++}
                />
              );
              return options.bots
                ? createComponent(BotsContext, {
                    value: options.bots,
                    get children() {
                      return view();
                    },
                  })
                : view();
            },
          })}
        </UiModeProvider>
      </PrefsProvider>
    </I18nProvider>
  ));
  return { ...mounted, store, prefs, uiMode, navigated, backs: () => back };
}
