/**
 * State of Ajustes: the server settings (`settings.get/update` and `settings.updated`), the agent
 * status (`providers.status`) and the GitHub connection (`github.*`). No UI here; the page creates
 * one controller and shares it through `SettingsContext`.
 */
import type {
  AdeEvent,
  GitHubAuthStatus,
  ProvidersStatus,
  Settings,
  SettingsPatch,
  SettingsState,
} from "@disruptive/contracts";
import { createContext, createStore, type Store, useContext } from "solid-js";

import { type Failure, failureOf } from "../lib/projects/store.ts";
import type { SettingsApi, VaultApi } from "./api.ts";

export type LoadStatus = "idle" | "loading" | "ready" | "failed";

export interface SettingsViewState {
  status: LoadStatus;
  /** Last answer of the server (`settings.get`, `settings.update` or `settings.updated`). */
  current: SettingsState | undefined;
  loadFailure: Failure | undefined;
  /** Failure of the last save, per setting (`InvalidSetting`, network...). */
  errors: Partial<Record<keyof Settings, Failure>>;
  /** Settings being saved right now. */
  saving: Partial<Record<keyof Settings, true>>;
  providersStatus: LoadStatus;
  providers: ProvidersStatus | undefined;
  githubStatus: LoadStatus;
  github: GitHubAuthStatus | undefined;
  githubFailure: Failure | undefined;
}

export interface SettingsController {
  readonly state: Store<SettingsViewState>;
  /** `undefined` without the server (web dev without `VITE_ADE_URL`). */
  readonly api: SettingsApi | undefined;
  /** `undefined` outside the desktop app. */
  readonly vault: VaultApi | undefined;
  readonly load: () => Promise<void>;
  /** Saves one or more settings. Resolves true when the server took them. */
  readonly save: (patch: SettingsPatch) => Promise<boolean>;
  readonly loadProviders: (refresh: boolean) => Promise<void>;
  readonly loadGitHub: () => Promise<void>;
  /** `github.setToken`. Resolves the login, or `undefined` (the failure is in `state.githubFailure`). */
  readonly connectGitHub: (token: string) => Promise<string | undefined>;
  readonly disconnectGitHub: () => Promise<boolean>;
  readonly handleEvent: (event: AdeEvent) => void;
}

const keysOf = (patch: SettingsPatch) => Object.keys(patch) as Array<keyof Settings>;

export function createSettingsController(
  api: SettingsApi | undefined,
  vault: VaultApi | undefined = undefined,
): SettingsController {
  const [state, setState] = createStore<SettingsViewState>({
    status: "idle",
    current: undefined,
    loadFailure: undefined,
    errors: {},
    saving: {},
    providersStatus: "idle",
    providers: undefined,
    githubStatus: "idle",
    github: undefined,
    githubFailure: undefined,
  });

  const load = async () => {
    if (api === undefined) return;
    setState((draft) => {
      draft.status = "loading";
    });
    try {
      const current = await api.get();
      setState((draft) => {
        draft.current = current;
        draft.status = "ready";
        draft.loadFailure = undefined;
      });
    } catch (error) {
      setState((draft) => {
        draft.status = "failed";
        draft.loadFailure = failureOf(error);
      });
    }
  };

  const save = async (patch: SettingsPatch) => {
    if (api === undefined) return false;
    const keys = keysOf(patch);
    setState((draft) => {
      for (const key of keys) {
        draft.saving[key] = true;
        delete draft.errors[key];
      }
    });
    try {
      const current = await api.update(patch);
      setState((draft) => {
        draft.current = current;
        draft.status = "ready";
      });
      return true;
    } catch (error) {
      const failure = failureOf(error);
      // `InvalidSetting` names the key at fault; anything else goes on every key of the patch.
      const tagged = (error as { readonly _tag?: unknown; readonly key?: unknown } | null) ?? null;
      const target =
        tagged?._tag === "InvalidSetting" && keys.includes(tagged.key as keyof Settings)
          ? [tagged.key as keyof Settings]
          : keys;
      setState((draft) => {
        for (const key of target) draft.errors[key] = failure;
      });
      return false;
    } finally {
      setState((draft) => {
        for (const key of keys) delete draft.saving[key];
      });
    }
  };

  const loadProviders = async (refresh: boolean) => {
    if (api === undefined) return;
    setState((draft) => {
      draft.providersStatus = "loading";
    });
    try {
      const providers = await api.providers(refresh);
      setState((draft) => {
        draft.providers = providers;
        draft.providersStatus = "ready";
      });
    } catch {
      setState((draft) => {
        draft.providersStatus = "failed";
      });
    }
  };

  const loadGitHub = async () => {
    if (api === undefined) return;
    setState((draft) => {
      draft.githubStatus = "loading";
    });
    try {
      const github = await api.githubStatus();
      setState((draft) => {
        draft.github = github;
        draft.githubStatus = "ready";
        draft.githubFailure = undefined;
      });
    } catch (error) {
      setState((draft) => {
        draft.githubStatus = "failed";
        draft.githubFailure = failureOf(error);
      });
    }
  };

  const connectGitHub = async (token: string) => {
    if (api === undefined) return undefined;
    setState((draft) => {
      draft.githubFailure = undefined;
    });
    try {
      const { login } = await api.githubSetToken(token);
      await loadGitHub();
      return login;
    } catch (error) {
      setState((draft) => {
        draft.githubFailure = failureOf(error);
      });
      return undefined;
    }
  };

  const disconnectGitHub = async () => {
    if (api === undefined) return false;
    try {
      await api.githubClearToken();
      await loadGitHub();
      return true;
    } catch (error) {
      setState((draft) => {
        draft.githubFailure = failureOf(error);
      });
      return false;
    }
  };

  const handleEvent = (event: AdeEvent) => {
    if (event.type !== "settings.updated") return;
    const current = event.payload as SettingsState;
    setState((draft) => {
      draft.current = current;
      draft.status = "ready";
    });
  };

  return { state, api, vault, load, save, loadProviders, loadGitHub, connectGitHub, disconnectGitHub, handleEvent };
}

export const SettingsContext = createContext<SettingsController>();

export function useSettings(): SettingsController {
  try {
    return useContext(SettingsContext);
  } catch (cause) {
    throw new Error("useSettings() must be called inside the Ajustes page.", { cause });
  }
}
