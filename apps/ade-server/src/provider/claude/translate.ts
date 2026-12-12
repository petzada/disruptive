/**
 * Claude Agent SDK output (`SDKMessage`) → normalized `ProviderEvent`s.
 *
 * - Text and thinking stream from the partial events (`includePartialMessages`): a block is
 *   `content_block_start` → `*_delta` → `content_block_stop`. The complete `assistant` message that
 *   follows repeats the block; it only adds text when nothing was streamed for that API message (a
 *   CLI or fake without partial events).
 * - Tool calls start at `content_block_start` (`tool_use`) or at the `assistant` message, whichever
 *   comes first; the complete input comes with the `assistant` message. The result comes in a `user`
 *   message (`tool_result`).
 * - Messages of subagents (`parent_tool_use_id` set) are left out: the timeline shows the main loop,
 *   and the `Agent`/`Task` call itself carries the subagent's final report as its output.
 * - `result` ends the turn. In streaming input, `usage` is per turn while `total_cost_usd` and
 *   `modelUsage` add up over the session: the cost of a turn is the difference to the previous total.
 *
 * Adapted from T3 Code (v0.1.15, apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts: stream
 * and tool projection, usage-limit handling), much reduced.
 */
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

import type { ProviderError, ProviderEvent, ProviderTurnUsage } from "../ProviderAdapter.ts";

/** Tool outputs are cut to this many characters (a `cat` of a large file would bloat the database). */
export const MAX_TOOL_OUTPUT_CHARS = 64_000;

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord => typeof value === "object" && value !== null;
const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

interface StreamBlock {
  readonly itemId: string;
  readonly kind: "text" | "thinking" | "tool";
  text: string;
}

/** Text of a `tool_result` content: a string, or the text blocks joined (images become a mark). */
export function toolResultOutput(content: unknown): string {
  let text: string;
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    text = content
      .map((block) => {
        if (!isRecord(block)) return "";
        if (block.type === "text") return str(block.text) ?? "";
        if (block.type === "image") return "[image]";
        return "";
      })
      .filter((piece) => piece !== "")
      .join("\n");
  } else text = content === undefined || content === null ? "" : JSON.stringify(content);
  return text.length > MAX_TOOL_OUTPUT_CHARS ? `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n[...]` : text;
}

/** `resetsAt` of the SDK is in epoch seconds. */
const resetIso = (resetsAt: unknown): string | undefined => {
  const seconds = typeof resetsAt === "number" ? resetsAt : Number.NaN;
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : undefined;
};

const errorKindOf = (sdkError: string | undefined): ProviderError["kind"] => {
  switch (sdkError) {
    case "rate_limit":
    case "billing_error":
      return "rate_limit";
    case "authentication_failed":
    case "oauth_org_not_allowed":
    case "account_on_hold":
    case "verification_required":
      return "auth";
    case "overloaded":
    case "server_error":
      return "overloaded";
    default:
      return "other";
  }
};

export class ClaudeTranslator {
  /** API message ids whose text or thinking came as partial events. */
  readonly #streamedMessages = new Set<string>();
  /** Blocks of the API message being streamed, by stream index. */
  #blocks = new Map<number, StreamBlock>();
  #streamMessageId = "";
  readonly #toolCalls = new Set<string>();
  #itemCounter = 0;
  /** `true` once `interrupt()` was asked for in this turn: the error result is then an interruption. */
  interruptRequested = false;
  #assistantError: { kind: ProviderError["kind"]; text?: string } | null = null;
  #rateLimitResetsAt: string | undefined;
  /** Session-wide `total_cost_usd` at the end of the previous turn. `undefined`: unknown (resumed). */
  #previousTotalCost: number | undefined;
  #model: string | undefined;

  constructor(options: { readonly resumed: boolean }) {
    this.#previousTotalCost = options.resumed ? undefined : 0;
  }

  #nextItemId(prefix: string): string {
    this.#itemCounter += 1;
    return `${prefix}:${this.#itemCounter}`;
  }

  translate(message: SDKMessage): ReadonlyArray<ProviderEvent> {
    switch (message.type) {
      case "system":
        if (message.subtype === "init") {
          this.#model = message.model;
          return [{ type: "session.started", sessionId: message.session_id, model: message.model }];
        }
        return [];
      case "stream_event":
        if (message.parent_tool_use_id !== null) return [];
        return this.#streamEvent(message.event as unknown);
      case "assistant":
        if (message.parent_tool_use_id !== null) return [];
        return this.#assistant(message.message as unknown, message.error);
      case "user":
        if (message.parent_tool_use_id !== null) return [];
        return this.#toolResults(message.message as unknown);
      case "rate_limit_event": {
        const info = message.rate_limit_info;
        const overage =
          info.overageStatus === "allowed" ||
          info.overageStatus === "allowed_warning" ||
          info.isUsingOverage === true ||
          info.overageInUse === true;
        if (info.status === "rejected" && !overage) this.#rateLimitResetsAt = resetIso(info.resetsAt);
        else if (info.status !== "rejected") this.#rateLimitResetsAt = undefined;
        return [];
      }
      case "result":
        return this.#result(message);
      default:
        return [];
    }
  }

  #streamEvent(event: unknown): ReadonlyArray<ProviderEvent> {
    if (!isRecord(event)) return [];
    switch (event.type) {
      case "message_start": {
        const apiMessage = isRecord(event.message) ? event.message : {};
        this.#streamMessageId = str(apiMessage.id) ?? this.#nextItemId("msg");
        this.#blocks = new Map();
        return [];
      }
      case "content_block_start": {
        const index = num(event.index);
        const block = isRecord(event.content_block) ? event.content_block : {};
        if (block.type === "text" || block.type === "thinking") {
          const kind = block.type;
          const itemId = `${this.#streamMessageId}:${index}`;
          const initial = kind === "text" ? (str(block.text) ?? "") : (str(block.thinking) ?? "");
          this.#blocks.set(index, { itemId, kind, text: initial });
          this.#streamedMessages.add(this.#streamMessageId);
          const events: Array<ProviderEvent> = [{ type: "content.started", itemId, kind }];
          if (initial !== "") events.push({ type: "content.delta", itemId, text: initial });
          return events;
        }
        if (block.type === "tool_use" || block.type === "server_tool_use" || block.type === "mcp_tool_use") {
          const callId = str(block.id);
          if (callId === undefined) return [];
          this.#blocks.set(index, { itemId: callId, kind: "tool", text: "" });
          if (this.#toolCalls.has(callId)) return [];
          this.#toolCalls.add(callId);
          return [{ type: "tool.started", callId, name: str(block.name) ?? "tool", input: {} }];
        }
        return [];
      }
      case "content_block_delta": {
        const block = this.#blocks.get(num(event.index));
        const delta = isRecord(event.delta) ? event.delta : {};
        if (block === undefined || block.kind === "tool") return [];
        const text =
          delta.type === "text_delta"
            ? str(delta.text)
            : delta.type === "thinking_delta"
              ? str(delta.thinking)
              : undefined;
        if (text === undefined || text === "") return [];
        block.text += text;
        return [{ type: "content.delta", itemId: block.itemId, text }];
      }
      case "content_block_stop": {
        const index = num(event.index);
        const block = this.#blocks.get(index);
        if (block === undefined || block.kind === "tool") return [];
        this.#blocks.delete(index);
        return [{ type: "content.completed", itemId: block.itemId, text: block.text }];
      }
      default:
        return [];
    }
  }

  #assistant(apiMessage: unknown, sdkError: string | undefined): ReadonlyArray<ProviderEvent> {
    if (!isRecord(apiMessage)) return [];
    const id = str(apiMessage.id) ?? "";
    const streamed = id !== "" && this.#streamedMessages.has(id);
    const events: Array<ProviderEvent> = [];
    const content = Array.isArray(apiMessage.content) ? apiMessage.content : [];
    const texts: Array<string> = [];
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === "text" || block.type === "thinking") {
        const text = block.type === "text" ? (str(block.text) ?? "") : (str(block.thinking) ?? "");
        if (block.type === "text") texts.push(text);
        if (streamed || text === "") continue;
        const itemId = this.#nextItemId(id === "" ? "block" : id);
        events.push({ type: "content.started", itemId, kind: block.type });
        events.push({ type: "content.delta", itemId, text });
        events.push({ type: "content.completed", itemId, text });
      } else if (block.type === "tool_use" || block.type === "server_tool_use" || block.type === "mcp_tool_use") {
        const callId = str(block.id);
        if (callId === undefined) continue;
        const input = block.input ?? {};
        if (this.#toolCalls.has(callId)) events.push({ type: "tool.input", callId, input });
        else {
          this.#toolCalls.add(callId);
          events.push({ type: "tool.started", callId, name: str(block.name) ?? "tool", input });
        }
      }
    }
    if (sdkError !== undefined) {
      const text = texts.join("\n").trim();
      this.#assistantError = { kind: errorKindOf(sdkError), ...(text === "" ? {} : { text }) };
    }
    const usage = isRecord(apiMessage.usage) ? apiMessage.usage : undefined;
    if (usage !== undefined) {
      const used =
        num(usage.input_tokens) +
        num(usage.cache_creation_input_tokens) +
        num(usage.cache_read_input_tokens) +
        num(usage.output_tokens);
      if (used > 0) events.push({ type: "context.usage", usedTokens: used });
    }
    return events;
  }

  #toolResults(apiMessage: unknown): ReadonlyArray<ProviderEvent> {
    if (!isRecord(apiMessage) || !Array.isArray(apiMessage.content)) return [];
    const events: Array<ProviderEvent> = [];
    for (const block of apiMessage.content) {
      if (!isRecord(block) || block.type !== "tool_result") continue;
      const callId = str(block.tool_use_id);
      if (callId === undefined) continue;
      events.push({
        type: "tool.completed",
        callId,
        output: toolResultOutput(block.content),
        isError: block.is_error === true,
      });
    }
    return events;
  }

  #result(message: Extract<SDKMessage, { type: "result" }>): ReadonlyArray<ProviderEvent> {
    const totalCost = num(message.total_cost_usd);
    const costUsd =
      this.#previousTotalCost === undefined ? undefined : Math.max(0, totalCost - this.#previousTotalCost);
    this.#previousTotalCost = totalCost;

    let windowTokens: number | undefined;
    const modelUsage = isRecord(message.modelUsage) ? message.modelUsage : {};
    const current = this.#model === undefined ? undefined : modelUsage[this.#model];
    for (const entry of [current, ...Object.values(modelUsage)]) {
      if (isRecord(entry) && num(entry.contextWindow) > 0) {
        windowTokens = num(entry.contextWindow);
        break;
      }
    }

    const usage: JsonRecord = isRecord(message.usage) ? message.usage : {};
    const turnUsage: ProviderTurnUsage = {
      inputTokens: num(usage.input_tokens),
      outputTokens: num(usage.output_tokens),
      cacheReadTokens: num(usage.cache_read_input_tokens),
      cacheWriteTokens: num(usage.cache_creation_input_tokens),
      ...(costUsd === undefined ? {} : { costUsd }),
      durationMs: num(message.duration_ms),
      ...(this.#model === undefined ? {} : { model: this.#model }),
    };

    const events: Array<ProviderEvent> = [];
    if (windowTokens !== undefined) {
      // The window size only comes with the result.
      events.push({ type: "context.usage", windowTokens });
    }

    const failed = message.subtype !== "success" || message.is_error;
    const interrupted = this.interruptRequested;
    let outcome: "success" | "interrupted" | "error" = "success";
    let error: ProviderError | undefined;
    if (interrupted) outcome = "interrupted";
    else if (failed) {
      outcome = "error";
      const assistantError = this.#assistantError;
      const kind = this.#rateLimitResetsAt !== undefined ? "rate_limit" : (assistantError?.kind ?? "other");
      const text =
        message.subtype === "success"
          ? message.result
          : message.errors.length > 0
            ? message.errors.join("\n")
            : (assistantError?.text ?? message.subtype);
      error = {
        kind,
        message: text.trim() === "" ? (assistantError?.text ?? message.subtype) : text,
        retryable: kind !== "auth",
        ...(kind === "rate_limit" && this.#rateLimitResetsAt !== undefined
          ? { resetsAt: this.#rateLimitResetsAt }
          : {}),
      };
    }
    events.push({ type: "turn.completed", outcome, usage: turnUsage, ...(error === undefined ? {} : { error }) });

    // Per-turn state.
    this.interruptRequested = false;
    this.#assistantError = null;
    this.#blocks = new Map();
    return events;
  }
}
