/**
 * The summary of a compaction (spec m1/04 §Compactação, step 1; ADR 0003 §Compactação):
 *
 * 1. With an Anthropic API key in Ajustes › Chaves (the desktop vault, Credential Manager entry
 *    `anthropic-api-key.disruptive`, read fresh each time), Claude Haiku 5.5 through the API reads the
 *    thread's transcript (built from the saved messages) and writes the summary.
 * 2. Without a key, or when the API call fails, Claude Code itself does it in a hidden turn: the
 *    thread's session is resumed as a fork (`forkSession`, `persistSession: false`), with no tools and
 *    one turn, so the live session and the saved transcript stay untouched and nothing reaches the
 *    timeline. Same model as the thread, so the whole context fits.
 *
 * The key never goes to a log, an error message or the agent's environment.
 */

import { type SDKUserMessage, query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import Anthropic from "@anthropic-ai/sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { readCredential } from "../../github/credentialManager.ts";
import { KEYRING_SERVICE } from "../../github/keyring.ts";
import {
  CompactionSummarizer,
  type CompactionSummarizerShape,
  hiddenTurnPrompt,
  SUMMARY_INSTRUCTIONS,
  type SummaryRequest,
  type SummaryResult,
} from "../../orchestration/compaction.ts";
import { resolveClaudeExecutable } from "../../textGeneration/claudeExecutable.ts";
import { type QueryFunction, sdkUserMessage, sessionEnv } from "./ClaudeAdapter.ts";

/** Account of the Anthropic API key in the vault (same as `apps/web/src/settings/api.ts`). */
export const ANTHROPIC_KEY_ACCOUNT = "anthropic-api-key";
export const SUMMARY_MODEL = "claude-haiku-5-5";
const SUMMARY_MAX_TOKENS = 16000;

export interface ClaudeSummarizerOptions {
  /** The API key, or `null` without one. Default: the vault (Windows), else none. */
  readonly apiKey?: () => string | null;
  /** The API call. Tests pass a fake. */
  readonly callApi?: (key: string, system: string, transcript: string) => Promise<string>;
  /** The Agent SDK's `query` (hidden turn). Tests pass a fake. */
  readonly query?: QueryFunction;
  readonly claudePath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly resolveExecutable?: () => string | undefined;
}

/** Rough size of a text in tokens (4 characters each): the summary's thinking is not part of it. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

function vaultKey(): string | null {
  if (process.platform !== "win32") return null;
  try {
    const value = readCredential(KEYRING_SERVICE, ANTHROPIC_KEY_ACCOUNT)?.trim();
    return value ? value : null;
  } catch {
    return null;
  }
}

async function haikuSummary(key: string, system: string, transcript: string): Promise<string> {
  const client = new Anthropic({ apiKey: key });
  const response = await client.messages.create({
    model: SUMMARY_MODEL,
    max_tokens: SUMMARY_MAX_TOKENS,
    system,
    messages: [{ role: "user", content: `<conversation>\n${transcript}\n</conversation>` }],
  });
  if (response.stop_reason === "refusal") throw new Error("the model declined to summarize");
  const text = response.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("")
    .trim();
  if (text === "") throw new Error("empty summary");
  return text;
}

async function hiddenTurn(request: SummaryRequest, options: ClaudeSummarizerOptions): Promise<string> {
  if (request.sessionId === undefined) throw new Error("no agent session to summarize");
  const executable =
    options.resolveExecutable !== undefined
      ? options.resolveExecutable()
      : resolveClaudeExecutable(options.claudePath === undefined ? {} : { configuredPath: options.claudePath });
  if (executable === undefined) throw new Error("Claude Code not found");
  const query = options.query ?? sdkQuery;
  const prompt = hiddenTurnPrompt(request.previousSummary);
  const input: AsyncIterable<SDKUserMessage> = {
    async *[Symbol.asyncIterator]() {
      yield sdkUserMessage({ text: prompt, images: [] });
    },
  };
  const run = query({
    prompt: input,
    options: {
      cwd: request.cwd,
      pathToClaudeCodeExecutable: executable,
      env: sessionEnv(options.env ?? process.env, false),
      resume: request.sessionId,
      forkSession: true,
      persistSession: false,
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      maxTurns: 1,
      ...(request.model === "default" || request.model === "" ? {} : { model: request.model }),
    },
  });
  try {
    for await (const message of run) {
      if (message.type !== "result") continue;
      if (message.subtype === "success" && !message.is_error && message.result.trim() !== "") {
        return message.result.trim();
      }
      throw new Error(`claude result: ${message.subtype}`);
    }
    throw new Error("claude: no result");
  } finally {
    run.close();
  }
}

export const make = (options: ClaudeSummarizerOptions = {}): CompactionSummarizerShape => ({
  summarize: async (request): Promise<SummaryResult> => {
    const key = (options.apiKey ?? vaultKey)();
    if (key !== null && request.transcript.trim() !== "") {
      try {
        const previous =
          request.previousSummary === undefined
            ? ""
            : `\n\nThe conversation already started from this earlier summary; fold it in:\n<earlier-summary>\n${request.previousSummary}\n</earlier-summary>`;
        const summary = await (options.callApi ?? haikuSummary)(
          key,
          `${SUMMARY_INSTRUCTIONS}${previous}`,
          request.transcript,
        );
        return { summary, tokens: estimateTokens(summary), via: "api" };
      } catch {
        // A bad key or an API outage: Claude Code itself tries next.
      }
    }
    const summary = await hiddenTurn(request, options);
    return { summary, tokens: estimateTokens(summary), via: "provider" };
  },
});

export const layer = (options: ClaudeSummarizerOptions = {}): Layer.Layer<CompactionSummarizer> =>
  Layer.effect(
    CompactionSummarizer,
    Effect.sync(() => CompactionSummarizer.of(make(options))),
  );
