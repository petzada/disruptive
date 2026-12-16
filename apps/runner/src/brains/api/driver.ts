/**
 * The API brain of a bot's container (spec M2-04 §Integrar cérebros por API e ACP; ADR 0004 "API com chave, para
 * qualquer modelo"). `brain.model` is `provider/model`: `anthropic/<model>` (Messages API) or `openai/<model>` (any
 * OpenAI-compatible endpoint, whose URL comes with the key). Same turn path as Claude Code's driver:
 *
 * - A run is one turn: each `message` is one model call, in order, and the run is `done` when every message was
 *   answered, with the session's history id as `resumeId`.
 * - The key comes only from the `CredentialProvider` (the Vault, M2-08). None: the run fails with `credential_missing`
 *   before any request. Never from the environment, never logged (`Secret`).
 * - Isolation: the history is the runner's own, per server session (one per bot, project and conversation), in
 *   `BrainStore`. Another project's session or another session's resume id is refused, as in Claude's journal.
 * - Stable prefix: the bot's instructions are the system prompt, byte for byte the same, marked for the provider's
 *   cache. Incremental history: only whole successful turns are kept and sent back.
 * - Tools (M4-01): without `run.tools` no tool is offered, and a tool request from the model cuts the call and fails
 *   the run with `tool_blocked`. With them, their definitions go native (exposed names, `bridge.ts`); each call the
 *   model makes goes to the server as `requestTool` (its real name), one after the other, its result comes back to
 *   the model (external content delimited as data), and the model is called again, at most `MAX_TOOL_ROUNDS` times
 *   per message (past it, `tool_loop`). Arguments that are not a JSON object never become a call: the model gets an
 *   error result. While a call waits for the server the silence timer is paused. The history keeps only the turn's
 *   text (every round's text, joined), never the tool calls or their results: the next turn starts from the words.
 * - Interrupt aborts the request. A model unavailable, a refused key, a quota or a provider down end the run with a
 *   short code; the history is untouched, so the conversation goes on with the next turn. Nothing is retried here.
 * - Usage: every call that reports tokens sends `usage`, even when the turn then fails.
 */
import { canonicalUuid } from "../../claude/journal.ts";
import { type Logger, silentLogger } from "../../log.ts";
import { realScheduler, type Scheduler } from "../../scheduler.ts";
import type { BrainDriver, RunInfo, RunIO } from "../../sessions.ts";
import { type ExposedTool, exposeTools, formatSettlement, hasTools, reverseMap } from "../../tools/bridge.ts";
import { type Credential, type CredentialProvider, fetchCredential } from "../credentials.ts";
import { splitRoute } from "../failures.ts";
import type { BrainStore } from "../store.ts";
import {
  API_PROVIDERS,
  type ApiProvider,
  type ChatMessage,
  DEFAULT_BASE_URL,
  DEFAULT_MAX_OUTPUT_TOKENS,
  type Fetch,
  streamCall,
  type ToolCallResult,
} from "./providers.ts";

export const DEFAULT_API_SILENCE_MS = 5 * 60_000;
/** Most characters of history sent with a call; the oldest turns go first. */
export const DEFAULT_MAX_HISTORY_CHARS = 400_000;
/** Most model calls with tool results for one message. */
export const MAX_TOOL_ROUNDS = 16;

export interface ApiDriverOptions {
  readonly credentials: CredentialProvider;
  readonly store: BrainStore;
  readonly fetch?: Fetch;
  readonly scheduler?: Scheduler;
  readonly log?: Logger;
  readonly silenceMs?: number;
  readonly maxOutputTokens?: number;
  readonly maxHistoryChars?: number;
  readonly newId?: () => string;
}

interface Turn {
  readonly run: RunInfo;
  readonly io: RunIO;
  readonly sessionId: string;
  readonly provider: ApiProvider;
  readonly model: string;
  readonly queue: { messageId: string; text: string }[];
  readonly controller: AbortController;
  /** The run's tools under their exposed names (empty: none offered). */
  readonly tools: readonly ExposedTool[];
  readonly reverse: ReadonlyMap<string, string>;
  credential: Credential | undefined;
  /** Messages handed to this run so far. */
  received: number;
  busy: boolean;
  ended: boolean;
  silence: unknown;
  /** A tool call is waiting for the server: no silence timer meanwhile. */
  waitingTool: boolean;
}

const isProvider = (p: string): p is ApiProvider => (API_PROVIDERS as readonly string[]).includes(p);

export class ApiBrainDriver implements BrainDriver {
  private readonly bySession = new Map<string, Turn>();
  private readonly byRun = new Map<string, Turn>();
  private readonly scheduler: Scheduler;
  private readonly log: Logger;
  private readonly fetch: Fetch;

  constructor(private readonly opts: ApiDriverOptions) {
    this.scheduler = opts.scheduler ?? realScheduler;
    this.log = opts.log ?? silentLogger;
    this.fetch = opts.fetch ?? ((url, init) => fetch(url, init));
  }

  start(run: RunInfo, io: RunIO): void {
    if (run.brain.kind !== "api") {
      io.failed("brain_unavailable");
      return;
    }
    const route = splitRoute(run.brain.model);
    if (!route || !isProvider(route.provider)) {
      io.failed("invalid_brain");
      return;
    }
    const key = canonicalUuid(run.sessionId) ?? run.sessionId;
    if (this.bySession.has(key)) {
      io.failed("session_busy");
      return;
    }
    const plan = this.opts.store.plan(run.sessionId, run.projectId, run.resumeId);
    if (!plan.ok) {
      this.log("warn", "api session binding refused", { runId: run.runId, code: plan.code });
      io.failed(plan.code);
      return;
    }
    const tools = hasTools(run.tools) ? exposeTools(run.tools) : [];
    const turn: Turn = {
      run,
      io,
      sessionId: plan.sessionId,
      provider: route.provider,
      model: route.model,
      queue: [],
      controller: new AbortController(),
      tools,
      reverse: reverseMap(tools),
      credential: undefined,
      received: 0,
      busy: false,
      ended: false,
      silence: undefined,
      waitingTool: false,
    };
    this.bySession.set(plan.sessionId, turn);
    this.byRun.set(run.runId, turn);
    run.signal.addEventListener("abort", () => this.end(turn), { once: true });
    this.armSilence(turn);
    void this.prepare(turn, plan.projectId, plan.entry !== undefined);
  }

  message(runId: string, messageId: string, text: string): void {
    const turn = this.byRun.get(runId);
    if (!turn || turn.ended) return;
    turn.queue.push({ messageId, text });
    turn.received++;
    this.pump(turn);
  }

  close(): void {
    for (const turn of [...this.byRun.values()]) this.end(turn);
  }

  /** Gets the key, then binds the session: only now does the run really start. */
  private async prepare(turn: Turn, projectId: string, existing: boolean): Promise<void> {
    const result = await fetchCredential(this.opts.credentials, {
      provider: turn.provider,
      projectId,
      sessionId: turn.sessionId,
      signal: turn.controller.signal,
    });
    if (turn.ended) return;
    if (!result.ok) {
      this.log("warn", "no credential for the api brain", { runId: turn.run.runId, provider: turn.provider });
      this.fail(turn, "credential_missing");
      return;
    }
    try {
      if (!existing) this.opts.store.bind(turn.sessionId, projectId, this.opts.newId?.() ?? crypto.randomUUID());
    } catch {
      this.fail(turn, "runner_error");
      return;
    }
    turn.credential = result.credential;
    this.pump(turn);
  }

  private pump(turn: Turn): void {
    if (turn.ended || turn.busy || !turn.credential) return;
    for (;;) {
      const next = turn.queue.shift();
      if (!next) {
        if (turn.received > 0) this.finish(turn);
        return;
      }
      if (this.opts.store.isCompleted(turn.sessionId, next.messageId)) {
        this.log("info", "message already answered; no new call", { runId: turn.run.runId });
        continue;
      }
      turn.busy = true;
      void this.call(turn, turn.credential, next);
      return;
    }
  }

  private async call(turn: Turn, credential: Credential, next: { messageId: string; text: string }): Promise<void> {
    const messages: ChatMessage[] = [...this.history(turn.sessionId), { role: "user", content: next.text }];
    let said = "";
    for (let round = 0; ; round++) {
      const controller = new AbortController();
      const stop = () => controller.abort();
      turn.controller.signal.addEventListener("abort", stop, { once: true });
      this.armSilence(turn);
      const outcome = await streamCall(this.fetch, {
        provider: turn.provider,
        baseUrl: credential.baseUrl ?? DEFAULT_BASE_URL[turn.provider],
        secret: credential.secret,
        model: turn.model,
        system: turn.run.instructions,
        messages,
        maxOutputTokens: this.opts.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
        ...(turn.tools.length > 0 ? { tools: turn.tools } : {}),
        signal: controller.signal,
        onDelta: (text) => {
          if (!turn.ended) turn.io.delta(text);
        },
        onActivity: () => {
          if (!turn.ended) this.armSilence(turn);
        },
      });
      // Whatever ended the call, nothing of it stays open.
      controller.abort();
      turn.controller.signal.removeEventListener("abort", stop);
      if (outcome.usage && !turn.ended)
        turn.io.usage(outcome.usage.model, outcome.usage.inputTokens, outcome.usage.outputTokens);
      if (turn.ended) return;
      switch (outcome.kind) {
        case "ok":
          try {
            this.opts.store.complete(turn.sessionId, next.messageId, {
              user: next.text,
              assistant: said + outcome.text,
            });
          } catch {
            this.fail(turn, "runner_error");
            return;
          }
          turn.busy = false;
          this.pump(turn);
          return;
        case "tool_calls": {
          if (turn.tools.length === 0) {
            this.fail(turn, "tool_blocked");
            return;
          }
          if (round + 1 >= MAX_TOOL_ROUNDS) {
            this.log("warn", "too many tool rounds; stopping", { runId: turn.run.runId });
            this.fail(turn, "tool_loop");
            return;
          }
          said += outcome.text;
          const results: ToolCallResult[] = [];
          for (const c of outcome.calls) {
            const result = await this.runTool(turn, c.name, c.input);
            if (turn.ended) return;
            results.push({ id: c.id, ...result });
          }
          messages.push({ role: "assistant", content: outcome.text, toolCalls: outcome.calls });
          messages.push({ role: "tool", results });
          continue;
        }
        case "tool":
          this.log("warn", "model asked for a tool it was not given; stopping", { runId: turn.run.runId });
          this.fail(turn, "tool_blocked");
          return;
        case "error":
          this.log("warn", "api call failed", { runId: turn.run.runId, code: outcome.code });
          this.fail(turn, outcome.code);
          return;
        case "aborted":
          return;
      }
    }
  }

  /** One call of the model, to the server by its real name. Never logs the arguments or the result. */
  private async runTool(
    turn: Turn,
    exposed: string,
    input: Record<string, unknown> | undefined,
  ): Promise<{ text: string; isError: boolean }> {
    const real = turn.reverse.get(exposed);
    if (real === undefined) return { text: "Ferramenta não oferecida nesta sessão (unknown_tool).", isError: true };
    if (input === undefined) return { text: "Argumentos inválidos (invalid_args).", isError: true };
    turn.waitingTool = true;
    if (turn.silence !== undefined) this.scheduler.clear(turn.silence);
    turn.silence = undefined;
    try {
      return formatSettlement(await turn.io.requestTool(real, input));
    } catch {
      return formatSettlement({ outcome: "failed" });
    } finally {
      turn.waitingTool = false;
      if (!turn.ended) this.armSilence(turn);
    }
  }

  /** The whole turns of the session, newest kept first when the budget is short. */
  private history(sessionId: string): ChatMessage[] {
    const budget = this.opts.maxHistoryChars ?? DEFAULT_MAX_HISTORY_CHARS;
    const out: ChatMessage[] = [];
    let used = 0;
    const turns = this.opts.store.turns(sessionId);
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i];
      if (!t) continue;
      used += t.user.length + t.assistant.length;
      if (used > budget) break;
      out.unshift({ role: "user", content: t.user }, { role: "assistant", content: t.assistant });
    }
    return out;
  }

  private finish(turn: Turn): void {
    const resumeId = this.opts.store.resumeOf(turn.sessionId);
    this.end(turn);
    turn.io.done(resumeId);
  }

  private fail(turn: Turn, code: string): void {
    this.end(turn);
    turn.io.failed(code);
  }

  /** Forgets the turn and aborts whatever it has in flight. Idempotent. */
  private end(turn: Turn): void {
    if (turn.ended) return;
    turn.ended = true;
    if (turn.silence !== undefined) this.scheduler.clear(turn.silence);
    turn.silence = undefined;
    turn.controller.abort();
    if (this.bySession.get(turn.sessionId) === turn) this.bySession.delete(turn.sessionId);
    if (this.byRun.get(turn.run.runId) === turn) this.byRun.delete(turn.run.runId);
  }

  private armSilence(turn: Turn): void {
    if (turn.silence !== undefined) this.scheduler.clear(turn.silence);
    turn.silence = undefined;
    if (turn.waitingTool) return;
    turn.silence = this.scheduler.set(() => {
      if (turn.ended) return;
      this.log("warn", "api brain silent too long; stopping", { runId: turn.run.runId });
      this.fail(turn, "brain_stalled");
    }, this.opts.silenceMs ?? DEFAULT_API_SILENCE_MS);
  }
}
