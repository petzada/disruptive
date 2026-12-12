/**
 * Orchestrator + ClaudeAdapter over a SIMULATED Agent SDK: a fake `query()` that plays the CLI's side
 * (init, partial stream events, assistant/tool messages, `canUseTool` calls, results, interrupt).
 * No test starts the Claude Code CLI or calls a model.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Options, PermissionResult, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Part, Thread } from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as References from "effect/References";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import { layerServices as layerPersistenceServices } from "../persistence/index.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { type LiveEvent, ProjectEvents } from "../project/ProjectEvents.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { AsyncQueue } from "../provider/AsyncQueue.ts";
import * as ClaudeAdapter from "../provider/claude/ClaudeAdapter.ts";
import type { RunCommand } from "../provider/claude/claudeStatus.ts";
import { layerServices } from "../server.ts";
import * as SettingsService from "../settings/Settings.ts";
import { TitleGenerator } from "../textGeneration/TitleGenerator.ts";
import { ThreadService, type ThreadServiceShape } from "../thread/ThreadService.ts";
import { CompactionSummarizer, type CompactionSummarizerShape, type SummaryRequest } from "./compaction.ts";
import { Orchestrator, type OrchestratorShape, userText } from "./Orchestrator.ts";

// Each test boots the app (SQLite file, migrations) once or twice: slow on a busy Windows machine.
setDefaultTimeout(30_000);

// ---------------------------------------------------------------------------------------------
// The fake SDK
// ---------------------------------------------------------------------------------------------

interface TurnContext {
  readonly options: Options;
  readonly sessionId: string;
  /** Aborted by `interrupt()`. */
  readonly signal: AbortSignal;
  readonly emit: (message: unknown) => void;
  /** What the CLI does before a tool call: under bypass it does not ask (except `AskUserQuestion`). */
  readonly ask: (
    toolName: string,
    input: Record<string, unknown>,
    extra?: { readonly toolUseID?: string; readonly suggestions?: unknown },
  ) => Promise<PermissionResult>;
  readonly interrupted: () => Promise<void>;
  /** The next user message, read in the middle of the turn (a steer the CLI folds into it). */
  readonly next: () => Promise<SDKUserMessage | undefined>;
}

type Script = (ctx: TurnContext, user: SDKUserMessage, turn: number) => Promise<void>;

class FakeSdk {
  readonly calls: Array<Options> = [];
  readonly prompts: Array<SDKUserMessage> = [];
  readonly permissionResults: Array<PermissionResult> = [];
  interrupts = 0;
  closes = 0;
  #sessions = 0;

  constructor(public script: Script) {}

  readonly query: ClaudeAdapter.QueryFunction = ({ prompt, options = {} }) => {
    this.calls.push(options);
    const out = new AsyncQueue<SDKMessage>();
    const sessionId = options.resume ?? `session-${++this.#sessions}`;
    let turnAbort = new AbortController();
    let waiters: Array<() => void> = [];
    const ctx = (): Omit<TurnContext, "next"> => ({
      options,
      sessionId,
      signal: turnAbort.signal,
      emit: (message) => out.push(message as SDKMessage),
      ask: async (toolName, input, extra) => {
        if (options.permissionMode === "bypassPermissions" && toolName !== "AskUserQuestion") {
          return { behavior: "allow" };
        }
        const canUseTool = options.canUseTool;
        if (canUseTool === undefined) throw new Error("no canUseTool");
        const result = await canUseTool(toolName, input, {
          signal: turnAbort.signal,
          toolUseID: extra?.toolUseID ?? "tool-1",
          requestId: "req",
          ...(extra?.suggestions === undefined ? {} : { suggestions: extra.suggestions as never }),
        });
        if (result === null) throw new Error("canUseTool answered null");
        this.permissionResults.push(result);
        return result;
      },
      interrupted: () =>
        turnAbort.signal.aborted ? Promise.resolve() : new Promise<void>((resolve) => waiters.push(resolve)),
    });
    const input = prompt[Symbol.asyncIterator]();
    const next = async () => {
      const read = await input.next();
      if (read.done === true) return undefined;
      this.prompts.push(read.value);
      return read.value;
    };
    void (async () => {
      let turn = 0;
      for (;;) {
        const user = await next();
        if (user === undefined) break;
        turnAbort = new AbortController();
        out.push(init(sessionId) as unknown as SDKMessage);
        await this.script({ ...ctx(), next }, user, turn++);
      }
      out.close();
    })().catch((error) => out.fail(error));
    const iterator = out[Symbol.asyncIterator]();
    const query = {
      next: () => iterator.next(),
      return: async () => {
        out.close();
        return { done: true, value: undefined };
      },
      throw: async (error: unknown) => {
        throw error;
      },
      [Symbol.asyncIterator]() {
        return query;
      },
      interrupt: async () => {
        this.interrupts += 1;
        turnAbort.abort();
        for (const waiter of waiters) waiter();
        waiters = [];
        return undefined;
      },
      close: () => {
        this.closes += 1;
        turnAbort.abort();
        out.close();
      },
    };
    return query as unknown as Query;
  };
}

const init = (sessionId: string) => ({
  type: "system",
  subtype: "init",
  session_id: sessionId,
  model: "claude-test-5",
  cwd: "",
  tools: [],
  mcp_servers: [],
  permissionMode: "auto",
  apiKeySource: "none",
});

const stream = (event: unknown) => ({ type: "stream_event", event, parent_tool_use_id: null, session_id: "s" });

/** A text block streamed in `chunks`, then the complete assistant message. */
const streamText = (ctx: TurnContext, id: string, chunks: ReadonlyArray<string>, usage = { input_tokens: 100 }) => {
  ctx.emit(stream({ type: "message_start", message: { id } }));
  ctx.emit(stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
  for (const text of chunks) {
    ctx.emit(stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }));
  }
  ctx.emit(stream({ type: "content_block_stop", index: 0 }));
  ctx.emit({
    type: "assistant",
    parent_tool_use_id: null,
    message: { id, content: [{ type: "text", text: chunks.join("") }], usage: { ...usage, output_tokens: 10 } },
  });
};

const toolUse = (ctx: TurnContext, id: string, callId: string, name: string, input: unknown) => {
  ctx.emit(stream({ type: "message_start", message: { id } }));
  ctx.emit(stream({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: callId, name } }));
  ctx.emit(stream({ type: "content_block_stop", index: 0 }));
  ctx.emit({
    type: "assistant",
    parent_tool_use_id: null,
    message: { id, content: [{ type: "tool_use", id: callId, name, input }] },
  });
};

const toolResult = (ctx: TurnContext, callId: string, content: string, isError = false) =>
  ctx.emit({
    type: "user",
    parent_tool_use_id: null,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content, is_error: isError }] },
  });

const result = (ctx: TurnContext, overrides: Record<string, unknown> = {}) =>
  ctx.emit({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "",
    duration_ms: 1200,
    total_cost_usd: 0.01,
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 },
    modelUsage: { "claude-test-5": { contextWindow: 200_000 } },
    errors: [],
    ...overrides,
  });

const interruptedResult = (ctx: TurnContext) =>
  result(ctx, { subtype: "error_during_execution", is_error: true, errors: ["[Request interrupted by user]"] });

// ---------------------------------------------------------------------------------------------
// The app around it
// ---------------------------------------------------------------------------------------------

let base: string;
beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "disruptive-orchestrator-test-")));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

let counter = 0;
const freshDir = (name: string) => {
  const dir = join(base, `${++counter}`, name);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const fakeTitles = Layer.succeed(TitleGenerator, TitleGenerator.of({ generate: () => Effect.succeed("Título") }));

const fakeRun =
  (claude: { readonly version?: string; readonly loggedIn?: boolean } = {}): RunCommand =>
  async (command, args) => {
    if (command === "git") return { code: 0, stdout: "git version 2.52.0.windows.1\n" };
    if (args[0] === "--version") {
      return claude.version === undefined
        ? { code: 0, stdout: "2.1.345 (Claude Code)\n" }
        : { code: 0, stdout: `${claude.version} (Claude Code)\n` };
    }
    return { code: 0, stdout: JSON.stringify({ loggedIn: claude.loggedIn ?? true }) };
  };

type Services = Orchestrator | ThreadService | ProjectService | ProjectEvents | SqlClient.SqlClient;

interface App {
  readonly run: <A, E>(effect: Effect.Effect<A, E, Services>) => Promise<A>;
  readonly exit: <A, E>(effect: Effect.Effect<A, E, Services>) => Promise<Exit.Exit<A, E>>;
  readonly events: Array<LiveEvent>;
  readonly close: () => Promise<void>;
}

const apps: Array<App> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const quiet = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(References.MinimumLogLevel, "Error"));

async function boot(
  dataDir: string,
  sdk: FakeSdk,
  options: {
    readonly run?: RunCommand;
    readonly interruptTimeoutMs?: number;
    readonly summarizer?: CompactionSummarizerShape;
    /** Provide the Ajustes service (the automatic compaction reads it). */
    readonly settings?: boolean;
  } = {},
): Promise<App> {
  const scope = Effect.runSync(Scope.make());
  const layer = layerServices({
    titleGenerator: fakeTitles,
    provider: ClaudeAdapter.layer({
      query: sdk.query,
      runCommand: options.run ?? fakeRun(),
      resolveExecutable: () => "C:\\fake\\claude.exe",
      env: { PATH: "/bin", ANTHROPIC_API_KEY: "secret", CLAUDECODE: "1" },
    }),
    orchestrator: {
      attachmentsDir: join(dataDir, "attachments"),
      ...(options.interruptTimeoutMs === undefined ? {} : { interruptTimeoutMs: options.interruptTimeoutMs }),
    },
    // No test reaches a model: by default the summary fails.
    summarizer: Layer.succeed(
      CompactionSummarizer,
      CompactionSummarizer.of(
        options.summarizer ?? { summarize: () => Promise.reject(new Error("no summarizer in this test")) },
      ),
    ),
  }).pipe(
    Layer.provideMerge(
      options.settings === true
        ? SettingsService.layer({
            defaults: { worktreesDir: dataDir, cloneDir: dataDir, detectRoots: [], terminalShell: "pwsh.exe" },
          })
        : Layer.empty,
    ),
    Layer.provideMerge(layerPersistenceServices),
    Layer.provideMerge(Sqlite.layerFromDataDir(dataDir)),
  );
  const context = await Effect.runPromise(quiet(Layer.buildWithScope(layer, scope)));
  const events: Array<LiveEvent> = [];
  const bus = Context.get(context, ProjectEvents);
  const subscription = await Effect.runPromise(bus.subscribe.pipe(Effect.provideService(Scope.Scope, scope)));
  Effect.runFork(
    Effect.forever(Effect.map(PubSub.take(subscription), (event) => events.push(event))).pipe(Effect.forkIn(scope)),
  );
  const app: App = {
    run: (effect) => Effect.runPromiseWith(context)(quiet(effect)),
    exit: (effect) => Effect.runPromiseExitWith(context)(quiet(effect)),
    events,
    close: async () => {
      apps.splice(apps.indexOf(app), 1);
      await Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
  apps.push(app);
  return app;
}

/** Polls `check` until it returns a value (not `undefined`/`false`). */
async function waitFor<A>(check: () => A | undefined | false, timeoutMs = 15_000): Promise<A> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const eventOf =
  (app: App, type: string, nth = 0) =>
  () =>
    app.events.filter((event) => event.type === type)[nth];

const newThread = (app: App, dir: string, mode: "auto" | "bypass" = "auto") =>
  app.run(
    Effect.gen(function* () {
      const project = yield* (yield* ProjectService).addFolder(dir);
      const threads = yield* ThreadService;
      const thread = yield* threads.create({ projectId: project.id, mode: "folder" });
      return mode === "auto" ? thread : yield* threads.setPermissionMode({ id: thread.id, mode });
    }),
  );

const withOrch = <A, E>(f: (o: OrchestratorShape) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* f(yield* Orchestrator);
  });
const withThreads = <A, E>(f: (t: ThreadServiceShape) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* f(yield* ThreadService);
  });

const text = (value: string): Array<Part> => [{ type: "text", text: value }];

const send = (app: App, thread: Thread, value: string, delivery: "auto" | "now" = "auto") =>
  app.run(withOrch((o) => o.send({ threadId: thread.id, parts: text(value), delivery })));

const detail = (app: App, thread: Thread) => app.run(withThreads((t) => t.get(thread.id)));

const deferred = () => {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

/** Texts of the user messages the fake CLI read, in order. */
const promptTexts = (sdk: FakeSdk) =>
  sdk.prompts.map((prompt) => {
    const content = prompt.message.content;
    if (typeof content === "string") return content;
    return content.map((block) => (block.type === "text" ? block.text : "")).join("");
  });

const queueOf = (app: App, thread: Thread) => app.run(withOrch((o) => o.queueList(thread.id)));

/** `turn.started` and `turn.finished` strictly alternate: never two turns of the thread at once. */
const expectOneTurnAtATime = (app: App) => {
  const turns = app.events.filter((event) => event.type === "turn.started" || event.type === "turn.finished");
  turns.forEach((event, index) => {
    expect(event.type).toBe(index % 2 === 0 ? "turn.started" : "turn.finished");
    if (index % 2 === 1) {
      const started = (turns[index - 1]?.payload as { turnId?: string } | undefined)?.turnId;
      expect((event.payload as { turnId?: string }).turnId).toBe(started as string);
    }
  });
};

const failureTag = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return "success";
  const reason = exit.cause.reasons.find((r) => r._tag === "Fail");
  return reason?._tag === "Fail" ? (reason.error as { _tag: string })._tag : "defect";
};

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

describe("a turn", () => {
  test("streams text and tool calls into messages and events, in order, in the thread folder", async () => {
    const sdk = new FakeSdk(async (ctx) => {
      streamText(ctx, "msg-1", ["Ol", "á! "]);
      toolUse(ctx, "msg-2", "call-1", "Bash", { command: "ls" });
      toolResult(ctx, "call-1", "a.txt");
      streamText(ctx, "msg-3", ["Pronto."], { input_tokens: 1500 });
      result(ctx);
    });
    const dir = freshDir("project");
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, dir);

    const sent = await send(app, thread, "liste os arquivos");
    expect(sent.queued).toBe(false);
    await waitFor(eventOf(app, "turn.finished"));

    // SDK options: the thread folder, auto mode, cleaned env, settings, streaming, no model, no resume.
    expect(sdk.calls).toHaveLength(1);
    const options = sdk.calls[0] as Options;
    expect(options.cwd).toBe(dir);
    expect(options.permissionMode).toBe("auto");
    expect(options.allowDangerouslySkipPermissions).toBeUndefined();
    expect(options.pathToClaudeCodeExecutable).toBe("C:\\fake\\claude.exe");
    expect(options.settingSources).toEqual(["user", "project", "local"]);
    expect(options.includePartialMessages).toBe(true);
    expect(options.model).toBeUndefined();
    expect(options.resume).toBeUndefined();
    expect(options.env).toEqual({ PATH: "/bin", ENABLE_CLAUDEAI_MCP_SERVERS: "false" });
    expect(sdk.prompts[0]?.message.content).toEqual([{ type: "text", text: "liste os arquivos" }]);

    const { thread: saved, messages } = await detail(app, thread);
    expect(saved).toMatchObject({
      status: "idle",
      providerSessionId: "session-1",
      contextUsage: { usedTokens: 1510, windowTokens: 200_000 },
    });
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(messages[0]).toMatchObject({ id: sent.messageId, parts: text("liste os arquivos") });
    const assistant = messages[1];
    expect(assistant?.turnId).toBe(messages[0]?.turnId as string);
    expect(assistant?.parts).toMatchObject([
      { type: "text", text: "Olá! " },
      { type: "toolCall", callId: "call-1", name: "Bash", input: { command: "ls" }, status: "done", output: "a.txt" },
      { type: "text", text: "Pronto." },
    ]);
    expect(assistant?.usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 5,
      cacheWriteTokens: 7,
      costUsd: 0.01,
      durationMs: 1200,
      model: "claude-test-5",
    });

    // Event order: user message, turn start, the assistant message and its parts, deltas before the
    // complete part, then the end of the turn.
    const types = app.events.map((event) => event.type);
    const at = (type: string, nth = 0) => types.flatMap((t, i) => (t === type ? [i] : []))[nth] ?? -1;
    expect(at("message.added", 0)).toBeLessThan(at("turn.started"));
    expect(at("turn.started")).toBeLessThan(at("message.added", 1));
    expect(at("message.added", 1)).toBeLessThan(at("message.delta", 0));
    expect(at("message.delta", 1)).toBeLessThan(at("message.partUpdated", 0));
    expect(at("message.partUpdated", 0)).toBeLessThan(at("turn.finished"));
    const deltas = app.events.filter((event) => event.type === "message.delta");
    expect(deltas.map((event) => (event.payload as { textDelta: string }).textDelta)).toEqual(["Ol", "á! ", "Pronto."]);
    expect(deltas.every((event) => event.seq === null)).toBe(true);
    expect(app.events.find((event) => event.type === "turn.finished")?.payload).toMatchObject({
      threadId: thread.id,
      outcome: "success",
      usage: { outputTokens: 20 },
    });
    // Thread states: running, then idle.
    const statuses = app.events
      .filter((event) => event.type === "thread.updated")
      .map((event) => (event.payload as { thread: Thread }).thread.status);
    expect(statuses[0]).toBe("running");
    expect(statuses.at(-1)).toBe("idle");

    // A second message reuses the same session (same query, streaming input).
    sdk.script = async (ctx) => {
      streamText(ctx, "msg-4", ["De novo."]);
      result(ctx, { total_cost_usd: 0.015 });
    };
    await send(app, thread, "de novo");
    await waitFor(eventOf(app, "turn.finished", 1));
    expect(sdk.calls).toHaveLength(1);
    const second = (await detail(app, thread)).messages.at(-1);
    expect(second?.usage?.costUsd).toBeCloseTo(0.005);
  });

  test("an image of the message goes to Claude as an image block, read from the thread's attachments", async () => {
    const sdk = new FakeSdk(async (ctx) => {
      streamText(ctx, "msg-1", ["Um quadrado."]);
      result(ctx);
    });
    const data = freshDir("data");
    const app = await boot(data, sdk);
    const thread = await newThread(app, freshDir("project"));
    const id = `${"ab".repeat(32)}.png`;
    mkdirSync(join(data, "attachments", thread.id), { recursive: true });
    writeFileSync(join(data, "attachments", thread.id, id), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    await app.run(
      withOrch((o) =>
        o.send({
          threadId: thread.id,
          parts: [
            { type: "text", text: "o que tem aqui?" },
            { type: "image", attachmentId: id, mime: "image/png" },
            // Another thread's id (or a missing one) is skipped, never read.
            { type: "image", attachmentId: `${"cd".repeat(32)}.png`, mime: "image/png" },
            { type: "image", attachmentId: `../${thread.id}/${id}`, mime: "image/png" },
          ],
          delivery: "auto",
        }),
      ),
    );
    await waitFor(eventOf(app, "turn.finished"));
    expect(sdk.prompts[0]?.message.content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw==" } },
      { type: "text", text: "o que tem aqui?" },
    ]);
    // The message keeps only the id.
    const user = (await detail(app, thread)).messages[0];
    expect(user?.parts).toContainEqual({ type: "image", attachmentId: id, mime: "image/png" });
  });

  test("a message sent during a turn goes to the queue, with queue.updated", async () => {
    const gate = deferred();
    const sdk = new FakeSdk(async (ctx, _user, turn) => {
      if (turn === 0) await gate.promise;
      result(ctx);
    });
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "primeira");
    const queued = await send(app, thread, "segunda");
    expect(queued.queued).toBe(true);
    const { queue, messages } = await detail(app, thread);
    expect(queue).toMatchObject([{ id: queued.messageId, parts: text("segunda") }]);
    expect(messages).toHaveLength(1);
    expect((await waitFor(eventOf(app, "queue.updated"))).payload).toEqual({
      threadId: thread.id,
      queue: [expect.objectContaining({ id: queued.messageId })],
      paused: false,
    });
    expect(sdk.prompts).toHaveLength(1);
    gate.resolve();
    await waitFor(eventOf(app, "turn.finished", 1));
  });

  test("a provider error ends the turn with turn.error, an error part and the thread in error", async () => {
    const resetsAt = Math.floor(Date.UTC(2026, 11, 13, 3, 0, 0) / 1000);
    const sdk = new FakeSdk(async (ctx) => {
      ctx.emit({
        type: "rate_limit_event",
        rate_limit_info: { status: "rejected", resetsAt, rateLimitType: "five_hour" },
      });
      ctx.emit({
        type: "assistant",
        parent_tool_use_id: null,
        error: "rate_limit",
        message: { id: "err-1", content: [{ type: "text", text: "You've hit your limit" }] },
      });
      result(ctx, { is_error: true, result: "You've hit your limit" });
    });
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "oi");
    const error = await waitFor(eventOf(app, "turn.error"));
    expect(error.payload).toMatchObject({
      threadId: thread.id,
      kind: "rate_limit",
      message: "You've hit your limit",
      retryable: true,
      resetsAt: "2026-12-13T03:00:00.000Z",
    });
    await waitFor(eventOf(app, "turn.finished"));
    const { thread: saved, messages } = await detail(app, thread);
    expect(saved.status).toBe("error");
    expect(messages.at(-1)).toMatchObject({
      role: "system",
      parts: [{ type: "error", kind: "rate_limit", resetsAt: "2026-12-13T03:00:00.000Z" }],
    });
  });
});

describe("permissions", () => {
  test("auto: a permission request becomes an approval, the thread waits, approve unlocks the turn", async () => {
    const sdk = new FakeSdk(async (ctx) => {
      toolUse(ctx, "msg-1", "call-1", "Bash", { command: "npm test" });
      const decision = await ctx.ask(
        "Bash",
        { command: "npm test" },
        {
          toolUseID: "call-1",
          suggestions: [
            {
              type: "addRules",
              behavior: "allow",
              destination: "localSettings",
              rules: [{ toolName: "Bash", ruleContent: "npm test:*" }],
            },
          ],
        },
      );
      toolResult(ctx, "call-1", decision.behavior === "allow" ? "ok" : "denied", decision.behavior !== "allow");
      result(ctx);
    });
    const dir = freshDir("project");
    writeFileSync(join(dir, "keep.txt"), "");
    mkdirSync(join(dir, ".claude"));
    writeFileSync(join(dir, ".claude", "settings.local.json"), JSON.stringify({ env: { A: "1" } }));
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, dir);
    await send(app, thread, "rode os testes");

    const requested = await waitFor(eventOf(app, "approval.requested"));
    const approval = (requested.payload as { approval: { id: string } }).approval;
    expect(approval).toMatchObject({
      threadId: thread.id,
      kind: "command",
      summary: "Bash: npm test",
      status: "pending",
      toolName: "Bash",
      input: { command: "npm test" },
      canRemember: true,
    });
    let current = await detail(app, thread);
    expect(current.thread.status).toBe("waiting");
    expect(current.approvals).toMatchObject([{ id: approval.id, status: "pending" }]);
    expect(current.messages[1]?.parts).toContainEqual({ type: "approval", approvalId: approval.id });

    await app.run(withOrch((o) => o.decide({ approvalId: approval.id, decision: "approve", remember: true })));
    await waitFor(eventOf(app, "turn.finished"));
    expect(sdk.permissionResults[0]).toMatchObject({
      behavior: "allow",
      toolUseID: "call-1",
      updatedPermissions: [
        {
          type: "addRules",
          behavior: "allow",
          destination: "session",
          rules: [{ toolName: "Bash", ruleContent: "npm test:*" }],
        },
      ],
    });
    // "Sempre neste projeto": the rule is in the folder's settings.local.json, the rest of the file kept.
    expect(JSON.parse(readFileSync(join(dir, ".claude", "settings.local.json"), "utf8"))).toEqual({
      env: { A: "1" },
      permissions: { allow: ["Bash(npm test:*)"] },
    });
    current = await detail(app, thread);
    expect(current.thread.status).toBe("idle");
    expect(current.approvals[0]).toMatchObject({ status: "approved" });
    expect(current.messages[1]?.parts).toContainEqual(expect.objectContaining({ callId: "call-1", status: "done" }));
    expect(app.events.find((event) => event.type === "approval.resolved")?.payload).toEqual({
      threadId: thread.id,
      approvalId: approval.id,
      status: "approved",
    });
    // A decided approval cannot be decided again.
    const again = await app.exit(withOrch((o) => o.decide({ approvalId: approval.id, decision: "deny" })));
    expect(failureTag(again)).toBe("NotFound");
  });

  test("deny unlocks the turn with a denial", async () => {
    const sdk = new FakeSdk(async (ctx) => {
      toolUse(ctx, "msg-1", "call-1", "Edit", { file_path: "src/x.ts" });
      const decision = await ctx.ask("Edit", { file_path: "src/x.ts" }, { toolUseID: "call-1" });
      toolResult(ctx, "call-1", decision.behavior === "deny" ? decision.message : "ok", decision.behavior === "deny");
      result(ctx);
    });
    const dir = freshDir("project");
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, dir);
    await send(app, thread, "edite");
    const requested = await waitFor(eventOf(app, "approval.requested"));
    const approval = (requested.payload as { approval: { id: string; kind: string } }).approval;
    expect(approval.kind).toBe("file-write");
    await app.run(withOrch((o) => o.decide({ approvalId: approval.id, decision: "deny" })));
    await waitFor(eventOf(app, "turn.finished"));
    expect(sdk.permissionResults[0]).toMatchObject({ behavior: "deny", toolUseID: "call-1" });
    const current = await detail(app, thread);
    expect(current.approvals[0]).toMatchObject({ status: "denied" });
    expect(current.messages[1]?.parts).toContainEqual(expect.objectContaining({ callId: "call-1", status: "error" }));
    expect(current.thread.status).toBe("idle");
  });

  test("bypass: bypassPermissions, and no approval is asked", async () => {
    const sdk = new FakeSdk(async (ctx) => {
      toolUse(ctx, "msg-1", "call-1", "Bash", { command: "rm -rf build" });
      const decision = await ctx.ask("Bash", { command: "rm -rf build" }, { toolUseID: "call-1" });
      toolResult(ctx, "call-1", decision.behavior);
      result(ctx);
    });
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"), "bypass");
    await send(app, thread, "limpe");
    await waitFor(eventOf(app, "turn.finished"));
    expect(sdk.calls[0]).toMatchObject({ permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true });
    expect(app.events.some((event) => event.type.startsWith("approval."))).toBe(false);
    expect((await detail(app, thread)).approvals).toEqual([]);
  });

  test("AskUserQuestion becomes a question approval; the answers go back to the SDK", async () => {
    const questions = [
      {
        question: "Qual banco?",
        header: "Banco",
        options: [
          { label: "Postgres", description: "relacional" },
          { label: "SQLite", description: "arquivo" },
        ],
        multiSelect: false,
      },
    ];
    const sdk = new FakeSdk(async (ctx) => {
      toolUse(ctx, "msg-1", "call-q", "AskUserQuestion", { questions });
      const decision = await ctx.ask("AskUserQuestion", { questions }, { toolUseID: "call-q" });
      toolResult(ctx, "call-q", JSON.stringify(decision.behavior === "allow" ? decision.updatedInput : {}));
      result(ctx);
    });
    // Even under bypass, questions reach the user.
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"), "bypass");
    await send(app, thread, "escolha");
    const requested = await waitFor(eventOf(app, "approval.requested"));
    const approval = (requested.payload as { approval: { id: string } }).approval;
    expect(approval).toMatchObject({ kind: "question", summary: "Qual banco?", questions, canRemember: false });
    expect((await detail(app, thread)).thread.status).toBe("waiting");
    await app.run(
      withOrch((o) => o.decide({ approvalId: approval.id, decision: "approve", answers: { "Qual banco?": "SQLite" } })),
    );
    await waitFor(eventOf(app, "turn.finished"));
    expect(sdk.permissionResults[0]).toMatchObject({
      behavior: "allow",
      updatedInput: { questions, answers: { "Qual banco?": "SQLite" } },
    });
    expect((await detail(app, thread)).approvals[0]).toMatchObject({
      status: "approved",
      answers: { "Qual banco?": "SQLite" },
    });
  });
});

describe("interrupt", () => {
  test("stops the turn: interrupted marker, idle, pending approval denied, and the session takes the next message", async () => {
    const sdk = new FakeSdk(async (ctx, _user, turn) => {
      if (turn === 0) {
        streamText(ctx, "msg-1", ["Começando"]);
        toolUse(ctx, "msg-2", "call-1", "Bash", { command: "sleep 100" });
        const decision = await ctx.ask("Bash", { command: "sleep 100" }, { toolUseID: "call-1" });
        expect(decision.behavior).toBe("deny");
        interruptedResult(ctx);
        return;
      }
      streamText(ctx, "msg-3", ["Tchau"]);
      result(ctx);
    });
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "rode");
    await waitFor(eventOf(app, "approval.requested"));
    await app.run(withOrch((o) => o.interrupt(thread.id)));
    const finished = await waitFor(eventOf(app, "turn.finished"));
    expect(finished.payload).toMatchObject({ outcome: "interrupted" });
    expect(sdk.interrupts).toBe(1);

    let current = await detail(app, thread);
    expect(current.thread.status).toBe("idle");
    expect(current.approvals[0]).toMatchObject({ status: "denied" });
    expect(current.messages.at(-1)).toMatchObject({ role: "system", parts: [{ type: "marker", kind: "interrupted" }] });
    const assistant = current.messages.find((m) => m.role === "assistant");
    expect(assistant?.parts).toContainEqual(expect.objectContaining({ callId: "call-1", status: "error" }));
    expect(app.events.some((event) => event.type === "turn.error")).toBe(false);

    // Interrupting an idle thread does nothing.
    await app.run(withOrch((o) => o.interrupt(thread.id)));
    expect(sdk.interrupts).toBe(1);

    await send(app, thread, "tchau");
    await waitFor(eventOf(app, "turn.finished", 1));
    current = await detail(app, thread);
    expect(current.messages.at(-1)?.parts).toMatchObject([{ type: "text", text: "Tchau" }]);
    expect(sdk.calls).toHaveLength(1);
  });

  test("a provider that does not stop in time is closed, and the turn ends interrupted", async () => {
    const sdk = new FakeSdk(async (ctx) => {
      await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve()));
      // Ignores the interrupt: no result.
      await new Promise(() => {});
    });
    const app = await boot(freshDir("data"), sdk, { interruptTimeoutMs: 50 });
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "trave");
    await app.run(withOrch((o) => o.interrupt(thread.id)));
    const finished = await waitFor(eventOf(app, "turn.finished"));
    expect(finished.payload).toMatchObject({ outcome: "interrupted" });
    expect(sdk.closes).toBe(1);
    expect((await detail(app, thread)).thread.status).toBe("idle");
  });
});

describe("restart", () => {
  test("a reopened app resumes the saved session id", async () => {
    const dataDir = freshDir("data");
    const sdk = new FakeSdk(async (ctx) => {
      streamText(ctx, "msg-1", ["Oi"]);
      result(ctx);
    });
    let app = await boot(dataDir, sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "diga oi");
    await waitFor(eventOf(app, "turn.finished"));
    await app.close();

    app = await boot(dataDir, sdk);
    await send(app, thread, "qual foi minha primeira mensagem?");
    await waitFor(eventOf(app, "turn.finished"));
    expect(sdk.calls).toHaveLength(2);
    expect(sdk.calls[1]?.resume).toBe("session-1");
    expect((await detail(app, thread)).thread.providerSessionId).toBe("session-1");
  });

  test("a change of model reopens the session with resume and the new model", async () => {
    const sdk = new FakeSdk(async (ctx) => result(ctx));
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "um");
    await waitFor(eventOf(app, "turn.finished"));
    await app.run(withThreads((t) => t.setModel({ id: thread.id, model: "claude-opus-5-5", effort: "high" })));
    await send(app, thread, "dois");
    await waitFor(eventOf(app, "turn.finished", 1));
    expect(sdk.calls).toHaveLength(2);
    expect(sdk.calls[1]).toMatchObject({ resume: "session-1", model: "claude-opus-5-5", effort: "high" });
    expect(sdk.closes).toBe(1);
  });

  test("a thread left running by a server that went down comes back idle, interrupted, approvals denied", async () => {
    const dataDir = freshDir("data");
    const sdk = new FakeSdk(async (ctx) => {
      toolUse(ctx, "msg-1", "call-1", "Bash", { command: "npm i" });
      await ctx.ask("Bash", { command: "npm i" }, { toolUseID: "call-1" });
      await new Promise(() => {});
    });
    let app = await boot(dataDir, sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "instale");
    await waitFor(eventOf(app, "approval.requested"));
    expect((await detail(app, thread)).thread.status).toBe("waiting");
    await app.close();

    app = await boot(dataDir, sdk);
    const current = await detail(app, thread);
    expect(current.thread.status).toBe("idle");
    expect(current.thread.providerSessionId).toBe("session-1");
    expect(current.approvals[0]).toMatchObject({ status: "denied" });
    expect(current.messages.at(-1)).toMatchObject({ role: "system", parts: [{ type: "marker", kind: "interrupted" }] });
  });
});

describe("provider checks", () => {
  test("not installed, too old, or not signed in: message.send fails and nothing is saved", async () => {
    const cases = [
      { run: fakeRun({ version: "2.1.300" }), tag: "ProviderNotInstalled" },
      { run: fakeRun({ loggedIn: false }), tag: "ProviderNotLoggedIn" },
    ];
    for (const { run, tag } of cases) {
      const sdk = new FakeSdk(async (ctx) => result(ctx));
      const app = await boot(freshDir("data"), sdk, { run });
      const thread = await newThread(app, freshDir("project"));
      const exit = await app.exit(
        withOrch((o) => o.send({ threadId: thread.id, parts: text("oi"), delivery: "auto" })),
      );
      expect(failureTag(exit)).toBe(tag);
      expect((await detail(app, thread)).messages).toEqual([]);
      expect(sdk.calls).toHaveLength(0);
    }
  });

  test("the first message of thread.create is saved and sent; a provider problem becomes turn.error", async () => {
    const sdk = new FakeSdk(async (ctx) => {
      streamText(ctx, "msg-1", ["Feito"]);
      result(ctx);
    });
    let app = await boot(freshDir("data"), sdk);
    let thread = await newThread(app, freshDir("project"));
    await app.run(withOrch((o) => o.sendInitial(thread.id, text("primeira"))));
    expect((await detail(app, thread)).messages).toMatchObject([{ role: "user", parts: text("primeira") }]);
    await waitFor(eventOf(app, "turn.finished"));
    expect((await detail(app, thread)).messages.map((m) => m.role)).toEqual(["user", "assistant"]);

    app = await boot(freshDir("data"), sdk, { run: fakeRun({ loggedIn: false }) });
    thread = await newThread(app, freshDir("project"));
    await app.run(withOrch((o) => o.sendInitial(thread.id, text("primeira"))));
    const error = await waitFor(eventOf(app, "turn.error"));
    expect(error.payload).toMatchObject({ kind: "auth", retryable: true });
    const current = await detail(app, thread);
    expect(current.thread.status).toBe("error");
    expect(current.messages.map((m) => m.role)).toEqual(["user", "system"]);
  });

  test("providers.status reports Claude and git", async () => {
    const app = await boot(freshDir("data"), new FakeSdk(async () => {}));
    const status = await app.run(withOrch((o) => o.status(true)));
    expect(status).toEqual({
      claude: {
        installed: true,
        loggedIn: true,
        version: "2.1.345",
        path: "C:\\fake\\claude.exe",
        minVersion: "2.1.326",
        outdated: false,
      },
      git: { installed: true, version: "2.52.0" },
    });
  });
});

describe("queue", () => {
  test("FIFO: three messages sent during a turn go one per turn, in order", async () => {
    const gate = deferred();
    const sdk = new FakeSdk(async (ctx, user, turn) => {
      if (turn === 0) await gate.promise;
      const said = (user.message.content as Array<{ text: string }>)[0]?.text ?? "";
      streamText(ctx, `msg-${turn}`, [`ok ${said}`]);
      result(ctx);
    });
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "primeira");
    for (const value of ["a", "b", "c"]) expect((await send(app, thread, value)).queued).toBe(true);
    expect((await queueOf(app, thread)).queue.map((item) => item.parts)).toEqual([text("a"), text("b"), text("c")]);
    gate.resolve();
    await waitFor(eventOf(app, "turn.finished", 3));
    expect(promptTexts(sdk)).toEqual(["primeira", "a", "b", "c"]);
    const { messages, queue, thread: saved } = await detail(app, thread);
    expect(queue).toEqual([]);
    expect(saved.status).toBe("idle");
    expect(messages.filter((m) => m.role === "user").map((m) => m.parts)).toEqual([
      text("primeira"),
      text("a"),
      text("b"),
      text("c"),
    ]);
    // Each queued message is the user message of its own turn, answered in that turn.
    const turnIds = messages.filter((m) => m.role === "user").map((m) => m.turnId);
    expect(new Set(turnIds).size).toBe(4);
    for (const [index, value] of ["a", "b", "c"].entries()) {
      const assistant = messages.find((m) => m.role === "assistant" && m.turnId === turnIds[index + 1]);
      expect(assistant?.parts).toMatchObject([{ type: "text", text: `ok ${value}` }]);
    }
    expectOneTurnAtATime(app);
    expect(sdk.calls).toHaveLength(1);
    expect(app.events.filter((event) => event.type === "queue.updated").at(-1)?.payload).toEqual({
      threadId: thread.id,
      queue: [],
      paused: false,
    });
  });

  test("reorder, edit and remove change what goes next; unknown items are NotFound", async () => {
    const gate = deferred();
    const sdk = new FakeSdk(async (ctx, _user, turn) => {
      if (turn === 0) await gate.promise;
      result(ctx);
    });
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "primeira");
    const a = await send(app, thread, "a");
    const b = await send(app, thread, "b");
    const c = await send(app, thread, "c");
    const item = (queued: { messageId: string }) => ({ threadId: thread.id, queuedId: queued.messageId });

    await app.run(withOrch((o) => o.queueReorder({ ...item(c), toIndex: 0 })));
    expect((await queueOf(app, thread)).queue.map((q) => q.id)).toEqual([c.messageId, a.messageId, b.messageId]);
    await app.run(withOrch((o) => o.queueReorder({ ...item(a), toIndex: 99 })));
    expect((await queueOf(app, thread)).queue.map((q) => q.id)).toEqual([c.messageId, b.messageId, a.messageId]);
    // thread.get shows the same order.
    expect((await detail(app, thread)).queue.map((q) => q.id)).toEqual([c.messageId, b.messageId, a.messageId]);

    await app.run(withOrch((o) => o.queueEdit({ ...item(b), parts: text("b editada") })));
    await app.run(withOrch((o) => o.queueRemove(item(a))));
    expect((await queueOf(app, thread)).queue).toMatchObject([
      { id: c.messageId, parts: text("c") },
      { id: b.messageId, parts: text("b editada") },
    ]);
    // The last queue.updated has the state after the removal.
    const removed = await waitFor(
      () => app.events.filter((event) => event.type === "queue.updated").length === 7 && app.events,
    );
    expect(removed.filter((event) => event.type === "queue.updated").at(-1)?.payload).toMatchObject({
      queue: [{ id: c.messageId }, { id: b.messageId, parts: text("b editada") }],
    });

    for (const effect of [
      withOrch((o) => o.queueRemove(item(a))),
      withOrch((o) => o.queueEdit({ ...item(a), parts: text("x") })),
      withOrch((o) => o.queueReorder({ ...item(a), toIndex: 0 })),
      withOrch((o) => o.queueSendNow(item(a))),
      withOrch((o) => o.queueList("nope")),
      withOrch((o) => o.queuePause("nope")),
    ]) {
      expect(failureTag(await app.exit(effect))).toBe("NotFound");
    }

    gate.resolve();
    await waitFor(eventOf(app, "turn.finished", 2));
    expect(promptTexts(sdk)).toEqual(["primeira", "c", "b editada"]);
    expectOneTurnAtATime(app);
  });

  test("a paused queue sends nothing; resume sends the next item", async () => {
    const gate = deferred();
    const sdk = new FakeSdk(async (ctx, _user, turn) => {
      if (turn === 0) await gate.promise;
      result(ctx);
    });
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "primeira");
    await send(app, thread, "a");
    await send(app, thread, "b");
    await app.run(withOrch((o) => o.queuePause(thread.id)));
    expect(await queueOf(app, thread)).toMatchObject({ paused: true, pausedReason: "user" });
    gate.resolve();
    await waitFor(eventOf(app, "turn.finished"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sdk.prompts).toHaveLength(1);
    expect(app.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
    expect((await detail(app, thread)).thread.status).toBe("idle");

    await app.run(withOrch((o) => o.queueResume(thread.id)));
    await waitFor(eventOf(app, "turn.finished", 2));
    expect(promptTexts(sdk)).toEqual(["primeira", "a", "b"]);
    // Resuming a queue that is not paused, or empty, does nothing.
    await app.run(withOrch((o) => o.queueResume(thread.id)));
    expect(await queueOf(app, thread)).toEqual({ threadId: thread.id, queue: [], paused: false });
    expectOneTurnAtATime(app);
  });

  test("a turn that ends with an error pauses the queue; resume sends the next item", async () => {
    const gate = deferred();
    const sdk = new FakeSdk(async (ctx, _user, turn) => {
      if (turn === 0) {
        await gate.promise;
        result(ctx, { subtype: "error_during_execution", is_error: true, errors: ["boom"] });
        return;
      }
      result(ctx);
    });
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "primeira");
    const a = await send(app, thread, "a");
    gate.resolve();
    await waitFor(eventOf(app, "turn.finished"));
    expect(await queueOf(app, thread)).toMatchObject({
      paused: true,
      pausedReason: "error",
      queue: [{ id: a.messageId }],
    });
    await waitFor(() =>
      app.events.some(
        (event) =>
          event.type === "queue.updated" && (event.payload as { pausedReason?: string }).pausedReason === "error",
      ),
    );
    const current = await detail(app, thread);
    expect(current.thread.status).toBe("error");
    expect(current.messages.at(-1)).toMatchObject({ role: "system", parts: [{ type: "error", message: "boom" }] });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sdk.prompts).toHaveLength(1);

    await app.run(withOrch((o) => o.queueResume(thread.id)));
    await waitFor(eventOf(app, "turn.finished", 1));
    expect(promptTexts(sdk)).toEqual(["primeira", "a"]);
    expect((await detail(app, thread)).thread.status).toBe("idle");
  });

  test("an interrupted turn, or one that ends with an approval pending, pauses the queue", async () => {
    const sdk = new FakeSdk(async (ctx, _user, turn) => {
      if (turn === 0) {
        await ctx.interrupted();
        interruptedResult(ctx);
        return;
      }
      if (turn === 1) {
        // The CLI ends the turn while its request is still open.
        void ctx.ask("Bash", { command: "ls" }, { toolUseID: "call-1" });
        await new Promise((resolve) => setTimeout(resolve, 20));
        result(ctx);
        return;
      }
      result(ctx);
    });
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "primeira");
    await send(app, thread, "a");
    await send(app, thread, "b");
    await app.run(withOrch((o) => o.interrupt(thread.id)));
    await waitFor(eventOf(app, "turn.finished"));
    expect(await queueOf(app, thread)).toMatchObject({ paused: true, pausedReason: "interrupted" });

    await app.run(withOrch((o) => o.queueResume(thread.id)));
    await waitFor(eventOf(app, "approval.requested"));
    await waitFor(eventOf(app, "turn.finished", 1));
    expect(await queueOf(app, thread)).toMatchObject({ paused: true, pausedReason: "approval", queue: [{}] });
    expect(promptTexts(sdk)).toEqual(["primeira", "a"]);
    expect((await detail(app, thread)).approvals[0]).toMatchObject({ status: "denied" });
  });

  test("sendNow of an item with the thread idle starts a turn at once, even with the queue paused", async () => {
    const gate = deferred();
    const sdk = new FakeSdk(async (ctx, _user, turn) => {
      if (turn === 0) await gate.promise;
      result(ctx);
    });
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "primeira");
    await send(app, thread, "a");
    const b = await send(app, thread, "b");
    await app.run(withOrch((o) => o.queuePause(thread.id)));
    gate.resolve();
    await waitFor(eventOf(app, "turn.finished"));
    const sent = await app.run(withOrch((o) => o.queueSendNow({ threadId: thread.id, queuedId: b.messageId })));
    expect(sent.steered).toBe(false);
    await waitFor(eventOf(app, "turn.finished", 1));
    expect(promptTexts(sdk)).toEqual(["primeira", "b"]);
    expect((await detail(app, thread)).messages.find((m) => m.id === sent.messageId)?.parts).toEqual(text("b"));
    // The rest of the queue stays paused.
    expect(await queueOf(app, thread)).toMatchObject({ paused: true, queue: [{ parts: text("a") }] });
  });

  test("no double turn under a race: concurrent sends, resumes and a repeated result", async () => {
    const sdk = new FakeSdk(async (ctx, user, turn) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      result(ctx);
      // The first turn's result comes twice: the repeat must not end the next turn.
      if (turn === 0) result(ctx, { user_message_uuid: user.uuid });
    });
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"));
    const values = ["m0", "m1", "m2", "m3", "m4", "m5"];
    const sends = values.map((value) => send(app, thread, value));
    const resumes = [0, 1, 2].map(() => app.run(withOrch((o) => o.queueResume(thread.id))));
    const sent = await Promise.all(sends);
    await Promise.all(resumes);
    expect(sent.filter((s) => !s.queued)).toHaveLength(1);
    await waitFor(eventOf(app, "turn.finished", values.length - 1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(app.events.filter((event) => event.type === "turn.started")).toHaveLength(values.length);
    expect(app.events.filter((event) => event.type === "turn.finished")).toHaveLength(values.length);
    expectOneTurnAtATime(app);
    expect([...promptTexts(sdk)].sort()).toEqual(values);
    // The queued ones went in the order they were queued.
    const queuedOrder = sent.flatMap((s, index) => (s.queued ? [values[index]] : []));
    expect(promptTexts(sdk).slice(1)).toEqual(queuedOrder as Array<string>);
    expect((await queueOf(app, thread)).queue).toEqual([]);
  });
});

describe("steer", () => {
  test("now: the message goes into the running turn (folded), saved in the turn, one turn.finished", async () => {
    const steered = deferred();
    const sdk = new FakeSdk(async (ctx, user) => {
      streamText(ctx, "msg-1", ["Lendo"]);
      await steered.promise;
      const steer = await ctx.next();
      streamText(ctx, "msg-2", ["Entendi, mudando"]);
      result(ctx, { user_message_uuids: [user.uuid, steer?.uuid] });
    });
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "leia tudo");
    await waitFor(eventOf(app, "message.added", 1));
    const now = await send(app, thread, "só o README", "now");
    expect(now.queued).toBe(false);
    steered.resolve();
    await waitFor(eventOf(app, "turn.finished"));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(app.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
    expect(app.events.filter((event) => event.type === "turn.finished")).toHaveLength(1);
    expect(sdk.prompts[1]).toMatchObject({ priority: "next", message: { content: text("só o README") } });
    expect(typeof sdk.prompts[1]?.uuid).toBe("string");
    const { messages, queue, thread: saved } = await detail(app, thread);
    expect(queue).toEqual([]);
    expect(saved.status).toBe("idle");
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    const turnId = messages[0]?.turnId;
    expect(messages.every((m) => m.turnId === turnId)).toBe(true);
    expect(messages[2]).toMatchObject({ id: now.messageId, parts: text("só o README") });
    expect(messages[1]?.parts).toMatchObject([{ type: "text", text: "Lendo" }]);
    expect(messages[3]?.parts).toMatchObject([{ type: "text", text: "Entendi, mudando" }]);
    expect(messages[3]?.usage).toBeDefined();
    expect(messages[1]?.usage).toBeUndefined();
  });

  test("a steer answered as its own segment: the turn holds until it is answered, usage added up", async () => {
    const steered = deferred();
    const sdk = new FakeSdk(async (ctx, user, turn) => {
      if (turn === 0) {
        streamText(ctx, "msg-1", ["Parte 1"]);
        await steered.promise;
        // The steer cut this segment short; Claude Code answers it next, as another result.
        result(ctx, { user_message_uuids: [user.uuid], terminal_reason: "aborted_streaming", duration_ms: 100 });
        return;
      }
      streamText(ctx, "msg-2", ["Parte 2"]);
      result(ctx, { user_message_uuids: [user.uuid], duration_ms: 50 });
    });
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "comece");
    await waitFor(eventOf(app, "message.added", 1));
    await send(app, thread, "mude de rumo", "now");
    steered.resolve();
    const finished = await waitFor(eventOf(app, "turn.finished"));
    expect(finished.payload).toMatchObject({ outcome: "success", usage: { outputTokens: 40, durationMs: 150 } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.events.filter((event) => event.type === "turn.finished")).toHaveLength(1);
    const { messages } = await detail(app, thread);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(messages[3]?.parts).toMatchObject([{ type: "text", text: "Parte 2" }]);
    expect(messages[3]?.usage).toMatchObject({ outputTokens: 40 });
  });

  test("sendNow of a queue item during a turn steers it and takes it out of the queue", async () => {
    const steered = deferred();
    const sdk = new FakeSdk(async (ctx, user, turn) => {
      if (turn === 0) {
        await steered.promise;
        const steer = await ctx.next();
        result(ctx, { user_message_uuids: [user.uuid, steer?.uuid] });
        return;
      }
      result(ctx);
    });
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "primeira");
    const a = await send(app, thread, "a");
    const b = await send(app, thread, "b");
    const sent = await app.run(withOrch((o) => o.queueSendNow({ threadId: thread.id, queuedId: b.messageId })));
    expect(sent.steered).toBe(true);
    expect((await queueOf(app, thread)).queue.map((q) => q.id)).toEqual([a.messageId]);
    steered.resolve();
    await waitFor(eventOf(app, "turn.finished", 1));
    expect(promptTexts(sdk)).toEqual(["primeira", "b", "a"]);
    expectOneTurnAtATime(app);
  });

  test("Busy when the turn is being interrupted; the item stays in the queue", async () => {
    const release = deferred();
    const sdk = new FakeSdk(async (ctx) => {
      await ctx.interrupted();
      await release.promise;
      interruptedResult(ctx);
    });
    const app = await boot(freshDir("data"), sdk, { interruptTimeoutMs: 60_000 });
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "primeira");
    const a = await send(app, thread, "a");
    await app.run(withOrch((o) => o.interrupt(thread.id)));
    const now = await app.exit(withOrch((o) => o.send({ threadId: thread.id, parts: text("x"), delivery: "now" })));
    expect(failureTag(now)).toBe("Busy");
    const item = await app.exit(withOrch((o) => o.queueSendNow({ threadId: thread.id, queuedId: a.messageId })));
    expect(failureTag(item)).toBe("Busy");
    expect((await queueOf(app, thread)).queue.map((q) => q.id)).toEqual([a.messageId]);
    expect(sdk.prompts).toHaveLength(1);
    release.resolve();
    await waitFor(eventOf(app, "turn.finished"));
  });

  test("interrupting a turn with a steer not yet answered closes the session; the next message resumes it", async () => {
    // Turns count per session (query); the second session is told apart by its prompt.
    const sdk = new FakeSdk(async (ctx, user) => {
      if (promptTexts(sdk).at(-1) === "primeira" || user.priority === "next") {
        await ctx.interrupted();
        interruptedResult(ctx);
        return;
      }
      result(ctx);
    });
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "primeira");
    await send(app, thread, "mude", "now");
    await app.run(withOrch((o) => o.interrupt(thread.id)));
    await waitFor(eventOf(app, "turn.finished"));
    await waitFor(() => sdk.closes === 1);
    await send(app, thread, "de novo");
    await waitFor(eventOf(app, "turn.finished", 1));
    expect(sdk.calls).toHaveLength(2);
    expect(sdk.calls[1]?.resume).toBe("session-1");
    expect(app.events.filter((event) => event.type === "turn.finished")).toHaveLength(2);
  });
});

describe("queue after a restart", () => {
  test("an idle thread with a queue that is not paused sends its next item", async () => {
    const dataDir = freshDir("data");
    const sdk = new FakeSdk(async (ctx) => result(ctx));
    let app = await boot(dataDir, sdk);
    const thread = await newThread(app, freshDir("project"));
    // A server that went down between two turns: the thread idle, an item still queued.
    await app.run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO queued_messages (id, thread_id, parts, created_at, position)
          VALUES ('q1', ${thread.id}, ${JSON.stringify(text("pendente"))}, '2026-12-12T00:00:00.000Z', 1)
        `;
      }),
    );
    await app.close();

    app = await boot(dataDir, sdk);
    await waitFor(eventOf(app, "turn.finished"));
    expect(promptTexts(sdk)).toEqual(["pendente"]);
    const { messages, queue } = await detail(app, thread);
    expect(queue).toEqual([]);
    expect(messages).toMatchObject([{ role: "user", parts: text("pendente") }]);
  });

  test("a thread cut mid-turn comes back with its queue paused (interrupted); resume sends it", async () => {
    const dataDir = freshDir("data");
    const sdk = new FakeSdk(async (ctx) => {
      if (promptTexts(sdk).at(-1) === "primeira") await new Promise(() => {});
      result(ctx);
    });
    let app = await boot(dataDir, sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "primeira");
    await send(app, thread, "a");
    await app.close();

    app = await boot(dataDir, sdk);
    expect(await queueOf(app, thread)).toMatchObject({ paused: true, pausedReason: "interrupted" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sdk.prompts).toHaveLength(1);
    await app.run(withOrch((o) => o.queueResume(thread.id)));
    await waitFor(eventOf(app, "turn.finished"));
    expect(promptTexts(sdk)).toEqual(["primeira", "a"]);
  });
});

describe("userText", () => {
  test("text parts, then file references as @mentions", () => {
    expect(
      userText([
        { type: "text", text: "veja" },
        { type: "fileRef", path: "src/a.ts" },
        { type: "fileRef", path: "src/b.ts", range: { start: 3, end: 9 } },
      ]),
    ).toBe("veja\n\n@src/a.ts @src/b.ts#L3-9");
  });
});

describe("compaction", () => {
  /** A summarizer that records its requests and answers when `gate` opens (or at once). */
  const fakeSummarizer = (gate?: Promise<void>) => {
    const requests: Array<SummaryRequest> = [];
    const summarizer: CompactionSummarizerShape = {
      summarize: async (request) => {
        requests.push(request);
        if (gate !== undefined) await gate;
        return { summary: "## Objective\nTerminar a tarefa", tokens: 1200, via: "api" };
      },
    };
    return { requests, summarizer };
  };

  /** Each turn answers with `inputTokens` of context in a 200k window. */
  const sdkWithContext = (inputTokens: (turn: number) => number, gate?: Promise<void>) =>
    new FakeSdk(async (ctx, _user, turn) => {
      if (turn === 0 && gate !== undefined) await gate;
      streamText(ctx, `msg-${turn}`, [`resposta ${turn}`], { input_tokens: inputTokens(turn) });
      result(ctx);
    });

  const marker = (messages: ReadonlyArray<{ readonly parts: ReadonlyArray<Part> }>) =>
    messages.flatMap((message) => message.parts).find((part) => part.type === "marker" && part.kind === "compacted");

  test("automatic at 85% when a turn ends: summary, marker, context usage, and a new session from the summary", async () => {
    const sdk = sdkWithContext(() => 180_000);
    const { requests, summarizer } = fakeSummarizer();
    const app = await boot(freshDir("data"), sdk, { summarizer });
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "faça a tarefa");
    const compacted = await waitFor(eventOf(app, "thread.compacted"));
    expect(app.events.find((event) => event.type === "thread.compacting")?.payload).toEqual({
      threadId: thread.id,
      trigger: "auto",
      tokensBefore: 180_010,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ threadId: thread.id, sessionId: "session-1", model: thread.model });
    expect(requests[0]?.transcript).toContain("User:\nfaça a tarefa");
    expect(requests[0]?.transcript).toContain("Assistant:\nresposta 0");
    const { messages, thread: saved } = await detail(app, thread);
    expect(marker(messages)).toEqual({
      type: "marker",
      kind: "compacted",
      summary: "## Objective\nTerminar a tarefa",
      tokensBefore: 180_010,
      tokensAfter: 1200,
    });
    expect(compacted.payload).toMatchObject({ threadId: thread.id, tokensBefore: 180_010, tokensAfter: 1200 });
    // The visible history stays; only what the agent remembers changes.
    expect(messages.filter((m) => m.role !== "system")).toHaveLength(2);
    expect(saved.providerSessionId).toBeUndefined();
    expect(saved.contextUsage).toEqual({ usedTokens: 1200, windowTokens: 200_000 });
    expect(sdk.closes).toBe(1);
    // The next message opens a new session (no resume) with the summary in the system prompt.
    await send(app, thread, "continue");
    await waitFor(eventOf(app, "turn.finished", 1));
    expect(sdk.calls).toHaveLength(2);
    expect(sdk.calls[1]?.resume).toBeUndefined();
    const systemPrompt = sdk.calls[1]?.systemPrompt as { readonly append?: string };
    expect(systemPrompt.append).toContain("## Objective\nTerminar a tarefa");
    expect(sdk.calls[0]?.systemPrompt).toEqual({ type: "preset", preset: "claude_code" });
  });

  test("not below the percentage, and not with the switch of Ajustes off", async () => {
    const below = fakeSummarizer();
    const app = await boot(
      freshDir("data"),
      sdkWithContext(() => 150_000),
      { summarizer: below.summarizer },
    );
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "oi");
    await waitFor(eventOf(app, "turn.finished"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.events.some((event) => event.type === "thread.compacting")).toBe(false);
    expect(below.requests).toHaveLength(0);

    const off = fakeSummarizer();
    const second = await boot(
      freshDir("data"),
      sdkWithContext(() => 190_000),
      {
        summarizer: off.summarizer,
        settings: true,
      },
    );
    await second.run(
      Effect.gen(function* () {
        yield* (yield* SettingsService.SettingsService).update({ autoCompact: false });
      }) as Effect.Effect<void>,
    );
    const other = await newThread(second, freshDir("project"));
    await send(second, other, "oi");
    await waitFor(eventOf(second, "turn.finished"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(second.events.some((event) => event.type === "thread.compacting")).toBe(false);
    expect(off.requests).toHaveLength(0);
  });

  test("the percentage of Ajustes counts", async () => {
    const { requests, summarizer } = fakeSummarizer();
    const app = await boot(
      freshDir("data"),
      sdkWithContext(() => 130_000),
      { summarizer, settings: true },
    );
    await app.run(
      Effect.gen(function* () {
        yield* (yield* SettingsService.SettingsService).update({ autoCompactPercent: 60 });
      }) as Effect.Effect<void>,
    );
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "oi");
    await waitFor(eventOf(app, "thread.compacted"));
    expect(requests).toHaveLength(1);
  });

  test("manual between turns; nothing without a session; asked during a turn, it waits for the turn to end", async () => {
    const gate = deferred();
    const sdk = sdkWithContext(() => 1000, gate.promise);
    const { requests, summarizer } = fakeSummarizer();
    const app = await boot(freshDir("data"), sdk, { summarizer });
    const thread = await newThread(app, freshDir("project"));
    // No agent session yet: nothing to compact.
    await app.run(withOrch((o) => o.compact(thread.id)));
    expect(app.events.some((event) => event.type === "thread.compacting")).toBe(false);

    await send(app, thread, "primeira");
    await waitFor(eventOf(app, "turn.started"));
    await app.run(withOrch((o) => o.compact(thread.id)));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests).toHaveLength(0);
    expect(app.events.some((event) => event.type === "thread.compacting")).toBe(false);
    gate.resolve();
    await waitFor(eventOf(app, "thread.compacted"));
    const types = app.events.map((event) => event.type);
    expect(types.indexOf("turn.finished")).toBeLessThan(types.indexOf("thread.compacting"));
    expect(app.events.find((event) => event.type === "thread.compacting")?.payload).toMatchObject({
      trigger: "manual",
    });
    expect(requests).toHaveLength(1);

    // Manual again, between turns (the new session has not started yet: the cleared id is the old one's).
    await send(app, thread, "segunda");
    await waitFor(eventOf(app, "turn.finished", 1));
    await app.run(withOrch((o) => o.compact(thread.id)));
    await waitFor(eventOf(app, "thread.compacted", 1));
    expect(requests).toHaveLength(2);
    // The second summary folds in the first, and its transcript starts after the first marker.
    expect(requests[1]?.previousSummary).toBe("## Objective\nTerminar a tarefa");
    expect(requests[1]?.transcript).not.toContain("primeira");
    expect(requests[1]?.transcript).toContain("segunda");
  });

  test("the queue waits: messages sent while compacting are queued and go after it; Enviar agora is Busy", async () => {
    const gate = deferred();
    const sdk = sdkWithContext(() => 1000);
    const { summarizer } = fakeSummarizer(gate.promise);
    const app = await boot(freshDir("data"), sdk, { summarizer });
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "primeira");
    await waitFor(eventOf(app, "turn.finished"));
    await app.run(withOrch((o) => o.compact(thread.id)));
    await waitFor(eventOf(app, "thread.compacting"));
    expect(await app.run(withOrch((o) => Effect.sync(() => o.isCompacting(thread.id))))).toBe(true);
    expect((await send(app, thread, "na fila")).queued).toBe(true);
    const now = await app.exit(withOrch((o) => o.send({ threadId: thread.id, parts: text("já"), delivery: "now" })));
    expect(failureTag(now)).toBe("Busy");
    const queued = (await queueOf(app, thread)).queue[0];
    const sendNow = await app.exit(
      withOrch((o) => o.queueSendNow({ threadId: thread.id, queuedId: queued?.id ?? "" })),
    );
    expect(failureTag(sendNow)).toBe("Busy");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
    gate.resolve();
    await waitFor(eventOf(app, "turn.finished", 1));
    const types = app.events.map((event) => event.type);
    expect(types.indexOf("thread.compacted")).toBeLessThan(types.lastIndexOf("turn.started"));
    expect(promptTexts(sdk)).toEqual(["primeira", "na fila"]);
    expect((await queueOf(app, thread)).queue).toEqual([]);
    expect(sdk.calls[1]?.resume).toBeUndefined();
    expectOneTurnAtATime(app);
  });

  test("a failed summary loses nothing: thread.compactFailed, same session, and the queue goes on", async () => {
    const gate = deferred();
    const sdk = sdkWithContext(() => 1000);
    let fail = () => {};
    const failing = new Promise<void>((_resolve, reject) => {
      fail = () => reject(new Error("API indisponível"));
    });
    failing.catch(() => {});
    const app = await boot(freshDir("data"), sdk, {
      summarizer: {
        summarize: async () => {
          await gate.promise;
          await failing;
          throw new Error("unreachable");
        },
      },
    });
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "primeira");
    await waitFor(eventOf(app, "turn.finished"));
    await app.run(withOrch((o) => o.compact(thread.id)));
    await send(app, thread, "na fila");
    gate.resolve();
    fail();
    const failed = await waitFor(eventOf(app, "thread.compactFailed"));
    expect(failed.payload).toEqual({ threadId: thread.id, message: "API indisponível" });
    await waitFor(eventOf(app, "turn.finished", 1));
    const { messages, thread: saved } = await detail(app, thread);
    expect(marker(messages)).toBeUndefined();
    expect(saved.providerSessionId).toBe("session-1");
    expect(saved.status).toBe("idle");
    // The live session was kept: the queued message went into it.
    expect(sdk.calls).toHaveLength(1);
    expect(promptTexts(sdk)).toEqual(["primeira", "na fila"]);
    expect(await app.run(withOrch((o) => Effect.sync(() => o.isCompacting(thread.id))))).toBe(false);
  });
});
