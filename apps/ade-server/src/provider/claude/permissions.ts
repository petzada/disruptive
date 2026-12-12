/**
 * Claude Code permissions (ADR 0003 §Permissão, spec m1/03 §Adaptador):
 * - thread mode → SDK mode: `auto` → `auto` (Claude's classifier approves or sends the request to
 *   `canUseTool`), `bypass` → `bypassPermissions`. As in T3 Code (v0.1.15,
 *   apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts `claudeRuntimeQueryPolicyForRuntimePolicy`,
 *   modes of packages/contracts/src/providerPolicy.ts), `canUseTool` is installed in every mode:
 *   `AskUserQuestion` and the user's own `ask` rules still reach it under bypass;
 * - "Sempre neste projeto": the rule goes to `<cwd>/.claude/settings.local.json` (`permissions.allow`),
 *   the file Claude Code reads as `localSettings`, so the next session does not ask either.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { PermissionMode, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";

import type { ProviderPermissionMode, ProviderQuestion } from "../ProviderAdapter.ts";

export interface ClaudePermissionOptions {
  readonly permissionMode: PermissionMode;
  readonly allowDangerouslySkipPermissions?: true;
}

export function claudePermissionOptions(mode: ProviderPermissionMode): ClaudePermissionOptions {
  return mode === "bypass"
    ? { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true }
    : { permissionMode: "auto" };
}

const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const COMMAND_TOOLS: ReadonlySet<string> = new Set(["Bash", "PowerShell", "BashOutput", "KillShell"]);

export type ApprovalKind = "tool" | "command" | "file-write" | "other" | "question";

export function approvalKind(toolName: string): ApprovalKind {
  if (toolName === "AskUserQuestion") return "question";
  if (COMMAND_TOOLS.has(toolName)) return "command";
  if (FILE_WRITE_TOOLS.has(toolName)) return "file-write";
  return "tool";
}

const field = (input: unknown, key: string): string | undefined => {
  if (typeof input !== "object" || input === null) return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
};

/** One line for the card: the command, the file, the URL, or the tool name. */
export function approvalSummary(toolName: string, input: unknown, title?: string): string {
  const target =
    field(input, "command") ??
    field(input, "file_path") ??
    field(input, "notebook_path") ??
    field(input, "path") ??
    field(input, "url") ??
    field(input, "pattern");
  if (target !== undefined) return `${toolName}: ${target.length > 200 ? `${target.slice(0, 200)}…` : target}`;
  return title ?? toolName;
}

const MAX_DETAIL_CHARS = 4000;

/** Longer text: the provider's reason and the input as JSON, cut to 4000 characters. */
export function approvalDetail(input: unknown, reason?: string): string {
  let json: string;
  try {
    json = JSON.stringify(input, null, 2) ?? "";
  } catch {
    json = String(input);
  }
  const text = reason === undefined || reason.trim() === "" ? json : `${reason}\n\n${json}`;
  return text.length > MAX_DETAIL_CHARS ? `${text.slice(0, MAX_DETAIL_CHARS)}…` : text;
}

/** The questions of an `AskUserQuestion` input. Malformed entries are dropped. */
export function askUserQuestions(input: unknown): ReadonlyArray<ProviderQuestion> {
  const questions = typeof input === "object" && input !== null ? (input as Record<string, unknown>).questions : null;
  if (!Array.isArray(questions)) return [];
  return questions.flatMap((entry): Array<ProviderQuestion> => {
    if (typeof entry !== "object" || entry === null) return [];
    const record = entry as Record<string, unknown>;
    if (typeof record.question !== "string") return [];
    const options = Array.isArray(record.options)
      ? record.options.flatMap((option) => {
          if (typeof option !== "object" || option === null) return [];
          const o = option as Record<string, unknown>;
          return typeof o.label === "string"
            ? [{ label: o.label, description: typeof o.description === "string" ? o.description : "" }]
            : [];
        })
      : [];
    return [
      {
        question: record.question,
        header: typeof record.header === "string" ? record.header : "",
        options,
        multiSelect: record.multiSelect === true,
      },
    ];
  });
}

/** `Tool` or `Tool(content)`, as Claude Code writes permission rules. */
const ruleString = (rule: { readonly toolName: string; readonly ruleContent?: string }) =>
  rule.ruleContent === undefined || rule.ruleContent === "" ? rule.toolName : `${rule.toolName}(${rule.ruleContent})`;

/**
 * The `allow` rules for "Sempre neste projeto": the ones the SDK suggested for this request (e.g.
 * `Bash(npm test:*)`), else the whole tool.
 */
export function rememberRules(toolName: string, suggestions: ReadonlyArray<PermissionUpdate> | undefined): string[] {
  const rules: Array<string> = [];
  for (const update of suggestions ?? []) {
    if (update.type !== "addRules" || update.behavior !== "allow") continue;
    for (const rule of update.rules) rules.push(ruleString(rule));
  }
  return rules.length > 0 ? [...new Set(rules)] : [toolName];
}

/** The same rules for the running session (the file is only read when a session starts). */
export function sessionRuleUpdate(rules: ReadonlyArray<string>): PermissionUpdate {
  return {
    type: "addRules",
    behavior: "allow",
    destination: "session",
    rules: rules.map((rule) => {
      const match = /^([^(]+)\((.*)\)$/s.exec(rule);
      return match ? { toolName: match[1] ?? rule, ruleContent: match[2] ?? "" } : { toolName: rule };
    }),
  };
}

/**
 * Adds `rules` to `permissions.allow` of `<cwd>/.claude/settings.local.json`, keeping everything else
 * in the file. Written to a temporary file first, then renamed. A file that is not valid JSON is
 * left alone (throws).
 */
export async function addLocalAllowRules(cwd: string, rules: ReadonlyArray<string>): Promise<void> {
  const dir = join(cwd, ".claude");
  const file = join(dir, "settings.local.json");
  let settings: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("settings.local.json is not a JSON object");
    }
    settings = parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const permissions =
    typeof settings.permissions === "object" && settings.permissions !== null && !Array.isArray(settings.permissions)
      ? (settings.permissions as Record<string, unknown>)
      : {};
  const allow = Array.isArray(permissions.allow)
    ? permissions.allow.filter((rule): rule is string => typeof rule === "string")
    : [];
  const next = [...allow];
  for (const rule of rules) if (!next.includes(rule)) next.push(rule);
  if (next.length === allow.length && Array.isArray(permissions.allow)) return;
  settings.permissions = { ...permissions, allow: next };
  await mkdir(dir, { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  await rename(temp, file);
}
