/**
 * Which tool calls the runner lets a brain send to the server (spec m2/03: "Somente comandos tipados de sessão e
 * ferramentas autorizadas"). Deterministic and deny-first, after agentes.chat's `command-policy.ts`, reduced to what a
 * bot's container needs today:
 *
 * - a tool without a rule in the policy is blocked. The default policy has no rule, so nothing runs until the gateway
 *   and its tests (M2-07) hand the runner a policy;
 * - generic host commands (shells, exec, installers, desktop, VNC, docker, ssh…) are blocked even if a policy lists
 *   them: `createToolPolicy` refuses such a rule outright;
 * - arguments must be a plain JSON object within a size limit, and pass the rule's own check when it has one.
 *
 * This is the runner's side only. The server checks bot, project, turn and authorization again on every call.
 */

/** Generic host access, never a tool: the name, or the name followed by `.`, `_` or `-`. */
const HOST_COMMAND =
  /^(?:bash|sh|zsh|fish|shell|exec|execute|eval|run|run_command|run_code|command|cmd|terminal|pty|tty|spawn|process|system|sudo|su|host|install|uninstall|update|upgrade|apt|npm|pip|vnc|desktop|screen_share|ssh|scp|docker|kubectl|machine)(?:$|[._-])/;

/** Tool names the protocol accepts at all (same shape as the contract's `ToolName`). */
const TOOL_NAME = /^[a-z][a-z0-9_.-]{0,63}$/;

export const DEFAULT_MAX_ARGS_CHARS = 64 * 1024;

export interface ToolRule {
  /** Extra check of the arguments (types, allowed values). Absent: any plain object within the size limit. */
  readonly validate?: (args: Readonly<Record<string, unknown>>) => boolean;
  /** Largest JSON size of the arguments. Default `DEFAULT_MAX_ARGS_CHARS`. */
  readonly maxArgsChars?: number;
}

export interface ToolPolicy {
  readonly tools: ReadonlyMap<string, ToolRule>;
}

export type ToolDenial = "invalid_name" | "host_command" | "not_in_policy" | "invalid_args" | "args_too_large";

export type ToolDecision = { readonly allowed: true } | { readonly allowed: false; readonly reason: ToolDenial };

/** No tool at all: what the runner starts with. */
export const EMPTY_POLICY: ToolPolicy = { tools: new Map() };

export function isHostCommand(name: string): boolean {
  return HOST_COMMAND.test(name.toLowerCase());
}

/** Builds a policy. A rule for an invalid name or a host command is a programming error, not a quiet skip. */
export function createToolPolicy(rules: Readonly<Record<string, ToolRule>>): ToolPolicy {
  const tools = new Map<string, ToolRule>();
  for (const [name, rule] of Object.entries(rules)) {
    if (!TOOL_NAME.test(name)) throw new Error(`invalid tool name in policy: ${JSON.stringify(name)}`);
    if (isHostCommand(name)) throw new Error(`host commands cannot be allowed: ${name}`);
    tools.set(name, rule);
  }
  return { tools };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Decides one call. Anything this cannot read with certainty is denied. */
export function decideTool(policy: ToolPolicy, name: string, args: unknown): ToolDecision {
  if (!TOOL_NAME.test(name)) return { allowed: false, reason: "invalid_name" };
  if (isHostCommand(name)) return { allowed: false, reason: "host_command" };
  const rule = policy.tools.get(name);
  if (!rule) return { allowed: false, reason: "not_in_policy" };
  if (!isPlainObject(args)) return { allowed: false, reason: "invalid_args" };
  let json: string;
  try {
    json = JSON.stringify(args);
  } catch {
    return { allowed: false, reason: "invalid_args" };
  }
  if (json.length > (rule.maxArgsChars ?? DEFAULT_MAX_ARGS_CHARS)) return { allowed: false, reason: "args_too_large" };
  if (rule.validate) {
    let ok = false;
    try {
      ok = rule.validate(args);
    } catch {
      ok = false;
    }
    if (!ok) return { allowed: false, reason: "invalid_args" };
  }
  return { allowed: true };
}

/**
 * The policy of one run whose `session.start` carried `tools` (M4-01 §Runner): only those names, nothing else. A host
 * command name is skipped rather than allowed (the server never offers one; this side does not trust that).
 */
export function policyFromTools(tools: readonly { readonly name: string }[]): ToolPolicy {
  const rules: Record<string, ToolRule> = {};
  for (const tool of tools) {
    if (!TOOL_NAME.test(tool.name) || isHostCommand(tool.name)) continue;
    rules[tool.name] = {};
  }
  return createToolPolicy(rules);
}
