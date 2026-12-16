/**
 * Where the GitHub token comes from, in this order (spec m2/08, ADR 0003 & ADR 0005):
 *
 * 1. Vault master token, obtained from the desktop native process through a loopback channel that
 *    never goes through the webview (`vaultBridgeToken`);
 * 2. `GH_TOKEN`, then `GITHUB_TOKEN` (environment);
 * 3. `gh auth token` (GitHub CLI);
 * 4. the token pasted by the user, in the OS keyring (`keyring.ts`).
 *
 * The token is a secret: it never goes into logs, errors, URLs, arguments or files. It is passed
 * only to the git child process or GitHub API requests.
 *
 * `gh` runs with the same precautions as T3 Code (v0.1.15,
 * packages/source-control-github/src/server/GitHubCredentials.ts): no prompt, no debug output and
 * no enterprise token that could answer for github.com.
 */
import { spawn } from "node:child_process";

import { GitHubAuthMissing, type GitHubAuthSource } from "@disruptive/contracts";
import * as Effect from "effect/Effect";

import type { TokenStore } from "./keyring.ts";

export type Env = Readonly<Record<string, string | undefined>>;

/** How long `gh auth token` may take before it counts as "no token". */
const GH_TIMEOUT_MS = 5000;

/** Runs `gh auth token`; resolves with the token or `null` (no gh, not logged in, timeout). */
export function ghAuthToken(env: Env = process.env): Promise<string | null> {
  return new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    const done = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("gh", ["auth", "token", "--hostname", "github.com"], {
        env: {
          ...env,
          GH_PROMPT_DISABLED: "1",
          GH_DEBUG: "",
          GH_ENTERPRISE_TOKEN: "",
          GITHUB_ENTERPRISE_TOKEN: "",
        } as Record<string, string>,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      return done(null);
    }
    const timer = setTimeout(() => {
      child.kill();
      done(null);
    }, GH_TIMEOUT_MS);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.on("error", () => done(null));
    child.on("close", (code) => {
      const token = stdout.trim();
      done(code === 0 && token.length > 0 ? token : null);
    });
  });
}

/** How long the native Vault bridge may take before falling back to local sources. */
const VAULT_BRIDGE_TIMEOUT_MS = 5000;

export interface VaultBridgeConfig {
  readonly url: string;
  readonly token: string;
}

/**
 * Queries the desktop native Vault cache over its authenticated loopback bridge (`POST /github-token`).
 * Returns `null` when unavailable, unconfigured or on any error so callers fall back cleanly.
 */
export function vaultBridgeToken(
  bridge: VaultBridgeConfig,
  fetchFn: typeof fetch = fetch,
): () => Promise<string | null> {
  return async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), VAULT_BRIDGE_TIMEOUT_MS);
    try {
      const response = await fetchFn(`${bridge.url}/github-token`, {
        method: "POST",
        headers: { authorization: `Bearer ${bridge.token}` },
        redirect: "error",
        signal: controller.signal,
      });
      if (response.status !== 200) return null;
      const body = (await response.json()) as unknown;
      if (!body || typeof body !== "object" || !("token" in body) || typeof body.token !== "string") {
        return null;
      }
      const token = body.token.trim();
      return token.length > 0 ? token : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}

export interface GitHubTokenSource {
  /** Vault master token from the desktop native process (highest precedence). */
  readonly vaultToken?: () => Promise<string | null>;
  readonly env?: Env;
  /** Replaces `gh auth token` (tests). */
  readonly ghToken?: () => Promise<string | null>;
  /** The keyring with the pasted token. Without it, that source is skipped. */
  readonly keyring?: TokenStore;
}

export interface GitHubCredential {
  readonly token: string;
  readonly source: GitHubAuthSource;
}

/** A source that fails (keyring error, gh crash) counts as "no token" and never leaks the cause. */
const quietly = (read: () => Promise<string | null>) =>
  Effect.promise(() => read().catch(() => null)).pipe(Effect.map((value) => value?.trim() || null));

/** The first source with a token, or `null`. Precedence: Vault > GH_TOKEN > gh auth token > keyring. */
export const findGitHubCredential = (source: GitHubTokenSource = {}): Effect.Effect<GitHubCredential | null> =>
  Effect.gen(function* () {
    if (source.vaultToken) {
      const fromVault = yield* quietly(source.vaultToken);
      if (fromVault) return { token: fromVault, source: "vault" } as const;
    }
    const env = source.env ?? process.env;
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN"] as const) {
      const value = env[name]?.trim();
      if (value) return { token: value, source: "env" } as const;
    }
    const fromGh = yield* quietly(source.ghToken ?? (() => ghAuthToken(env)));
    if (fromGh) return { token: fromGh, source: "gh" } as const;
    const keyring = source.keyring;
    if (keyring) {
      const fromKeyring = yield* quietly(() => keyring.get());
      if (fromKeyring) return { token: fromKeyring, source: "keyring" } as const;
    }
    return null;
  });

/** The token and its source, or `GitHubAuthMissing` when no source has one. */
export const resolveGitHubCredential = (
  source: GitHubTokenSource = {},
): Effect.Effect<GitHubCredential, GitHubAuthMissing> =>
  findGitHubCredential(source).pipe(
    Effect.flatMap((credential) =>
      credential === null ? Effect.fail(new GitHubAuthMissing()) : Effect.succeed(credential),
    ),
  );

/** The GitHub token, or `GitHubAuthMissing` when no source has one. */
export const resolveGitHubToken = (source: GitHubTokenSource = {}): Effect.Effect<string, GitHubAuthMissing> =>
  resolveGitHubCredential(source).pipe(Effect.map((credential) => credential.token));
