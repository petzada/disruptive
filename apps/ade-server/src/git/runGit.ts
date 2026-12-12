/**
 * Runs the system `git` (never a library) with a time limit, capturing stdout and stderr.
 * Never logs arguments or environment.
 */
import { spawn } from "node:child_process";

import { type Env, gitEnv } from "../project/git.ts";

export type { Env };

export interface GitRunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** True when the time limit killed the process (then `code` is -1). */
  readonly timedOut: boolean;
}

export interface GitRunOptions {
  readonly cwd: string;
  /** Base environment (usually `process.env`); repository overrides are dropped (`gitEnv`). */
  readonly env: Env;
  /** Set after the cleanup, e.g. `gitHubAuthEnv(token)` (never logged, never in a config file). */
  readonly extraEnv?: Env;
  /** Time limit. Default 60 s. */
  readonly timeoutMs?: number;
}

export const DEFAULT_GIT_TIMEOUT_MS = 60_000;

/** Keeps only the end of long stderr output, for error messages. */
const STDERR_TAIL = 4000;

/** `git <args>` in `cwd`. Resolves (never rejects): a missing git or a timeout come back as code -1. */
export function runGit(args: ReadonlyArray<string>, options: GitRunOptions): Promise<GitRunResult> {
  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const child = spawn("git", [...args], {
      cwd: options.cwd,
      env: gitEnv(options.env, options.extraEnv),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS);
    const done = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const tail = timedOut ? `${stderr}\ngit ${args[0] ?? ""}: timed out`.trim() : stderr;
      resolvePromise({ code: timedOut ? -1 : code, stdout, stderr: tail.slice(-STDERR_TAIL), timedOut });
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
    });
    child.on("error", (error) => {
      stderr = stderr || error.message;
      done(-1);
    });
    child.on("close", (code) => done(code ?? -1));
  });
}
