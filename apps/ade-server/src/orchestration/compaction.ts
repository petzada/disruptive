/**
 * Our compaction (spec m1/04 §Compactação, ADR 0003 §Compactação): what the orchestrator needs to
 * summarize a thread and start the agent over from the summary.
 *
 * - `CompactionSummarizer`: writes the structured summary (objective, decisions, files touched, current
 *   state, next steps). The app's one (`provider/claude/ClaudeSummarizer.ts`) asks Claude Haiku 5.5
 *   through the API when there is a key in Ajustes › Chaves, else Claude Code itself in a hidden turn.
 * - `buildTranscript`: the thread as text, from the saved messages, for the API path (the hidden turn
 *   reads the session itself).
 * - `shouldAutoCompact`: the 85% trigger (the percentage and the switch come from Ajustes).
 *
 * Plain promises (no Effect), like `ProviderAdapter`: the tests pass a fake without a runtime.
 */
import type { Message, Part } from "@disruptive/contracts";
import * as Context from "effect/Context";

export interface SummaryRequest {
  readonly threadId: string;
  /** Folder of the thread. */
  readonly cwd: string;
  /** Model of the thread (`default` = the provider's default). */
  readonly model: string;
  /** The provider session to summarize (the hidden turn forks it). */
  readonly sessionId?: string;
  /** The summary of the previous compaction, which the session only has in its system prompt. */
  readonly previousSummary?: string;
  /** The thread since the previous compaction, as text (`buildTranscript`). */
  readonly transcript: string;
}

export interface SummaryResult {
  readonly summary: string;
  /** Size of the summary in tokens, as the model reported it (its output). */
  readonly tokens: number;
  /** `api`: Claude Haiku through the API key; `provider`: a hidden turn of the thread's agent. */
  readonly via: "api" | "provider";
}

export interface CompactionSummarizerShape {
  readonly summarize: (request: SummaryRequest) => Promise<SummaryResult>;
}

export class CompactionSummarizer extends Context.Service<CompactionSummarizer, CompactionSummarizerShape>()(
  "disruptive/ade/CompactionSummarizer",
) {}

/** The instruction for the summary, in English (the language of the agent's prompts). */
export const SUMMARY_INSTRUCTIONS = [
  "Write a structured summary of the conversation so far, so that a fresh session of the coding agent can",
  "go on with the work using only this summary. Use these sections, in this order, as Markdown headings:",
  "## Objective, ## Decisions, ## Files touched, ## Current state, ## Next steps.",
  "Be specific: keep file paths, commands, names, error messages and open questions verbatim.",
  "Write it in the language the user writes in. Answer with the summary only, with no preamble.",
].join(" ");

/** Prompt of the hidden turn (Claude Code): the instruction, plus the summary it already started from. */
export function hiddenTurnPrompt(previousSummary: string | undefined): string {
  if (previousSummary === undefined || previousSummary.trim() === "") return SUMMARY_INSTRUCTIONS;
  return `${SUMMARY_INSTRUCTIONS}\n\nThis session already started from an earlier summary; fold it in:\n\n<earlier-summary>\n${previousSummary}\n</earlier-summary>`;
}

/** Each tool input and output goes in cut to this many characters. */
const TOOL_TEXT_LIMIT = 2000;
/** Whole transcript cap (about 600 thousand tokens, well inside Haiku's window): the oldest part goes. */
export const TRANSCRIPT_LIMIT = 2_400_000;

const clip = (text: string, limit: number) => (text.length <= limit ? text : `${text.slice(0, limit)} […]`);

const asText = (value: unknown): string => {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

function partText(part: Part): string | null {
  switch (part.type) {
    case "text":
      return part.text === "" ? null : part.text;
    case "fileRef":
      return `@${part.path}`;
    case "image":
      return "[image]";
    case "toolCall": {
      const input = clip(asText(part.input), TOOL_TEXT_LIMIT);
      const output = clip(asText(part.output), TOOL_TEXT_LIMIT);
      return `[tool ${part.name} (${part.status})] input: ${input}${output === "" ? "" : `\noutput: ${output}`}`;
    }
    case "error":
      return `[error] ${part.message}`;
    case "marker":
      return part.kind === "interrupted" ? "[the user interrupted the turn]" : null;
    case "thinking":
    case "approval":
      return null;
  }
}

/**
 * The messages after the last `compacted` marker, as `User:`/`Assistant:` blocks. Over
 * `TRANSCRIPT_LIMIT`, the oldest characters are dropped (with a note), never the newest.
 */
export function buildTranscript(messages: ReadonlyArray<Message>, limit: number = TRANSCRIPT_LIMIT): string {
  let start = 0;
  messages.forEach((message, index) => {
    if (message.parts.some((part) => part.type === "marker" && part.kind === "compacted")) start = index + 1;
  });
  const blocks: Array<string> = [];
  for (const message of messages.slice(start)) {
    const texts = message.parts.map(partText).filter((text): text is string => text !== null);
    if (texts.length === 0) continue;
    const who = message.role === "user" ? "User" : message.role === "assistant" ? "Assistant" : "System";
    blocks.push(`${who}:\n${texts.join("\n")}`);
  }
  const transcript = blocks.join("\n\n");
  if (transcript.length <= limit) return transcript;
  return `[older part of the conversation left out]\n\n${transcript.slice(transcript.length - limit)}`;
}

/** The summary of the last compaction among `messages`, if any. */
export function lastSummary(messages: ReadonlyArray<Message>): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    for (const part of messages[index]?.parts ?? []) {
      if (part.type === "marker" && part.kind === "compacted" && part.summary !== undefined) return part.summary;
    }
  }
  return undefined;
}

/** What the agent's next session gets in its system prompt after a compaction. */
export function summarySystemAppend(summary: string): string {
  return [
    "The conversation with the user was compacted to save context. This is the summary of everything before",
    "this point; go on with the work from it.",
    "",
    "<conversation-summary>",
    summary,
    "</conversation-summary>",
  ].join("\n");
}

export interface AutoCompactSettings {
  readonly autoCompact: boolean;
  readonly autoCompactPercent: number;
}

/** True when the context use reached the percentage of Ajustes (85 by default) and the switch is on. */
export function shouldAutoCompact(
  context: { readonly usedTokens?: number; readonly windowTokens?: number },
  settings: AutoCompactSettings,
): boolean {
  if (!settings.autoCompact) return false;
  const { usedTokens, windowTokens } = context;
  if (usedTokens === undefined || windowTokens === undefined || windowTokens <= 0) return false;
  return (usedTokens / windowTokens) * 100 >= settings.autoCompactPercent;
}
