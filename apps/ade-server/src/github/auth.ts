/**
 * Where the GitHub token comes from. For now: `GH_TOKEN`, then `GITHUB_TOKEN`, then `gh auth token`.
 * Issue 1.7.1 adds the OS keyring (Ajustes › GitHub) in front of these sources.
 *
 * The token is a secret: it never goes into logs, errors, URLs or files.
 */
import { spawn } from "node:child_process";

import { GitHubAuthMissing } from "@disruptive/contracts";
import * as Effect from "effect/Effect";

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
      child = spawn("gh", ["auth", "token"], {
        env: { ...env, GH_PROMPT_DISABLED: "1" } as Record<string, string>,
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

export interface GitHubTokenSource {
  readonly env?: Env;
  /** Replaces `gh auth token` (tests). */
  readonly ghToken?: () => Promise<string | null>;
}

/** The GitHub token, or `GitHubAuthMissing` when no source has one. */
export const resolveGitHubToken = (source: GitHubTokenSource = {}): Effect.Effect<string, GitHubAuthMissing> =>
  Effect.gen(function* () {
    const env = source.env ?? process.env;
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN"] as const) {
      const value = env[name]?.trim();
      if (value) return value;
    }
    const fromGh = yield* Effect.promise(() => (source.ghToken ?? (() => ghAuthToken(env)))());
    if (fromGh) return fromGh;
    return yield* Effect.fail(new GitHubAuthMissing());
  });
