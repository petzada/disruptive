/**
 * Finds the Claude Code installed on the PC, for `pathToClaudeCodeExecutable` (ADR 0003 §Agentes,
 * spike 0.5.3): inside the compiled sidecar the SDK cannot find a CLI by itself, and on Windows it
 * spawns without a shell, so the path must be a real `.exe`, never a `.cmd` shim.
 *
 * Order: explicit path → `claude` on `PATH` → `~/.local/bin/claude[.exe]`. A Windows shim found on
 * `PATH` is followed to the executable behind it (npm, WinGet and pnpm layouts).
 *
 * Port of T3 Code (v0.1.15, apps/server/src/provider/Drivers/ClaudeExecutable.ts), without Effect
 * services and without the `cli.js` entry (it needs a JavaScript runtime the SDK would not have).
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32 } from "node:path";

const WINDOWS_SHIM_EXTENSIONS: ReadonlySet<string> = new Set([".cmd", ".bat", ".ps1"]);

/** npm puts `bin/claude.exe` in the package; WinGet's `Links\claude.cmd` forwards to `..\Packages`. */
const PACKAGE_ENTRY_CANDIDATES = [
  ["node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"],
  ["..", "Packages", "Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe", "claude.exe"],
] as const;

/** pnpm's launcher holds `@"%~dp0\..\global\v11\<hash>\node_modules\...\claude.exe"  %*`. */
const PNPM_LAUNCHER_TARGET = /^@"%~dp0\\([^"%\r\n]+)"[ \t]+%\*[ \t]*\r?$/m;
const CLAUDE_PACKAGE_EXECUTABLE_SUFFIX = "\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";

export type FileCheck = (path: string) => boolean;

const isFile: FileCheck = (path) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

function launcherTarget(shimPath: string): string | undefined {
  let contents: string;
  try {
    contents = readFileSync(shimPath, "utf8");
  } catch {
    return undefined;
  }
  const target = PNPM_LAUNCHER_TARGET.exec(contents)?.[1];
  if (target === undefined) return undefined;
  const executable = win32.join(win32.dirname(shimPath), target);
  return executable.toLowerCase().endsWith(CLAUDE_PACKAGE_EXECUTABLE_SUFFIX) ? executable : undefined;
}

/** The executable behind a Windows shim, or `undefined`. */
export function executableBehindShim(shimPath: string, exists: FileCheck = isFile): string | undefined {
  const dir = win32.dirname(shimPath);
  for (const segments of PACKAGE_ENTRY_CANDIDATES) {
    const candidate = win32.join(dir, ...segments);
    if (exists(candidate)) return candidate;
  }
  const target = launcherTarget(shimPath);
  return target !== undefined && exists(target) ? target : undefined;
}

export interface ResolveClaudeOptions {
  /** Path set by the user (Ajustes). Used as is when it exists. */
  readonly configuredPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  /** `PATH` lookup. Default `Bun.which`. */
  readonly which?: (command: string) => string | null;
  readonly exists?: FileCheck;
}

/** Path of the installed Claude Code CLI, or `undefined` when it is not installed. */
export function resolveClaudeExecutable(options: ResolveClaudeOptions = {}): string | undefined {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? isFile;
  const which = options.which ?? ((command: string) => Bun.which(command));
  const windows = platform === "win32";

  if (options.configuredPath !== undefined && exists(options.configuredPath)) return options.configuredPath;

  const fromPath = which(windows ? "claude.exe" : "claude") ?? (windows ? which("claude") : null);
  if (fromPath !== null) {
    if (!windows || !WINDOWS_SHIM_EXTENSIONS.has(win32.extname(fromPath).toLowerCase())) return fromPath;
    const behind = executableBehindShim(fromPath, exists);
    if (behind !== undefined) return behind;
  }

  const local = join(options.home ?? homedir(), ".local", "bin", windows ? "claude.exe" : "claude");
  return exists(local) ? local : undefined;
}

/**
 * Environment of the CLI child process: the parent's, without the inherited `ANTHROPIC_*` and
 * `CLAUDE*` variables (they would route the CLI away from the `~/.claude` login), except
 * `CLAUDE_CONFIG_DIR`; and with the claude.ai connectors off (`ENABLE_CLAUDEAI_MCP_SERVERS=false`),
 * which cost hundreds of thousands of tokens per turn (spike 0.5.3, finding 2).
 */
export function claudeChildEnv(base: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (/^(ANTHROPIC_|CLAUDE)/i.test(key) && key.toUpperCase() !== "CLAUDE_CONFIG_DIR") continue;
    env[key] = value;
  }
  env.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
  return env;
}
