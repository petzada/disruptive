/**
 * Doubles for the API and ACP brains: synthetic keys, a scripted HTTP provider and a scripted ACP agent. No real key,
 * network, CLI or spending is involved. Every key here is made up for the tests.
 */
import type { Credential, CredentialProvider, CredentialRequest } from "../brains/credentials.ts";
import { Secret } from "../brains/credentials.ts";
import type { CliProcess, CliSpawnOptions, SpawnCli } from "../claude/process.ts";
import type { RunInfo } from "../sessions.ts";

export const SYNTHETIC_KEY = "sk-sintetica-de-teste-0000000000000000";

/** Hands `SYNTHETIC_KEY` (or what `keys` says) to the providers listed; anything else is missing. */
export function syntheticCredentials(
  keys: Readonly<Record<string, { key?: string; baseUrl?: string }>> = { anthropic: {}, openai: {}, gemini: {} },
): CredentialProvider & { readonly requests: CredentialRequest[] } {
  const requests: CredentialRequest[] = [];
  return {
    requests,
    get(request) {
      requests.push(request);
      const entry = keys[request.provider];
      if (!entry) return Promise.resolve({ ok: false, code: "credential_missing" });
      const credential: Credential = {
        secret: new Secret(entry.key ?? SYNTHETIC_KEY),
        ...(entry.baseUrl !== undefined ? { baseUrl: entry.baseUrl } : {}),
      };
      return Promise.resolve({ ok: true, credential });
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// HTTP provider

export interface RecordedRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
  readonly signal: AbortSignal | undefined;
}

/** A streamed response the test feeds chunk by chunk (`push`, `end`), or all at once. */
export class StreamedBody {
  private controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  private readonly encoder = new TextEncoder();
  readonly stream: ReadableStream<Uint8Array>;
  closed = false;

  constructor(signal?: AbortSignal) {
    this.stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
      },
      cancel: () => {
        this.closed = true;
      },
    });
    signal?.addEventListener("abort", () => {
      if (this.closed) return;
      this.closed = true;
      try {
        this.controller?.error(new DOMException("aborted", "AbortError"));
      } catch {
        // already closed
      }
    });
  }

  push(text: string): void {
    if (!this.closed) this.controller?.enqueue(this.encoder.encode(text));
  }

  /** One SSE event. */
  event(data: unknown, event?: string): void {
    this.push(`${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
  }

  end(): void {
    if (this.closed) return;
    this.closed = true;
    this.controller?.close();
  }
}

type Handler = (req: RecordedRequest) => Response | ((body: StreamedBody) => void) | "hold";

/**
 * A `fetch` that answers from a queue of handlers. A handler returns a whole `Response`, a function that writes a
 * streamed SSE body, or `"hold"` (the body stays open: `held` lets the test write to it later).
 */
export class FakeProvider {
  readonly requests: RecordedRequest[] = [];
  readonly held: StreamedBody[] = [];
  private readonly handlers: Handler[] = [];

  reply(handler: Handler): this {
    this.handlers.push(handler);
    return this;
  }

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    const req: RecordedRequest = {
      url,
      headers,
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
      signal: init.signal ?? undefined,
    };
    this.requests.push(req);
    const handler = this.handlers.shift();
    if (!handler) throw new Error("no scripted reply");
    if (init.signal?.aborted) throw new DOMException("aborted", "AbortError");
    const out = handler(req);
    if (out instanceof Response) return out;
    const body = new StreamedBody(init.signal ?? undefined);
    if (out === "hold") this.held.push(body);
    else {
      out(body);
      body.end();
    }
    return new Response(body.stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
}

/** Anthropic's Messages stream for a plain text answer. */
export function anthropicText(parts: readonly string[], usage = { input: 12, output: 7 }, model = "claude-sonnet-5-5") {
  return (body: StreamedBody) => {
    body.event(
      { type: "message_start", message: { model, usage: { input_tokens: usage.input, output_tokens: 1 } } },
      "message_start",
    );
    body.event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    for (const text of parts)
      body.event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
    body.event({ type: "content_block_stop", index: 0 });
    body.event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: usage.output } });
    body.event({ type: "message_stop" });
  };
}

/** An OpenAI-compatible stream for a plain text answer, with `include_usage`. */
export function openaiText(parts: readonly string[], usage = { input: 20, output: 9 }, model = "gpt-test") {
  return (body: StreamedBody) => {
    for (const content of parts) body.event({ model, choices: [{ index: 0, delta: { content } }] });
    body.event({ model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    body.event({ model, choices: [], usage: { prompt_tokens: usage.input, completion_tokens: usage.output } });
    body.event("[DONE]");
  };
}

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// ---------------------------------------------------------------------------------------------------------------
// ACP agent

export interface RpcMessage {
  readonly jsonrpc: "2.0";
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: { code: number; message: string };
}

/**
 * One scripted ACP agent process. By default it answers `initialize` (with `loadSession`), `session/new` and
 * `session/load` by itself; `session/prompt` waits for the test (`promptRequests`, `respond`, `update`).
 */
export class FakeAcpProcess implements CliProcess {
  readonly received: RpcMessage[] = [];
  killed = false;
  exited = false;
  loadSession = true;
  newSessionId = "acp-sessao-1";
  /** An error for the next request of that method instead of the default answer. */
  readonly failNext = new Map<string, { code: number; message: string }>();

  constructor(readonly opts: CliSpawnOptions) {}

  write(data: string): boolean {
    if (this.killed || this.exited) return false;
    for (const line of data.split("\n")) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as RpcMessage;
      this.received.push(msg);
      if (msg.method !== undefined && msg.id !== undefined) queueMicrotask(() => this.auto(msg));
    }
    return true;
  }

  kill(): void {
    if (this.killed) return;
    this.killed = true;
    this.exit(null);
  }

  exit(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    this.opts.onExit(code);
  }

  send(msg: Record<string, unknown>): void {
    if (!this.exited) this.opts.onLine(JSON.stringify({ jsonrpc: "2.0", ...msg }));
  }

  requests(method: string): RpcMessage[] {
    return this.received.filter((m) => m.method === method && m.id !== undefined);
  }

  notifications(method: string): RpcMessage[] {
    return this.received.filter((m) => m.method === method && m.id === undefined);
  }

  /** Answers to the agent's own requests (by id). */
  answers(): RpcMessage[] {
    return this.received.filter((m) => m.method === undefined);
  }

  get lastPrompt(): RpcMessage {
    const p = this.requests("session/prompt").at(-1);
    if (!p) throw new Error("no prompt");
    return p;
  }

  /** The text of a `session/prompt`. */
  promptText(msg: RpcMessage = this.lastPrompt): string {
    const prompt = (msg.params?.prompt ?? []) as { text: string }[];
    return prompt.map((b) => b.text).join("");
  }

  respond(msg: RpcMessage, result: unknown): void {
    this.send({ id: msg.id, result });
  }

  error(msg: RpcMessage, code: number, message: string): void {
    this.send({ id: msg.id, error: { code, message } });
  }

  update(update: Record<string, unknown>, sessionId = this.newSessionId): void {
    this.send({ method: "session/update", params: { sessionId, update } });
  }

  chunk(text: string, sessionId = this.newSessionId): void {
    this.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }, sessionId);
  }

  private auto(msg: RpcMessage): void {
    const method = msg.method ?? "";
    const failure = this.failNext.get(method);
    if (failure) {
      this.failNext.delete(method);
      this.error(msg, failure.code, failure.message);
      return;
    }
    if (method === "initialize")
      this.respond(msg, { protocolVersion: 1, agentCapabilities: { loadSession: this.loadSession }, authMethods: [] });
    else if (method === "session/new") this.respond(msg, { sessionId: this.newSessionId });
    else if (method === "session/load") this.respond(msg, null);
  }
}

export class FakeAcp {
  readonly spawned: FakeAcpProcess[] = [];
  failSpawn = false;
  /** Applied to each new process before it answers anything. */
  configure: (p: FakeAcpProcess) => void = () => {};

  readonly spawn: SpawnCli = (opts) => {
    if (this.failSpawn) throw new Error("ENOENT");
    const p = new FakeAcpProcess(opts);
    this.configure(p);
    this.spawned.push(p);
    return p;
  };

  get last(): FakeAcpProcess {
    const p = this.spawned.at(-1);
    if (!p) throw new Error("nothing spawned");
    return p;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Runs

export const PROJECT_A = "3b1f5e2d-4c6a-4d8e-9f0a-1b2c3d4e5f60";
export const PROJECT_B = "4c2a6f3e-5d7b-4e9f-8a1b-2c3d4e5f6a71";
export const SESSION_A = "0c9e8b7a-1d2e-4f30-8a4b-5c6d7e8f9a0b";
export const SESSION_B = "1d0f9c8b-2e3f-4a41-9b5c-6d7e8f9a0b1c";
export const MSG_1 = "c1000000-0000-4000-8000-000000000001";
export const MSG_2 = "c2000000-0000-4000-8000-000000000002";

let runCounter = 0;
export function brainRun(over: Partial<RunInfo> & Pick<RunInfo, "brain">): RunInfo & { controller: AbortController } {
  runCounter++;
  const controller = new AbortController();
  return {
    runId: `9f000000-0000-4000-8000-${runCounter.toString(16).padStart(12, "0")}`,
    sessionId: SESSION_A,
    projectId: PROJECT_A,
    instructions: "Você é o bot de testes. Seja breve.",
    signal: controller.signal,
    controller,
    ...over,
  };
}

/** Waits (real event loop turns, no clock) until `check` holds; fails the test after a bounded number of turns. */
export async function until(check: () => boolean, turns = 500): Promise<void> {
  for (let i = 0; i < turns; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("condition never held");
}
