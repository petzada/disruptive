/**
 * How a bot's Claude Code starts (spec M2-04 §Manter sessões Claude no runner). After agentes.chat's
 * `claudeBrainArgs` and its `chat` profile (`apps/server/runner/brain.ts`), reduced:
 *
 * - the subscription the bot signed into inside its container, by device code, is the only account. The environment
 *   is built from an allowlist, so an API key, a custom endpoint or a cloud provider switch never reaches the CLI:
 *   there is no paid fallback, implicit or not;
 * - none of Claude Code's own tools (`--tools ""`, each one denied by name too), no settings files, hooks, skills or
 *   slash commands, and `dontAsk`, so whatever is not allowed is refused without a prompt. Without `tools` in
 *   `session.start` there is no MCP server either (`--strict-mcp-config` with none given). With them (M4-01), the only
 *   MCP server is the runner's `disruptive-tools` (`--mcp-config` file, still `--strict-mcp-config`), and only its
 *   tools are allowed, by name (`--allowedTools mcp__disruptive-tools__<name>`);
 * - the CLI drives the loop with stream-json in and out, one process per session kept between turns;
 * - the bot's instructions are appended to the system prompt from a file that only changes when they change, and the
 *   CLI's per-machine sections (folder, environment, git status) leave the system prompt, so the prefix stays byte for
 *   byte the same and the provider's cache stays warm;
 * - each project has its own working folder, and Claude Code keeps a session's history under its working folder, so
 *   one project's history is never found from another.
 */
import { join } from "node:path/posix";

/** Claude Code's own tools, denied by name as well as left out of `--tools` (a later CLI may add more: allowlist). */
export const DENIED_BUILTIN_TOOLS = [
  "Bash",
  "BashOutput",
  "KillShell",
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
  "Read",
  "Glob",
  "Grep",
  "LS",
  "WebFetch",
  "WebSearch",
  "Task",
  "Agent",
  "TodoWrite",
  "Skill",
  "SlashCommand",
  "ExitPlanMode",
  "EnterPlanMode",
  "PowerShell",
  "Monitor",
  "NotebookRead",
  "TaskOutput",
  "TaskStop",
  "AskUserQuestion",
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
] as const;

/**
 * Variables the CLI may inherit, by name. Everything else is dropped: notably `ANTHROPIC_API_KEY`,
 * `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `apiKeyHelper`
 * through settings (no settings load) and the runner's own machine credential.
 */
export const INHERITED_ENV = [
  "PATH",
  "LANG",
  "LC_ALL",
  "TZ",
  "TERM",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
] as const;

/**
 * Set on every CLI, whatever the image says: no telemetry, error reports, auto-update or non-essential traffic, and
 * no memory of the CLI's own (issue #347). The bot's memory is the product's, proposed through its tools: auto-memory
 * stays off (`CLAUDE_CODE_DISABLE_AUTO_MEMORY`) and no `CLAUDE.md` loads, from the bot's home, its Claude folder or a
 * project folder (`CLAUDE_CODE_DISABLE_CLAUDE_MDS`). Both are documented variables of Claude Code; with them, 2.1.347
 * (one patch past the image's 2.1.346) printed an `init` with no memory folder and, under `--tools ""`, no built-in
 * tool. The driver checks that `init` on every turn.
 */
export const FIXED_ENV: Readonly<Record<string, string>> = {
  DISABLE_AUTOUPDATER: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_COST_WARNINGS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
};

/** Where a bot's files live inside its volume. */
export interface ClaudePaths {
  /** The bot's home (`/home/bot`, its own volume). */
  readonly home: string;
  /** Claude Code's folder: the bot's sign-in and every session's history. Shared by the bot's projects. */
  readonly configDir: string;
  /** One working folder per project. */
  readonly projectsDir: string;
  /** The runner's own state: the session journal and the instruction files. */
  readonly stateDir: string;
}

export function claudePaths(home: string): ClaudePaths {
  return {
    home,
    configDir: join(home, ".claude"),
    projectsDir: join(home, "projects"),
    stateDir: join(home, ".disruptive"),
  };
}

/** The sign-in Claude Code writes after the device-code login. Only its presence is checked, never its content. */
export const credentialsFile = (paths: ClaudePaths) => join(paths.configDir, ".credentials.json");

/** The project's working folder. `projectId` is a UUID (checked by the contract), so it is a safe path segment. */
export const projectDir = (paths: ClaudePaths, projectId: string) => join(paths.projectsDir, projectId.toLowerCase());

/** The instruction file of a session, inside the runner's state (not in the project folder the model may read). */
export const instructionsFile = (paths: ClaudePaths, sessionId: string) =>
  join(paths.stateDir, "instructions", `${sessionId.toLowerCase()}.md`);

/** The MCP config of a session's CLI process (holds the bridge token: 0600, in the runner's state). */
export const mcpConfigFile = (paths: ClaudePaths, sessionId: string) =>
  join(paths.stateDir, "mcp", `${sessionId.toLowerCase()}.json`);

/** The `--mcp-config` content: `disruptive-tools` only. */
export function claudeMcpConfig(server: {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}): string {
  return JSON.stringify({
    mcpServers: {
      "disruptive-tools": { type: "stdio", command: server.command, args: [...server.args], env: { ...server.env } },
    },
  });
}

const ALLOWED_MCP_TOOL = /^mcp__disruptive-tools__[A-Za-z0-9_-]{1,64}$/;

const MODEL = /^[A-Za-z0-9._:\-[\]]{1,200}$/;
const CLI_SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ClaudeLaunch {
  readonly model: string;
  readonly instructionsFile: string;
  /** The CLI session: resumed when `resume`, created with this id otherwise. */
  readonly cliSession: string;
  readonly resume: boolean;
  /** The run's tools (M4-01): the MCP config file and the exposed tool names. Absent or empty: no MCP at all. */
  readonly tools?: { readonly mcpConfigFile: string; readonly allowed: readonly string[] };
}

export class LaunchError extends Error {
  constructor(readonly code: "invalid_model" | "invalid_session" | "invalid_tools") {
    super(`claude launch: ${code}`);
    this.name = "LaunchError";
  }
}

/** The argv after `claude` (spawned without a shell: no quoting, no expansion). */
export function claudeArgs(l: ClaudeLaunch): string[] {
  if (!MODEL.test(l.model)) throw new LaunchError("invalid_model");
  if (!CLI_SESSION.test(l.cliSession)) throw new LaunchError("invalid_session");
  const tools = l.tools && l.tools.allowed.length > 0 ? l.tools : undefined;
  if (tools && !tools.allowed.every((name) => ALLOWED_MCP_TOOL.test(name))) throw new LaunchError("invalid_tools");
  return [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--permission-mode",
    "dontAsk",
    "--model",
    l.model,
    "--append-system-prompt-file",
    l.instructionsFile,
    // Folder, environment and git status go to the first message instead of the system prompt: the prefix stays the
    // same bytes across turns and projects.
    "--exclude-dynamic-system-prompt-sections",
    ...(tools ? ["--mcp-config", tools.mcpConfigFile] : []),
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--tools",
    "",
    "--disallowedTools",
    DENIED_BUILTIN_TOOLS.join(","),
    ...(tools ? ["--allowedTools", tools.allowed.join(",")] : []),
    "--disable-slash-commands",
    l.resume ? "--resume" : "--session-id",
    l.cliSession,
  ];
}

/** The CLI's whole environment: the allowlist, the fixed switches, and the bot's own home and Claude folder. */
export function claudeEnv(paths: ClaudePaths, inherited: Readonly<Record<string, string | undefined>>) {
  const env: Record<string, string> = {};
  for (const name of INHERITED_ENV) {
    const value = inherited[name];
    if (value !== undefined && value !== "") env[name] = value;
  }
  return { ...env, ...FIXED_ENV, HOME: paths.home, CLAUDE_CONFIG_DIR: paths.configDir };
}
