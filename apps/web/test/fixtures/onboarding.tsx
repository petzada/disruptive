import type { DetectedProject, GitHubAuthStatus, Project, ProvidersStatus } from "@disruptive/contracts";
import { createI18n, I18nProvider } from "@disruptive/i18n";
import { createRoot, createSignal } from "solid-js";

import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { BotsContext, type BotsController, createBotsController } from "../../src/lib/bots/store.ts";
import { createOnboarding, type OnboardingApi, OnboardingProvider } from "../../src/lib/onboarding/store.ts";
import { createPrefs, PrefsProvider } from "../../src/lib/prefs/context.ts";
import { memoryStore } from "../../src/lib/prefs/storage.ts";
import { FirstRunView } from "../../src/onboarding/FirstRun.tsx";
import type { SettingsApi } from "../../src/settings/api.ts";
import { createSettingsController } from "../../src/settings/store.ts";
import { fakeApi, providers } from "./settings.tsx";

export const project = (id: string, path = `C:\\dev\\${id}`): Project => ({
  id,
  name: id,
  path,
  pinned: false,
  collapsed: false,
  permissionModeDefault: "auto",
  lastActivityAt: "2026-12-12T00:00:00.000Z",
  createdAt: "2026-12-12T00:00:00.000Z",
});

/**
 * The ade-server for the first run: settings and GitHub from `fakeApi`, plus providers that the
 * test can change (to see "Verificar de novo" pick up an install) and `project.detect/addFolder`.
 */
export function fakeServer(
  options: {
    readonly providers?: ProvidersStatus;
    readonly github?: GitHubAuthStatus;
    readonly detected?: ReadonlyArray<DetectedProject>;
  } = {},
) {
  const base = fakeApi(options.github ?? { source: "gh", login: "octo" });
  let status = options.providers ?? providers();
  const calls = { providers: [] as boolean[], detect: 0, addFolder: [] as string[] };
  const settings: SettingsApi = {
    ...base.api,
    providers: async (refresh) => {
      calls.providers.push(refresh);
      return status;
    },
  };
  const onboarding: OnboardingApi = {
    detect: async () => {
      calls.detect++;
      return options.detected ?? [];
    },
    addFolder: async (path) => {
      calls.addFolder.push(path);
      return project(path.split("\\").at(-1) ?? "p", path);
    },
  };
  return {
    settings,
    onboarding,
    calls,
    updates: base.calls.update,
    current: base.current,
    setProviders: (next: ProvidersStatus) => {
      status = next;
    },
  };
}

/** `createOnboarding` over fakes, outside any view (store tests). */
export function onboardingStore(server: ReturnType<typeof fakeServer> | undefined, start: { pathname?: string } = {}) {
  return createRoot((dispose) => {
    const [projects, setProjects] = createSignal<ReadonlyArray<Project>>([]);
    const [paired, setPaired] = createSignal(false);
    const [loaded, setLoaded] = createSignal(true);
    const [pathname, setPathname] = createSignal(start.pathname ?? "/");
    const settings = createSettingsController(server?.settings);
    const onboarding = createOnboarding({
      settings,
      api: server?.onboarding,
      paired,
      projectsLoaded: loaded,
      projectCount: () => projects().length,
      pathname,
      now: () => new Date("2026-12-12T10:00:00.000Z"),
    });
    return { onboarding, settings, setProjects, setLoaded, setPaired, setPathname, dispose };
  });
}

/** Mounts the first run screen over fakes. */
export function mountFirstRun(
  server: ReturnType<typeof fakeServer>,
  start: { pathname?: string; bots?: BotsController } = {},
) {
  const store = memoryStore();
  const i18n = createI18n({ locale: "pt-BR" });
  const prefs = createPrefs(i18n, store);
  const finished: Array<Project | undefined> = [];
  const [projects, setProjects] = createSignal<ReadonlyArray<Project>>([]);
  const settings = createSettingsController(server.settings);
  const onboarding = createOnboarding({
    settings,
    api: server.onboarding,
    paired: () => start.bots?.state.status === "paired",
    projectsLoaded: () => true,
    projectCount: () => projects().length,
    pathname: () => start.pathname ?? "/",
    now: () => new Date("2026-12-12T10:00:00.000Z"),
  });
  const mounted = mount(() => (
    <I18nProvider i18n={i18n}>
      <PrefsProvider prefs={prefs} i18n={i18n}>
        <OnboardingProvider onboarding={onboarding}>
          <BotsContext value={start.bots ?? createBotsController(undefined)}>
            <FirstRunView projects={projects()} onFinish={(added) => finished.push(added)} />
          </BotsContext>
        </OnboardingProvider>
      </PrefsProvider>
    </I18nProvider>
  ));
  return { ...mounted, prefs, finished, onboarding, settings, setProjects };
}
