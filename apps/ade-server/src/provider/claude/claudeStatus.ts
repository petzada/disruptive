/**
 * Is Claude Code installed, new enough and signed in? (`providers.status`, spike 0.5.3 §Decisão.)
 *
 * - Installed: `resolveClaudeExecutable` (configured path → `PATH` → `~/.local/bin`, following
 *   Windows `.cmd` shims to the `.exe`), and `claude --version` at least `MIN_CLAUDE_VERSION`: the
 *   bundled SDK 0.3.346 sends MCP servers over stdin, which older CLIs cannot read.
 * - Signed in: `claude auth status --json` → `loggedIn`, as T3 Code does (v0.1.15,
 *   apps/server/src/provider/ClaudeAuth.ts). Both commands run with the cleaned child environment and
 *   never touch the model.
 * - git: `git --version`.
 */
import { execFile } from "node:child_process";

import type { ClaudeStatus, ProvidersStatus, ToolStatus } from "@disruptive/contracts";

import { claudeChildEnv, resolveClaudeExecutable } from "../../textGeneration/claudeExecutable.ts";

/** Oldest Claude Code the bundled `@anthropic-ai/claude-agent-sdk` 0.3.346 works with. */
export const MIN_CLAUDE_VERSION = "2.1.326";

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
}

export type RunCommand = (
  command: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
) => Promise<CommandResult>;

const COMMAND_TIMEOUT_MS = 15_000;

/** Runs a command without a shell, with a time limit. Never rejects: a failure is a non-zero code. */
export const runCommand: RunCommand = (command, args, env) =>
  new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { env, timeout: COMMAND_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolve({ code, stdout: String(stdout ?? "") });
      },
    );
  });

/** `2.1.345 (Claude Code)` → `2.1.345`. */
export function parseVersion(output: string): string | undefined {
  return /(\d+\.\d+\.\d+)/.exec(output)?.[1];
}

/** -1, 0 or 1, comparing `x.y.z` numerically. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

/** `loggedIn` of `claude auth status --json`; without parseable JSON, the exit code decides. */
export function parseLoggedIn(result: CommandResult): boolean {
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as { loggedIn?: unknown }).loggedIn === "boolean"
    ) {
      return (parsed as { loggedIn: boolean }).loggedIn;
    }
  } catch {
    // Not JSON: fall back to the exit code.
  }
  return result.code === 0;
}

export interface ClaudeStatusOptions {
  /** Path set in Ajustes. */
  readonly claudePath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly run?: RunCommand;
  readonly resolveExecutable?: () => string | undefined;
}

export async function claudeStatus(options: ClaudeStatusOptions = {}): Promise<ClaudeStatus> {
  const run = options.run ?? runCommand;
  const path =
    options.resolveExecutable?.() ??
    (options.resolveExecutable === undefined
      ? resolveClaudeExecutable(options.claudePath === undefined ? {} : { configuredPath: options.claudePath })
      : undefined);
  const base = { minVersion: MIN_CLAUDE_VERSION };
  if (path === undefined) return { ...base, installed: false, loggedIn: false, outdated: false };
  const env = claudeChildEnv(options.env ?? process.env);
  const versionResult = await run(path, ["--version"], env);
  const version = versionResult.code === 0 ? parseVersion(versionResult.stdout) : undefined;
  if (version === undefined) return { ...base, installed: false, loggedIn: false, outdated: false, path };
  const outdated = compareVersions(version, MIN_CLAUDE_VERSION) < 0;
  if (outdated) return { ...base, installed: false, loggedIn: false, outdated, version, path };
  const loggedIn = parseLoggedIn(await run(path, ["auth", "status", "--json"], env));
  return { ...base, installed: true, loggedIn, outdated, version, path };
}

export async function gitStatus(
  options: { readonly run?: RunCommand; readonly env?: Readonly<Record<string, string | undefined>> } = {},
): Promise<ToolStatus> {
  const run = options.run ?? runCommand;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env ?? process.env)) if (value !== undefined) env[key] = value;
  const result = await run("git", ["--version"], env);
  const version = result.code === 0 ? parseVersion(result.stdout) : undefined;
  return version === undefined ? { installed: false } : { installed: true, version };
}

/** Caches `providers.status` for `ttlMs`; a negative Claude answer is never cached (the user may fix it now). */
export function cachedStatus(load: () => Promise<ProvidersStatus>, ttlMs = 60_000, now: () => number = Date.now) {
  let cached: { readonly at: number; readonly value: Promise<ProvidersStatus> } | null = null;
  return async (refresh = false): Promise<ProvidersStatus> => {
    if (!refresh && cached !== null && now() - cached.at < ttlMs) return cached.value;
    const value = load();
    cached = { at: now(), value };
    try {
      const status = await value;
      if (!status.claude.installed || !status.claude.loggedIn) cached = null;
      return status;
    } catch (error) {
      cached = null;
      throw error;
    }
  };
}
