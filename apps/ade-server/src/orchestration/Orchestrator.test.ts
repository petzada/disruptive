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

import { layerServices as layerPersistenceServices } from "../persistence/index.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { type LiveEvent, ProjectEvents } from "../project/ProjectEvents.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { AsyncQueue } from "../provider/AsyncQueue.ts";
import * as ClaudeAdapter from "../provider/claude/ClaudeAdapter.ts";
import type { RunCommand } from "../provider/claude/claudeStatus.ts";
import { layerServices } from "../server.ts";
import { TitleGenerator } from "../textGeneration/TitleGenerator.ts";
import { ThreadService, type ThreadServiceShape } from "../thread/ThreadService.ts";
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
    const ctx = (): TurnContext => ({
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
    void (async () => {
      let turn = 0;
      for await (const user of prompt) {
        this.prompts.push(user);
        turnAbort = new AbortController();
        out.push(init(sessionId) as unknown as SDKMessage);
        await this.script(ctx(), user, turn++);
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

type Services = Orchestrator | ThreadService | ProjectService | ProjectEvents;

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
  options: { readonly run?: RunCommand; readonly interruptTimeoutMs?: number } = {},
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
  }).pipe(Layer.provideMerge(layerPersistenceServices), Layer.provideMerge(Sqlite.layerFromDataDir(dataDir)));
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

  test("a message sent during a turn is queued; `now` is Busy until steer exists", async () => {
    const sdk = new FakeSdk(async (ctx) => {
      await ctx.interrupted();
      interruptedResult(ctx);
    });
    const app = await boot(freshDir("data"), sdk);
    const thread = await newThread(app, freshDir("project"));
    await send(app, thread, "primeira");
    const queued = await send(app, thread, "segunda");
    expect(queued.queued).toBe(true);
    const now = await app.exit(withOrch((o) => o.send({ threadId: thread.id, parts: text("x"), delivery: "now" })));
    expect(failureTag(now)).toBe("Busy");
    const { queue, messages } = await detail(app, thread);
    expect(queue).toMatchObject([{ id: queued.messageId, parts: text("segunda") }]);
    expect(messages).toHaveLength(1);
    expect((await waitFor(eventOf(app, "queue.updated"))).payload).toMatchObject({
      threadId: thread.id,
      queue: [{ id: queued.messageId }],
    });
    expect(sdk.prompts).toHaveLength(1);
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
