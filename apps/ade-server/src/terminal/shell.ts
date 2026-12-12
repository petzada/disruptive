/**
 * Default shell and environment of a new terminal.
 *
 * Shell lookup and the PowerShell UTF-8 setup come from T3 Code (`apps/server/src/terminal/Manager.ts`),
 * pruned to what the spec asks: PowerShell 7 if it exists, else Windows PowerShell; on POSIX `$SHELL`.
 */
import { win32 } from "node:path";

export interface ShellCommand {
  readonly shell: string;
  readonly args?: ReadonlyArray<string>;
}

type Env = Readonly<Record<string, string | undefined>>;
type Which = (command: string) => string | null;

// PowerShell decodes native output with the console code page (often OEM 437), mangling UTF-8.
export const POWERSHELL_UTF8_SETUP = "[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new()";

const basename = (command: string) => command.split(/[\\/]+/).at(-1) ?? command;

/** Path of Windows PowerShell 5.1, which ships with every Windows. */
export function windowsPowerShellPath(env: Env): string {
  const root = env.SystemRoot?.trim() || env.windir?.trim() || "C:\\Windows";
  return win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** Arguments a shell gets when we start it: PowerShell is switched to UTF-8 and kept open. */
export function shellArgsFor(shell: string): ReadonlyArray<string> {
  const name = basename(shell).toLowerCase();
  if (name === "pwsh" || name === "pwsh.exe" || name === "powershell" || name === "powershell.exe") {
    return ["-NoLogo", "-NoExit", "-Command", POWERSHELL_UTF8_SETUP];
  }
  return [];
}

/**
 * The default shell: on Windows `pwsh` (PowerShell 7) if it is on the PATH, else Windows PowerShell;
 * elsewhere `$SHELL`, else `bash`, else `/bin/sh`.
 */
export function resolveDefaultShell(
  platform: NodeJS.Platform = process.platform,
  env: Env = process.env,
  which: Which = (command) => Bun.which(command),
): ShellCommand {
  let shell: string;
  if (platform === "win32") {
    shell = which("pwsh") ?? which("powershell.exe") ?? windowsPowerShellPath(env);
  } else {
    shell = env.SHELL?.trim() || which("bash") || "/bin/sh";
  }
  return { shell, args: shellArgsFor(shell) };
}

// Names that point at the server's own launch context, not at the user's terminal.
const ENV_BLOCKLIST = new Set([
  "PORT",
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
]);

/** The server's own variables (`ADE_TOKEN`, ...): they must never reach a shell. */
const isOwnVariable = (upper: string) => upper.startsWith("ADE_") || upper.startsWith("DISRUPTIVE_");

/**
 * Environment of a terminal: the server's, minus its own variables (the session token above all)
 * and multiplexer leftovers, plus `TERM=xterm-256color` and `COLORTERM=truecolor`.
 */
export function terminalEnv(base: Env = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (isOwnVariable(upper) || ENV_BLOCKLIST.has(upper)) continue;
    // Windows names are case-insensitive: drop any spelling of the keys set below.
    if (upper === "TERM" || upper === "COLORTERM") continue;
    env[key] = value;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.TERM_PROGRAM = "disruptive";
  return env;
}
