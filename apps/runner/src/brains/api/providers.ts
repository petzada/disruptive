/**
 * One streamed model call on a provider's HTTP API: Anthropic's Messages API or an OpenAI-compatible Chat Completions
 * endpoint. Built here (docs/08: "API direta" has no source to port). Without `tools` the call sends no tool
 * definition at all, and a tool request from the model anyway ends the call as `tool` (nothing runs). With `tools`
 * (M4-01, the run's `session.start.tools` under their exposed names) the definitions go native, and the model's calls
 * come back whole as `tool_calls` for the driver to send to the server; a provider-run tool (Anthropic's server tools)
 * still ends the call as `tool`.
 *
 * The provider's text never leaves this file except as the answer's deltas: an error becomes one short code, decided
 * from the HTTP status and at most the first bytes of the body, which are then dropped. The key goes into one header
 * and nowhere else; the endpoint must be `https`, without credentials, query or fragment.
 */
import type { Secret } from "../credentials.ts";
import { readSse } from "./sse.ts";

export type ApiProvider = "anthropic" | "openai";

export const API_PROVIDERS: readonly ApiProvider[] = ["anthropic", "openai"];

export const DEFAULT_BASE_URL: Readonly<Record<ApiProvider, string>> = {
  anthropic: "https://api.anthropic.com/v1",
  openai: "https://api.openai.com/v1",
};

export const ANTHROPIC_VERSION = "2023-06-01";
export const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;
/** Bytes of an error body read to tell a missing model or a quota apart. */
const ERROR_BODY_BYTES = 4_096;

/** A tool call the model made, with its exposed name. `input` is undefined when the arguments were not a JSON object. */
export interface ToolCallRequest {
  readonly id: string;
  readonly name: string;
  readonly rawInput: string;
  readonly input: Record<string, unknown> | undefined;
}

export interface ToolCallResult {
  readonly id: string;
  readonly text: string;
  readonly isError: boolean;
}

export type ChatMessage =
  | { readonly role: "user"; readonly content: string }
  | { readonly role: "assistant"; readonly content: string; readonly toolCalls?: readonly ToolCallRequest[] }
  | { readonly role: "tool"; readonly results: readonly ToolCallResult[] };

/** A tool definition as the provider gets it (exposed name). */
export interface ApiToolDef {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface ApiCall {
  readonly provider: ApiProvider;
  readonly baseUrl: string;
  readonly secret: Secret;
  readonly model: string;
  readonly system: string;
  readonly messages: readonly ChatMessage[];
  readonly maxOutputTokens: number;
  /** The run's tools. Absent or empty: no definition is sent and any tool request cuts the call. */
  readonly tools?: readonly ApiToolDef[];
  readonly signal: AbortSignal;
  readonly onDelta: (text: string) => void;
  /** Any sign of life from the provider (resets the silence timer). */
  readonly onActivity: () => void;
}

export interface Usage {
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export type ApiFailure =
  | "credential_rejected"
  | "model_unavailable"
  | "plan_limit"
  | "provider_unavailable"
  | "brain_failed"
  | "endpoint_invalid";

export type ApiOutcome =
  | { readonly kind: "ok"; readonly text: string; readonly usage?: Usage }
  /** The model asked for a tool it was not given: the call was cut, nothing ran. */
  | { readonly kind: "tool"; readonly usage?: Usage }
  /** The model asked for offered tools; `text` is what it said before. */
  | {
      readonly kind: "tool_calls";
      readonly text: string;
      readonly calls: readonly ToolCallRequest[];
      readonly usage?: Usage;
    }
  | { readonly kind: "error"; readonly code: ApiFailure; readonly usage?: Usage }
  /** The run's signal fired. */
  | { readonly kind: "aborted"; readonly usage?: Usage };

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** The endpoint, or undefined when it is not a plain `https` URL. */
export function endpointUrl(baseUrl: string, path: string): string | undefined {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return undefined;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}${path}`;
}

const MODEL_TEXT = /model|not[_ ]found/i;
const QUOTA_TEXT = /insufficient_quota|quota|credit|billing|balance|payment/i;

/** HTTP status and the start of the body → the failure code. */
export function classifyHttp(status: number, body: string): ApiFailure {
  if (status === 401 || status === 403) return "credential_rejected";
  if (status === 402) return "plan_limit";
  if (status === 404) return "model_unavailable";
  if (status === 429) return QUOTA_TEXT.test(body) ? "plan_limit" : "provider_unavailable";
  if (status === 400 || status === 422)
    return /model/i.test(body) && MODEL_TEXT.test(body) ? "model_unavailable" : "brain_failed";
  if (status === 408 || status >= 500) return "provider_unavailable";
  return "brain_failed";
}

/** An error inside the stream (Anthropic's `error` event, an OpenAI chunk with `error`). */
export function classifyStreamError(type: string, message: string): ApiFailure {
  const t = `${type} ${message}`;
  if (/authentication|permission|invalid[_ ]api[_ ]key|unauthorized/i.test(t)) return "credential_rejected";
  if (/billing|insufficient_quota|quota|credit/i.test(t)) return "plan_limit";
  if (/not_found|model_not_found|does not exist|unknown model/i.test(t)) return "model_unavailable";
  if (/overloaded|rate_limit|api_error|timeout|unavailable|server_error/i.test(t)) return "provider_unavailable";
  return "brain_failed";
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

async function readStart(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (text.length < ERROR_BODY_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    // a body that breaks is as good as none
  } finally {
    void reader.cancel().catch(() => {});
  }
  return text.slice(0, ERROR_BODY_BYTES);
}

const offered = (call: ApiCall) => (call.tools?.length ?? 0) > 0;

/** Providers want an object schema at the top. */
function objectSchema(schema: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return { ...schema, type: "object" };
}

function anthropicMessage(m: ChatMessage): Record<string, unknown> {
  if (m.role === "user") return { role: "user", content: m.content };
  if (m.role === "tool")
    return {
      role: "user",
      content: m.results.map((r) => ({
        type: "tool_result",
        tool_use_id: r.id,
        content: r.text,
        ...(r.isError ? { is_error: true } : {}),
      })),
    };
  if (!m.toolCalls?.length) return { role: "assistant", content: m.content };
  return {
    role: "assistant",
    content: [
      ...(m.content ? [{ type: "text", text: m.content }] : []),
      ...m.toolCalls.map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: c.input ?? {} })),
    ],
  };
}

function openaiMessages(m: ChatMessage): Record<string, unknown>[] {
  if (m.role === "user") return [{ role: "user", content: m.content }];
  if (m.role === "tool") return m.results.map((r) => ({ role: "tool", tool_call_id: r.id, content: r.text }));
  if (!m.toolCalls?.length) return [{ role: "assistant", content: m.content }];
  return [
    {
      role: "assistant",
      content: m.content || null,
      tool_calls: m.toolCalls.map((c) => ({
        id: c.id,
        type: "function",
        function: { name: c.name, arguments: c.rawInput || "{}" },
      })),
    },
  ];
}

function request(call: ApiCall): { url: string; init: RequestInit } | undefined {
  if (call.provider === "anthropic") {
    const url = endpointUrl(call.baseUrl, "/messages");
    if (!url) return undefined;
    return {
      url,
      init: {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          "anthropic-version": ANTHROPIC_VERSION,
          "x-api-key": call.secret.reveal(),
        },
        body: JSON.stringify({
          model: call.model,
          max_tokens: call.maxOutputTokens,
          // The bot's fixed prefix, marked for the provider's cache: the same bytes every turn.
          system: [{ type: "text", text: call.system, cache_control: { type: "ephemeral" } }],
          messages: call.messages.map(anthropicMessage),
          ...(offered(call)
            ? {
                tools: (call.tools ?? []).map((t) => ({
                  name: t.name,
                  description: t.description,
                  input_schema: objectSchema(t.inputSchema),
                })),
              }
            : {}),
          stream: true,
        }),
        signal: call.signal,
        redirect: "error",
      },
    };
  }
  const url = endpointUrl(call.baseUrl, "/chat/completions");
  if (!url) return undefined;
  return {
    url,
    init: {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        authorization: `Bearer ${call.secret.reveal()}`,
      },
      body: JSON.stringify({
        model: call.model,
        max_completion_tokens: call.maxOutputTokens,
        messages: [{ role: "system", content: call.system }, ...call.messages.flatMap(openaiMessages)],
        ...(offered(call)
          ? {
              tools: (call.tools ?? []).map((t) => ({
                type: "function",
                function: { name: t.name, description: t.description, parameters: objectSchema(t.inputSchema) },
              })),
            }
          : {}),
        stream: true,
        stream_options: { include_usage: true },
      }),
      signal: call.signal,
      redirect: "error",
    },
  };
}

/** Runs one streamed call. Never throws: every way it ends is an outcome. */
export async function streamCall(fetchImpl: Fetch, call: ApiCall): Promise<ApiOutcome> {
  const req = request(call);
  if (!req) return { kind: "error", code: "endpoint_invalid" };
  const state: StreamState = {
    text: "",
    model: "",
    inputTokens: 0,
    outputTokens: 0,
    finished: false,
    toolsOffered: offered(call),
    calls: new Map(),
  };
  const usage = (): Usage | undefined =>
    state.inputTokens > 0 || state.outputTokens > 0
      ? { model: state.model || call.model, inputTokens: state.inputTokens, outputTokens: state.outputTokens }
      : undefined;
  const withUsage = <T extends object>(o: T): T & { usage?: Usage } => {
    const u = usage();
    return u ? { ...o, usage: u } : o;
  };
  try {
    const res = await fetchImpl(req.url, req.init);
    call.onActivity();
    if (!res.ok) return { kind: "error", code: classifyHttp(res.status, await readStart(res)) };
    if (!res.body) return { kind: "error", code: "provider_unavailable" };
    const step = call.provider === "anthropic" ? anthropicEvent : openaiEvent;
    for await (const ev of readSse(res.body)) {
      call.onActivity();
      const out = step(ev.event, ev.data, state, call.onDelta);
      if (out) return withUsage(out);
      if (state.finished) break;
    }
    if (call.signal.aborted) return withUsage({ kind: "aborted" as const });
    // A stream cut before its end is not an answer.
    if (!state.finished) return withUsage({ kind: "error" as const, code: "provider_unavailable" as const });
    if (state.calls.size > 0) {
      const calls = [...state.calls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, c]) => ({ id: c.id, name: c.name, rawInput: c.json, input: parseInput(c.json) }));
      if (calls.some((c) => !c.id || !c.name)) return withUsage({ kind: "tool" as const });
      return withUsage({ kind: "tool_calls" as const, text: state.text, calls });
    }
    return withUsage({ kind: "ok" as const, text: state.text });
  } catch {
    if (call.signal.aborted) return withUsage({ kind: "aborted" as const });
    return withUsage({ kind: "error" as const, code: "provider_unavailable" as const });
  }
}

interface StreamState {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  finished: boolean;
  /** Tools were offered: the model's calls are collected instead of cutting the call. */
  readonly toolsOffered: boolean;
  /** The model's calls by block or choice index. */
  readonly calls: Map<number, { id: string; name: string; json: string }>;
}

/** Largest arguments text collected for one call. */
const MAX_CALL_JSON_CHARS = 256 * 1024;

function parseInput(json: string): Record<string, unknown> | undefined {
  if (json.trim() === "") return {};
  try {
    const v: unknown = JSON.parse(json);
    return isObj(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

function appendJson(state: StreamState, index: number, part: string): boolean {
  const call = state.calls.get(index);
  if (!call) return false;
  call.json += part;
  return call.json.length <= MAX_CALL_JSON_CHARS;
}

type Step = (
  event: string,
  data: string,
  state: StreamState,
  onDelta: (text: string) => void,
) => { kind: "tool" } | { kind: "error"; code: ApiFailure } | undefined;

function json(data: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(data);
    return isObj(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

const anthropicEvent: Step = (event, data, state, onDelta) => {
  const ev = json(data);
  if (!ev) return undefined;
  const type = str(ev.type) || event;
  switch (type) {
    case "message_start": {
      const message = isObj(ev.message) ? ev.message : {};
      state.model = str(message.model) || state.model;
      const u = isObj(message.usage) ? message.usage : {};
      state.inputTokens = num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens);
      state.outputTokens = num(u.output_tokens);
      return undefined;
    }
    case "content_block_start": {
      const block = isObj(ev.content_block) ? ev.content_block : {};
      const kind = str(block.type);
      if (kind === "tool_use" && state.toolsOffered) {
        const index = typeof ev.index === "number" ? ev.index : state.calls.size;
        state.calls.set(index, { id: str(block.id), name: str(block.name), json: "" });
        return undefined;
      }
      if (kind === "tool_use" || kind === "server_tool_use" || kind.endsWith("_tool_use")) return { kind: "tool" };
      return undefined;
    }
    case "content_block_delta": {
      const delta = isObj(ev.delta) ? ev.delta : {};
      if (delta.type === "text_delta" && str(delta.text)) {
        state.text += str(delta.text);
        onDelta(str(delta.text));
      }
      if (delta.type === "input_json_delta") {
        const index = typeof ev.index === "number" ? ev.index : -1;
        if (!state.toolsOffered || !appendJson(state, index, str(delta.partial_json))) return { kind: "tool" };
      }
      return undefined;
    }
    case "message_delta": {
      const u = isObj(ev.usage) ? ev.usage : {};
      if (num(u.output_tokens)) state.outputTokens = num(u.output_tokens);
      const delta = isObj(ev.delta) ? ev.delta : {};
      if (delta.stop_reason === "tool_use" && !state.toolsOffered) return { kind: "tool" };
      return undefined;
    }
    case "message_stop":
      state.finished = true;
      return undefined;
    case "error": {
      const error = isObj(ev.error) ? ev.error : {};
      return { kind: "error", code: classifyStreamError(str(error.type), str(error.message)) };
    }
    default:
      return undefined;
  }
};

const openaiEvent: Step = (_event, data, state, onDelta) => {
  if (data.trim() === "[DONE]") {
    state.finished = true;
    return undefined;
  }
  const chunk = json(data);
  if (!chunk) return undefined;
  if (isObj(chunk.error)) {
    const error = chunk.error;
    return { kind: "error", code: classifyStreamError(`${str(error.type)} ${str(error.code)}`, str(error.message)) };
  }
  state.model = str(chunk.model) || state.model;
  if (isObj(chunk.usage)) {
    state.inputTokens = num(chunk.usage.prompt_tokens);
    state.outputTokens = num(chunk.usage.completion_tokens);
  }
  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
  for (const choice of choices) {
    if (!isObj(choice)) continue;
    const delta = isObj(choice.delta) ? choice.delta : {};
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      if (!state.toolsOffered) return { kind: "tool" };
      for (const part of delta.tool_calls) {
        if (!isObj(part)) return { kind: "tool" };
        const index = typeof part.index === "number" ? part.index : 0;
        const fn = isObj(part.function) ? part.function : {};
        if (!state.calls.has(index)) state.calls.set(index, { id: "", name: "", json: "" });
        const call = state.calls.get(index);
        if (!call) return { kind: "tool" };
        if (str(part.id)) call.id = str(part.id);
        if (str(fn.name)) call.name += str(fn.name);
        if (!appendJson(state, index, str(fn.arguments))) return { kind: "tool" };
      }
    }
    if (isObj(delta.function_call)) return { kind: "tool" };
    if (str(delta.content)) {
      state.text += str(delta.content);
      onDelta(str(delta.content));
    }
    if (choice.finish_reason === "function_call") return { kind: "tool" };
    if (choice.finish_reason === "tool_calls" && !state.toolsOffered) return { kind: "tool" };
  }
  return undefined;
};
