/**
 * What Ajustes needs from the outside: the ade-server (`settings.*`, `providers.status`,
 * `github.*`) and the desktop vault (the Anthropic API key). Bound to the real ones by `adeSettingsApi`
 * and `desktopVault`; tests pass fakes.
 */
import type {
  ConnectionState,
  GitHubAuthStatus,
  LocalProvider,
  ProvidersStatus,
  SettingsPatch,
  SettingsState,
} from "@disruptive/contracts";
import type { AdeClient } from "@disruptive/contracts/client";
import { DesktopCommand } from "@disruptive/desktop";

import { isTauri, loadTauriBridge } from "../lib/ade/source.ts";

export interface SettingsApi {
  readonly check?: (provider: typeof LocalProvider.Type) => Promise<ConnectionState>;
  readonly get: () => Promise<SettingsState>;
  readonly update: (patch: SettingsPatch) => Promise<SettingsState>;
  readonly providers: (refresh: boolean) => Promise<ProvidersStatus>;
  readonly githubStatus: () => Promise<GitHubAuthStatus>;
  /** The token goes to the server once; it is never kept nor shown again. */
  readonly githubSetToken: (token: string) => Promise<{ readonly login: string }>;
  readonly githubClearToken: () => Promise<{ readonly removed: boolean }>;
}

export function adeSettingsApi(client: Pick<AdeClient, "run">): SettingsApi {
  return {
    check: (provider) => client.run((rpc) => rpc["connections.check"]({ provider })),
    get: () => client.run((rpc) => rpc["settings.get"]({})),
    update: (patch) => client.run((rpc) => rpc["settings.update"](patch)),
    providers: (refresh) => client.run((rpc) => rpc["providers.status"]({ refresh })),
    githubStatus: () => client.run((rpc) => rpc["github.authStatus"]({})),
    githubSetToken: (token) => client.run((rpc) => rpc["github.setToken"]({ token })),
    githubClearToken: () => client.run((rpc) => rpc["github.clearToken"]({})),
  };
}

/**
 * The OS keyring through the desktop shell (`vault_*`). The value goes in and never comes back:
 * the UI only learns whether there is one. `undefined` outside Tauri (web dev).
 */
export interface VaultApi {
  readonly has: (account: string) => Promise<boolean>;
  readonly set: (account: string, value: string) => Promise<void>;
  /** `false` when there was nothing. */
  readonly remove: (account: string) => Promise<boolean>;
}

export function desktopVault(): VaultApi | undefined {
  if (!isTauri()) return undefined;
  return {
    has: async (account) => (await loadTauriBridge()).invoke<boolean>(DesktopCommand.vaultHas, { account }),
    set: async (account, value) => {
      await (await loadTauriBridge()).invoke<void>(DesktopCommand.vaultSet, { account, value });
    },
    remove: async (account) => (await loadTauriBridge()).invoke<boolean>(DesktopCommand.vaultDelete, { account }),
  };
}

/** Vault account of the Anthropic API key (target `anthropic-api-key.disruptive` on Windows). */
export const ANTHROPIC_KEY_ACCOUNT = "anthropic-api-key";
