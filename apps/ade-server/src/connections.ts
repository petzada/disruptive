import { type ConnectionState, claudeLogin, githubScopes, isState, type LocalProvider } from "@disruptive/contracts";
import * as Effect from "effect/Effect";
import { findGitHubCredential, type GitHubTokenSource, type VaultBridgeConfig } from "./github/auth.ts";
import { defaultTokenStore } from "./github/keyring.ts";
import { type RunCommand, runCommand } from "./provider/claude/claudeStatus.ts";
import { claudeChildEnv, resolveClaudeExecutable } from "./textGeneration/claudeExecutable.ts";

interface Options {
  bridge?: VaultBridgeConfig | undefined;
  github?: GitHubTokenSource;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  run?: RunCommand;
  executable?: () => string | undefined;
}

export const checkConnection = (provider: typeof LocalProvider.Type, options: Options = {}) =>
  Effect.tryPromise({
    try: async (): Promise<ConnectionState> => {
      const request = options.fetch ?? fetch;
      if (provider === "claude") {
        const path = (options.executable ?? resolveClaudeExecutable)();
        if (!path) return "absent";
        const result = await (options.run ?? runCommand)(path, ["auth", "status", "--json"], {
          ...claudeChildEnv(process.env),
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
        });
        return claudeLogin(result.stdout, result.code);
      }
      // Ask the native transport for a fresh server-side check, never a cached lease.
      if (options.bridge) {
        const response = await request(`${options.bridge.url}/${provider}-status`, {
          method: "POST",
          headers: { authorization: `Bearer ${options.bridge.token}` },
          redirect: "error",
          signal: AbortSignal.timeout(12000),
        });
        if (response.status !== 200) return "unavailable";
        const state: unknown = await response.json();
        if (!isState(state)) return "unavailable";
        if (provider === "pairing" || state !== "absent") return state;
      }
      if (provider === "pairing") return "absent";
      const credential = await Effect.runPromise(
        findGitHubCredential(options.github ?? { keyring: defaultTokenStore() }),
      );
      if (!credential) return "absent";
      const response = await request("https://api.github.com/user", {
        method: "GET",
        headers: { authorization: `Bearer ${credential.token}` },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel();
      if (response.status === 401) return "invalid";
      if (
        response.status === 403 &&
        response.headers.get("x-ratelimit-remaining") !== "0" &&
        !response.headers.has("retry-after")
      )
        return "missing_scope";
      return response.status === 200 ? githubScopes(response.headers) : "unavailable";
    },
    catch: () => "unavailable" as const,
  }).pipe(Effect.catch(() => Effect.succeed("unavailable" as const)));
