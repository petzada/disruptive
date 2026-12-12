/**
 * Tool calls of the agent, as the timeline shows them (spec m1/03 §Timeline, design/guide-mensagem.html
 * §Passos): each call gets a kind (read, edit, command...), a target and a status; calls in sequence
 * of the same kind become one step ("Leu 6 arquivos"), and a finished run of steps has a one-line
 * summary ("Leu 4 arquivos, rodou 2 comandos"). No Solid and no text here: the words come from
 * packages/i18n (`thread.tool.*`).
 */
import type { Part } from "@disruptive/contracts";

export type ToolCall = Extract<Part, { type: "toolCall" }>;

export type ToolKind = "read" | "edit" | "write" | "command" | "search" | "web" | "agent" | "todo" | "mcp" | "other";

export type StepStatus = "running" | "done" | "error";

/** Calls in sequence of the same kind. */
export interface ToolStep {
  readonly kind: ToolKind;
  readonly calls: ReadonlyArray<ToolCall>;
  /** `running` while any call runs, `error` when any failed, else `done`. */
  readonly status: StepStatus;
  /** Sum of the calls that finished. */
  readonly durationMs: number | undefined;
}

const KIND_BY_NAME: Readonly<Record<string, ToolKind>> = {
  Read: "read",
  NotebookRead: "read",
  LS: "read",
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Write: "write",
  Bash: "command",
  BashOutput: "command",
  KillShell: "command",
  KillBash: "command",
  Grep: "search",
  Glob: "search",
  WebFetch: "web",
  WebSearch: "web",
  Task: "agent",
  Agent: "agent",
  TodoWrite: "todo",
};

export function toolKind(name: string): ToolKind {
  const known = KIND_BY_NAME[name];
  if (known !== undefined) return known;
  return name.startsWith("mcp__") ? "mcp" : "other";
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const stringField = (input: unknown, ...keys: string[]): string | undefined => {
  if (!isRecord(input)) return undefined;
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
};

/** `path` relative to `cwd` (the worktree), with forward slashes; unchanged when it is outside. */
export function relativePath(path: string, cwd: string | undefined): string {
  const normal = path.replaceAll("\\", "/");
  if (cwd === undefined || cwd === "") return normal;
  const base = cwd.replaceAll("\\", "/").replace(/\/+$/, "");
  const sameBase = normal.toLowerCase().startsWith(`${base.toLowerCase()}/`);
  return sameBase ? normal.slice(base.length + 1) : normal;
}

/** `mcp__github__create_issue` → `github · create_issue`. */
export function mcpLabel(name: string): string {
  const [, server, ...rest] = name.split("__");
  return server === undefined || rest.length === 0 ? name : `${server} · ${rest.join("__")}`;
}

/** What the call works on: the file, the command, the pattern, the URL... Undefined when there is none. */
export function toolTarget(call: ToolCall, cwd?: string): string | undefined {
  const input = call.input;
  switch (toolKind(call.name)) {
    case "read":
    case "edit":
    case "write": {
      const path = stringField(input, "file_path", "notebook_path", "path");
      return path === undefined ? undefined : relativePath(path, cwd);
    }
    case "command":
      return stringField(input, "command", "bash_id", "shell_id");
    case "search": {
      const pattern = stringField(input, "pattern", "query");
      return pattern;
    }
    case "web":
      return stringField(input, "url", "query");
    case "agent":
      return stringField(input, "description", "subagent_type");
    case "todo":
      return undefined;
    case "mcp":
      return mcpLabel(call.name);
    case "other":
      return call.name;
  }
}

/** Lines added and removed by an edit (a mini diff), from its input. Undefined for other tools. */
export function editStats(call: ToolCall): { additions: number; deletions: number } | undefined {
  const kind = toolKind(call.name);
  if (kind !== "edit" && kind !== "write") return undefined;
  const lines = (text: string | undefined) => (text === undefined || text === "" ? 0 : text.split("\n").length);
  const input = call.input;
  if (kind === "write") return { additions: lines(stringField(input, "content")), deletions: 0 };
  if (isRecord(input) && Array.isArray(input.edits)) {
    let additions = 0;
    let deletions = 0;
    for (const edit of input.edits) {
      additions += lines(stringField(edit, "new_string"));
      deletions += lines(stringField(edit, "old_string"));
    }
    return { additions, deletions };
  }
  return {
    additions: lines(stringField(input, "new_string", "new_source")),
    deletions: lines(stringField(input, "old_string")),
  };
}

export interface DiffLine {
  readonly kind: "add" | "del";
  readonly text: string;
}

/** The mini diff of an edit: removed lines, then added lines. */
export function editDiff(call: ToolCall): DiffLine[] {
  const kind = toolKind(call.name);
  const input = call.input;
  const pairs: Array<{ old: string | undefined; next: string | undefined }> = [];
  if (kind === "write") pairs.push({ old: undefined, next: stringField(input, "content") });
  else if (isRecord(input) && Array.isArray(input.edits)) {
    for (const edit of input.edits) {
      pairs.push({ old: stringField(edit, "old_string"), next: stringField(edit, "new_string") });
    }
  } else if (kind === "edit") {
    pairs.push({ old: stringField(input, "old_string"), next: stringField(input, "new_string", "new_source") });
  }
  const out: DiffLine[] = [];
  for (const pair of pairs) {
    if (pair.old !== undefined) for (const text of pair.old.split("\n")) out.push({ kind: "del", text });
    if (pair.next !== undefined) for (const text of pair.next.split("\n")) out.push({ kind: "add", text });
  }
  return out;
}

/**
 * The output of a call as text: a string as is; the text blocks of an array of content blocks
 * (`[{type: "text", text}]`); `stdout`/`stderr` of a shell result; else pretty JSON.
 */
export function outputText(output: unknown): string {
  if (output === undefined || output === null) return "";
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    const texts = output.map((block) => (typeof block === "string" ? block : (stringField(block, "text") ?? "")));
    if (texts.some((text) => text !== "")) return texts.filter((text) => text !== "").join("\n");
  }
  if (isRecord(output)) {
    const shell = [stringField(output, "stdout"), stringField(output, "stderr")].filter(
      (text): text is string => text !== undefined,
    );
    if (shell.length > 0) return shell.join("\n");
    const text = stringField(output, "text", "content", "result");
    if (text !== undefined) return text;
  }
  try {
    return JSON.stringify(output, null, 2) ?? "";
  } catch {
    return String(output);
  }
}

/** Lines shown before "ver tudo". */
export const OUTPUT_PREVIEW_LINES = 12;

/** The first `max` lines of `text`, and how many were left out. */
export function truncateLines(text: string, max: number = OUTPUT_PREVIEW_LINES): { text: string; hidden: number } {
  const lines = text.split("\n");
  if (lines.length <= max) return { text, hidden: 0 };
  return { text: lines.slice(0, max).join("\n"), hidden: lines.length - max };
}

function stepStatus(calls: ReadonlyArray<ToolCall>): StepStatus {
  if (calls.some((call) => call.status === "running")) return "running";
  return calls.some((call) => call.status === "error") ? "error" : "done";
}

function stepDuration(calls: ReadonlyArray<ToolCall>): number | undefined {
  let total: number | undefined;
  for (const call of calls) if (call.durationMs !== undefined) total = (total ?? 0) + call.durationMs;
  return total;
}

/** Kinds that merge when in sequence. A command or a subagent is its own step: each one matters. */
const MERGEABLE: ReadonlySet<ToolKind> = new Set<ToolKind>(["read", "edit", "write", "search", "web", "todo"]);

/** Groups a run of calls (in order) into steps: calls in sequence of the same mergeable kind join. */
export function groupSteps(calls: ReadonlyArray<ToolCall>): ToolStep[] {
  const groups: ToolCall[][] = [];
  let kinds: ToolKind[] = [];
  for (const call of calls) {
    const kind = toolKind(call.name);
    const last = groups[groups.length - 1];
    if (last !== undefined && kinds[kinds.length - 1] === kind && MERGEABLE.has(kind)) last.push(call);
    else {
      groups.push([call]);
      kinds = [...kinds, kind];
    }
  }
  return groups.map((group, index) => ({
    kind: kinds[index] ?? "other",
    calls: group,
    status: stepStatus(group),
    durationMs: stepDuration(group),
  }));
}

export interface RunSummaryItem {
  readonly kind: ToolKind;
  /** Calls of this kind in the run. */
  readonly count: number;
}

/** Kinds of a run, in the order they first appear, with how many calls each ("Leu 4 arquivos, rodou 2 comandos"). */
export function summarizeRun(calls: ReadonlyArray<ToolCall>): RunSummaryItem[] {
  const counts = new Map<ToolKind, number>();
  for (const call of calls) {
    const kind = toolKind(call.name);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return [...counts].map(([kind, count]) => ({ kind, count }));
}

/** Steps shown before "Mostrar N passos anteriores" (DESIGN.md: passos mostram os 3 últimos). */
export const VISIBLE_STEPS = 3;
