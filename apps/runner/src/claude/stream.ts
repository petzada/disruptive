/**
 * Claude Code's `--output-format stream-json` lines → the few events a bot's session needs. Reduced port of
 * agentes.chat's `ClaudeStreamParser` (`apps/server/runner/brain.ts`): only the main conversation counts
 * (`parent_tool_use_id` null), text streams as deltas (`--include-partial-messages`), and a turn ends at its `result`,
 * which carries the CLI's session id (the next turn's `--resume`) and the turn's usage.
 *
 * Kept from the original: the error words that tell a missing or refused sign-in, a plan limit or an unavailable
 * model apart. Dropped: steering, subagents' progress, compaction, plan-usage reports, retries' timings and every tool
 * of ours (tools stay off until the M2-07 policy, so a `tool_use` here is a breach the driver stops on).
 *
 * The CLI's text is data: nothing here follows it. Provider text never leaves the runner: a failure becomes one short
 * code (`BrainFailure`).
 */

/** Why a turn failed, as the short code `failed {code}` carries (contract: never the provider's text). */
export type BrainFailure =
  | "login_required"
  | "plan_limit"
  | "model_unavailable"
  | "resume_unavailable"
  | "provider_unavailable"
  | "brain_failed";

export type StreamEvent =
  /**
   * The CLI started and named its session (it may still refuse the turn: this is no proof of work). `tools` is the
   * CLI's own list of the tools the model gets (absent when the CLI did not print one); `memory` is true when it
   * names a memory folder (auto-memory on).
   */
  | {
      readonly kind: "init";
      readonly session: string;
      readonly tools?: readonly string[];
      readonly memory?: true;
    }
  | { readonly kind: "delta"; readonly text: string }
  /**
   * The model itself answered on the main conversation (not an error, not a message the CLI made up): proof the CLI
   * is working on the turn's message. A refused sign-in, a plan limit or an unknown model never gives this.
   */
  | { readonly kind: "reply" }
  /** The model asked for a tool. Tools are off in this build, so the driver stops the turn. */
  | { readonly kind: "tool_use"; readonly name: string }
  | {
      readonly kind: "result";
      readonly session?: string;
      readonly usage?: { readonly model: string; readonly inputTokens: number; readonly outputTokens: number };
      /** Absent: the turn succeeded. */
      readonly failure?: BrainFailure;
    };

/** Plan exhausted, in the wordings Claude Code used so far ("usage limit", "hit your weekly limit", …). */
const LIMIT_TEXT = /usage limit|hit your (?:[\w-]+ )?limit|limit reached|out of extra usage|spend limit/i;
/** The server throttling everyone, which it says is not the plan's limit. */
const NOT_LIMIT_TEXT = /not your usage limit/i;
const AUTH_TEXT = /not logged in|\/login|invalid api key|authentication|oauth token|please run .*login/i;
const MODEL_TEXT = /issue with the selected model|not_found_error.{0,40}model:|model[_ ]not[_ ]found/i;
const RESUME_TEXT = /no conversation found|session .{0,40}not found/i;
const PROVIDER_TEXT =
  /overloaded|\b5\d\d\b|\bE(?:CONNRESET|CONNREFUSED|TIMEDOUT|NOTFOUND|AI_AGAIN)\b|socket hang up|connection error|fetch failed/i;
const SESSION = /^[A-Za-z0-9._:-]{1,200}$/;
const MODEL = /^[A-Za-z0-9._:\-[\]]{1,200}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const realModel = (v: unknown) => {
  const s = str(v).trim();
  return s && !s.startsWith("<") && MODEL.test(s) ? s : "";
};

/** One parser per CLI process: it remembers the session and what the current turn streamed. */
export class ClaudeStreamParser {
  session: string | undefined;
  private streamed = false;
  private model = "";
  private authFailed = false;
  private limited = false;

  /** Clears what a turn tracks; call before writing the turn's message. */
  beginTurn(): void {
    this.streamed = false;
    this.model = "";
    this.authFailed = false;
    this.limited = false;
  }

  push(raw: string): StreamEvent[] {
    const line = raw.trim();
    if (!line.startsWith("{")) return [];
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return [];
    }
    // Each event names its own session; the driver refuses one that is not the session it started.
    const sid = str(ev.session_id);
    const eventSession = sid && SESSION.test(sid) ? sid : undefined;
    if (eventSession && this.session === undefined) this.session = eventSession;
    const main = ev.parent_tool_use_id === null || ev.parent_tool_use_id === undefined;
    switch (ev.type) {
      case "system":
        if (ev.subtype === "api_retry") {
          this.authFailed = ev.error === "authentication_failed" || ev.error_status === 401;
          if (ev.error === "rate_limit") this.limited = true;
        }
        return ev.subtype === "init" && eventSession ? [initEvent(ev, eventSession)] : [];
      case "stream_event": {
        if (!main) return [];
        const e = isObj(ev.event) ? ev.event : {};
        if (e.type === "message_start" && isObj(e.message)) this.model = realModel(e.message.model) || this.model;
        const delta = isObj(e.delta) ? e.delta : {};
        if (e.type === "content_block_delta" && delta.type === "text_delta" && str(delta.text)) {
          this.streamed = true;
          return [{ kind: "delta", text: str(delta.text) }];
        }
        return [];
      }
      case "assistant": {
        if (!main) return [];
        this.authFailed = ev.error === "authentication_failed";
        if (ev.error === "rate_limit") this.limited = true;
        const message = isObj(ev.message) ? ev.message : {};
        // An error, or a message the CLI wrote itself (`<synthetic>`, as older CLIs did for a limit): not the model.
        const fromModel = typeof ev.error !== "string" && !str(message.model).startsWith("<");
        if (fromModel) this.model = realModel(message.model) || this.model;
        const content = Array.isArray(message.content) ? message.content : [];
        const out: StreamEvent[] = fromModel ? [{ kind: "reply" }] : [];
        for (const block of content) {
          if (!isObj(block)) continue;
          if (block.type === "tool_use") out.push({ kind: "tool_use", name: str(block.name).slice(0, 64) });
          // An older CLI without partial messages: the whole block at once.
          else if (block.type === "text" && str(block.text) && !this.streamed && fromModel)
            out.push({ kind: "delta", text: str(block.text) });
        }
        this.streamed = false;
        return out;
      }
      case "rate_limit_event": {
        const info = isObj(ev.rate_limit_info) ? ev.rate_limit_info : {};
        if (info.status === "rejected") this.limited = true;
        return [];
      }
      case "result":
        return [this.result(ev, eventSession)];
      default:
        return [];
    }
  }

  private result(ev: Record<string, unknown>, session: string | undefined): StreamEvent {
    const usage = isObj(ev.usage) ? ev.usage : {};
    const inputTokens =
      num(usage.input_tokens) + num(usage.cache_read_input_tokens) + num(usage.cache_creation_input_tokens);
    const outputTokens = num(usage.output_tokens);
    const model = this.model || realModel(isObj(ev.modelUsage) ? Object.keys(ev.modelUsage)[0] : "");
    const base = {
      kind: "result" as const,
      ...(session ? { session } : {}),
      ...(model && (inputTokens > 0 || outputTokens > 0) ? { usage: { model, inputTokens, outputTokens } } : {}),
    };
    const failed = ev.is_error === true || (typeof ev.subtype === "string" && ev.subtype !== "success");
    if (!failed) return base;
    const text = str(ev.result) || (Array.isArray(ev.errors) ? ev.errors.map(str).join("\n") : "");
    return { ...base, failure: classify(text, this.authFailed, this.limited) };
  }
}

const MAX_INIT_TOOLS = 1_000;

function initEvent(ev: Record<string, unknown>, session: string): StreamEvent {
  const tools = Array.isArray(ev.tools)
    ? ev.tools
        .slice(0, MAX_INIT_TOOLS)
        .filter((t): t is string => typeof t === "string")
        .map((t) => t.slice(0, 200))
    : undefined;
  const memory = isObj(ev.memory_paths) && Object.values(ev.memory_paths).some((v) => typeof v === "string" && v);
  return {
    kind: "init",
    session,
    ...(tools !== undefined ? { tools } : {}),
    ...(memory ? { memory: true as const } : {}),
  };
}

/** The failure code for a failed turn's text. The text itself is dropped right here. */
export function classify(text: string, authFailed = false, limited = false): BrainFailure {
  if (RESUME_TEXT.test(text)) return "resume_unavailable";
  if (MODEL_TEXT.test(text)) return "model_unavailable";
  if (authFailed || AUTH_TEXT.test(text)) return "login_required";
  if ((limited || LIMIT_TEXT.test(text)) && !NOT_LIMIT_TEXT.test(text)) return "plan_limit";
  if (PROVIDER_TEXT.test(text)) return "provider_unavailable";
  return "brain_failed";
}

/** One owner message on the CLI's `--input-format stream-json` stdin. */
export function userMessageLine(text: string): string {
  return `${JSON.stringify({
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
    session_id: "",
  })}\n`;
}
