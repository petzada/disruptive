/**
 * What the setup of a new worktree runs (spec m1/02 §Criação item 7), decided from the files of the
 * worktree itself (so the script is the one of the thread's branch):
 * 1. `.disruptive/setup.ps1` (PowerShell) or `.disruptive/setup.sh` (Git Bash on Windows). On Windows
 *    the `.ps1` comes first; elsewhere the `.sh`.
 * 2. Else the install of the lockfile, in the order of the spec: `bun.lock` → `bun install`,
 *    `package-lock.json` → `npm ci`, `pnpm-lock.yaml` → `pnpm install --frozen-lockfile`.
 * 3. Else nothing (`null`).
 */
import { existsSync } from "node:fs";
import { join, win32 } from "node:path";

import { windowsPowerShellPath } from "../terminal/shell.ts";

export type Env = Readonly<Record<string, string | undefined>>;
export type Which = (command: string) => string | null;

export type PackageManager = "bun" | "npm" | "pnpm";

export interface SetupPlan {
  readonly kind: "script" | "install";
  /** For display: `.disruptive/setup.ps1`, `bun install`... */
  readonly label: string;
  /** Program and arguments. */
  readonly argv: ReadonlyArray<string>;
}

export interface DetectOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: Env;
  readonly which?: Which;
  /**
   * Replaces the command of a package manager (tests: a fake manager, never a real install).
   * The `label` stays the real one.
   */
  readonly installCommands?: Partial<Record<PackageManager, ReadonlyArray<string>>>;
  /**
   * The server's own executable (`process.execPath`). In the desktop it is the compiled sidecar, which is
   * Bun inside: it is never used as the `bun` of a setup (issue #145), only a `bun` found on the PATH.
   */
  readonly execPath?: string;
}

/** Lockfile → manager and arguments, in the order of the spec. */
export const LOCKFILES: ReadonlyArray<{
  readonly file: string;
  readonly manager: PackageManager;
  readonly args: ReadonlyArray<string>;
}> = [
  { file: "bun.lock", manager: "bun", args: ["install"] },
  { file: "package-lock.json", manager: "npm", args: ["ci"] },
  { file: "pnpm-lock.yaml", manager: "pnpm", args: ["install", "--frozen-lockfile"] },
];

export const SETUP_PS1 = ".disruptive/setup.ps1";
export const SETUP_SH = ".disruptive/setup.sh";

const defaultWhich =
  (env: Env): Which =>
  (command) =>
    env.PATH === undefined && env.Path === undefined
      ? Bun.which(command)
      : Bun.which(command, { PATH: env.PATH ?? env.Path ?? "" });

const samePath = (a: string, b: string, platform: NodeJS.Platform) =>
  platform === "win32" ? win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase() : a === b;

/**
 * `bun` for an install: the one on the PATH, never the server's own executable (the compiled sidecar
 * runs Bun inside, but it is not a full `bun` for installs). Then `~/.bun/bin`, then the bare name.
 */
export function findBun(platform: NodeJS.Platform, env: Env, which: Which, execPath: string): string {
  const found = which("bun");
  if (found !== null && !samePath(found, execPath, platform)) return found;
  const path = platform === "win32" ? win32 : { join };
  const exe = platform === "win32" ? "bun.exe" : "bun";
  const home = env.USERPROFILE ?? env.HOME;
  for (const dir of [env.BUN_INSTALL && path.join(env.BUN_INSTALL, "bin"), home && path.join(home, ".bun", "bin")]) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    if (!samePath(candidate, execPath, platform) && existsSync(candidate)) return candidate;
  }
  return "bun";
}

/** PowerShell for a script: `pwsh` if on the PATH, else Windows PowerShell (Windows) or `null`. */
function powerShell(platform: NodeJS.Platform, env: Env, which: Which): string | null {
  const pwsh = which("pwsh");
  if (pwsh !== null) return pwsh;
  if (platform !== "win32") return null;
  return which("powershell.exe") ?? windowsPowerShellPath(env);
}

/**
 * Git Bash on Windows: `bin\bash.exe` next to the `git` on the PATH (`<Git>\cmd\git.exe`), else the
 * default install folder. Never `System32\bash.exe`, which is WSL. Elsewhere, `bash`, else `sh`.
 */
export function findBash(platform: NodeJS.Platform, env: Env, which: Which): string {
  if (platform !== "win32") return which("bash") ?? which("sh") ?? "/bin/sh";
  const git = which("git");
  const candidates: Array<string> = [];
  if (git !== null) {
    const root = win32.dirname(win32.dirname(git));
    candidates.push(win32.join(root, "bin", "bash.exe"), win32.join(root, "usr", "bin", "bash.exe"));
  }
  for (const base of [
    env.ProgramFiles,
    env["ProgramFiles(x86)"],
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs"),
  ]) {
    if (base) candidates.push(win32.join(base, "Git", "bin", "bash.exe"));
  }
  return candidates.find((path) => existsSync(path)) ?? "bash.exe";
}

/**
 * Argv of a package manager. On Windows `npm` and `pnpm` are `.cmd` shims, which only `cmd.exe` can
 * run: `cmd.exe /d /c "<shim>" <args>` (no `/s`, so cmd keeps the quotes around a path with spaces).
 */
function managerArgv(
  manager: PackageManager,
  args: ReadonlyArray<string>,
  platform: NodeJS.Platform,
  which: Which,
  env: Env,
  execPath: string,
): ReadonlyArray<string> {
  const resolved = manager === "bun" ? findBun(platform, env, which, execPath) : (which(manager) ?? manager);
  if (platform === "win32" && /\.(cmd|bat)$/i.test(resolved)) return ["cmd.exe", "/d", "/c", resolved, ...args];
  return [resolved, ...args];
}

/** The setup of the worktree at `dir`, or `null` when there is nothing to run. */
export function detectSetup(dir: string, options: DetectOptions = {}): SetupPlan | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const which = options.which ?? defaultWhich(env);
  const execPath = options.execPath ?? process.execPath;

  const ps1 = join(dir, SETUP_PS1);
  const sh = join(dir, SETUP_SH);
  const scripts: Array<() => SetupPlan | null> = [
    () => {
      if (!existsSync(ps1)) return null;
      const shell = powerShell(platform, env, which);
      if (shell === null) return null;
      return {
        kind: "script",
        label: SETUP_PS1,
        argv: [shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1],
      };
    },
    () => (existsSync(sh) ? { kind: "script", label: SETUP_SH, argv: [findBash(platform, env, which), sh] } : null),
  ];
  if (platform !== "win32") scripts.reverse();
  for (const script of scripts) {
    const plan = script();
    if (plan !== null) return plan;
  }

  for (const lock of LOCKFILES) {
    if (!existsSync(join(dir, lock.file))) continue;
    const override = options.installCommands?.[lock.manager];
    return {
      kind: "install",
      label: [lock.manager, ...lock.args].join(" "),
      argv: override ?? managerArgv(lock.manager, lock.args, platform, which, env, execPath),
    };
  }
  return null;
}
