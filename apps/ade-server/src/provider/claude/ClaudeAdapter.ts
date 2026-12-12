/**
 * Claude Code over the Claude Agent SDK (ADR 0003 §Agentes, spec m1/03 §Adaptador, spike 0.5.3).
 *
 * One `query()` per session, in streaming input: the user messages are an async iterable that stays
 * open between turns, so the same CLI process serves every turn of the thread and can take a message
 * in the middle of a turn (steer, see `steer` below). Options, as the spike settled:
 * - `pathToClaudeCodeExecutable`: the Claude Code installed on the PC (the compiled sidecar cannot
 *   find one by itself);
 * - `env`: the parent's without the inherited `ANTHROPIC_*`/`CLAUDE*` (except `CLAUDE_CONFIG_DIR`), and
 *   the claude.ai connectors off (`ENABLE_CLAUDEAI_MCP_SERVERS=false`) unless `claudeAiConnectors`, and
 *   the automatic compaction of Ajustes (`DISABLE_AUTO_COMPACT`, `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`);
 * - `settingSources: user, project, local`: the user's and the project's MCP servers, skills and
 *   permission rules keep working;
 * - `cwd` = the thread folder; `resume` = the saved session id; model and effort of the thread
 *   (`default` = Claude Code's default model); permission mode from `permissions.ts`;
 * - Claude Code's system prompt, plus the summary of the last compaction when there is one (`append`);
 * - `includePartialMessages`: text streams as deltas.
 *
 * Steer (1.4.4): the message goes into the same input stream with `priority: "next"`, so Claude Code
 * takes it at the next pause of the running turn (between tool rounds) without cancelling the tools in
 * flight (`"now"` would). Each user message carries a `uuid`, and a `result` names the ones it answered
 * (`user_message_uuids`). Claude Code either folds the steer into the running turn (one `result` names
 * both) or ends the running segment and answers the steer next (one `result` per message, the first
 * sometimes cut short with `terminal_reason: aborted_streaming|aborted_tools`). Either way the session
 * shows one turn: a `result` that leaves a prompt unanswered does not end the turn; its usage is added
 * to the final one. A result without uuids (older CLI) answers the oldest prompt; one that names no
 * prompt of the running turn (a repeat, or with no turn) ends nothing. Interrupting a turn
 * with a steer not yet answered closes the session after the turn ends, so the steer cannot run on its
 * own as a turn nobody asked for (the session id stays; the next message resumes it).
 *
 * Port of T3 Code (v0.1.15, apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts), in slices:
 * query options and permission policy, the `canUseTool` bridge (approvals and `AskUserQuestion`),
 * interrupt, the stream projection (`translate.ts`) and, much reduced, active steering (`priority`,
 * prompt uuids, steered segments). Left out: cloud/relay, telemetry, plan mode, subagent trees, hooks,
 * rewind and the rest of the v2 machinery.
 */
import { randomUUID } from "node:crypto";

import {
  type EffortLevel,
  type Options,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKResultMessage,
  type SDKUserMessage,
  query as sdkQuery,
} from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SettingsService from "../../settings/Settings.ts";
import { claudeChildEnv, resolveClaudeExecutable } from "../../textGeneration/claudeExecutable.ts";
import { AsyncQueue } from "../AsyncQueue.ts";
import {
  ProviderAdapter,
  type ProviderAdapterShape,
  type ProviderEvent,
  type ProviderRequestResponse,
  type ProviderSession,
  type ProviderSessionConfig,
  type ProviderTurnUsage,
  type ProviderUserInput,
} from "../ProviderAdapter.ts";
import { createProbeCache, LIVE_TIMEOUT_MS, probeCommands, toProviderCommand, withTimeout } from "./claudeCommands.ts";
import { cachedStatus, claudeStatus, gitStatus, type RunCommand } from "./claudeStatus.ts";
import {
  addLocalAllowRules,
  askUserQuestions,
  claudePermissionOptions,
  rememberRules,
  sessionRuleUpdate,
} from "./permissions.ts";
import { ClaudeTranslator } from "./translate.ts";

export type QueryFunction = (params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => Query;

export interface ClaudeAdapterOptions {
  /** The SDK's `query`. Tests pass a fake; nothing else should. */
  readonly query?: QueryFunction;
  /** Path of the CLI set in Ajustes. Default: found on the PC. */
  readonly claudePath?: string;
  /** Environment the child's is built from. Default `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Load the claude.ai connectors of the account (default false). They cost hundreds of thousands of
   * tokens per turn (spike 0.5.3, finding 2); a switch in Ajustes (1.8.2) turns them back on.
   */
  readonly claudeAiConnectors?: boolean;
  /**
   * The Ajustes in force, read each time a session opens (so a change counts from the next session).
   * When present, it wins over `claudeAiConnectors`. `layer()` takes it from the settings service.
   */
  readonly runtime?: () => ClaudeRuntimeSettings;
  /** Commands of `providers.status` (`--version`, `auth status`). Tests pass a fake. */
  readonly runCommand?: RunCommand;
  readonly resolveExecutable?: () => string | undefined;
}

/** What the Ajustes change in an agent session (1.8.2). */
export interface ClaudeRuntimeSettings {
  readonly claudeAiConnectors: boolean;
  /** Off: `DISABLE_AUTO_COMPACT=1`. */
  readonly autoCompact: boolean;
  /** Context use (%) that triggers the compaction (`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`). */
  readonly autoCompactPercent?: number;
}

const EFFORT_LEVELS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh", "max"]);
const STDERR_TAIL_LINES = 20;

/**
 * Environment of the CLI child: cleaned, with or without the claude.ai connectors and, when
 * `compaction` is given, with the automatic compaction of Ajustes.
 */
export function sessionEnv(
  base: Readonly<Record<string, string | undefined>>,
  claudeAiConnectors: boolean,
  compaction?: Pick<ClaudeRuntimeSettings, "autoCompact" | "autoCompactPercent">,
): Record<string, string> {
  const env = claudeChildEnv(base);
  if (claudeAiConnectors) delete env.ENABLE_CLAUDEAI_MCP_SERVERS;
  if (compaction !== undefined) {
    delete env.DISABLE_AUTO_COMPACT;
    delete env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
    if (!compaction.autoCompact) env.DISABLE_AUTO_COMPACT = "1";
    else if (compaction.autoCompactPercent !== undefined) {
      env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(compaction.autoCompactPercent);
    }
  }
  return env;
}

/** The SDK message for a user input: the text and the images as content blocks. */
export function sdkUserMessage(input: ProviderUserInput): SDKUserMessage {
  const content: Array<
    | { type: "text"; text: string }
    | {
        type: "image";
        source: { type: "base64"; media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp"; data: string };
      }
  > = [];
  for (const image of input.images) {
    const mime = image.mime === "image/jpg" ? "image/jpeg" : image.mime;
    if (mime !== "image/jpeg" && mime !== "image/png" && mime !== "image/gif" && mime !== "image/webp") continue;
    content.push({ type: "image", source: { type: "base64", media_type: mime, data: image.dataBase64 } });
  }
  if (input.text !== "" || content.length === 0) content.push({ type: "text", text: input.text });
  return { type: "user", message: { role: "user", content }, parent_tool_use_id: null };
}

// query() warns when canUseTool meets bypassPermissions; it is installed in every mode on purpose
// (AskUserQuestion, ask rules), so the warning is noise. Same as T3 Code.
const CAN_USE_TOOL_SHADOWED_WARNING = "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED";
function withoutShadowedWarning<A>(run: () => A): A {
  const emitWarning = process.emitWarning;
  process.emitWarning = function (this: NodeJS.Process, ...args: Parameters<typeof emitWarning>) {
    const [, options] = args;
    if (typeof options === "object" && options !== null && options.code === CAN_USE_TOOL_SHADOWED_WARNING) return;
    return Reflect.apply(emitWarning, this, args);
  } as typeof emitWarning;
  try {
    return run();
  } finally {
    process.emitWarning = emitWarning;
  }
}

/** Uuids of the user messages a `result` answered (`user_message_uuids`, else `user_message_uuid`). */
export function resultPromptUuids(message: SDKResultMessage): ReadonlyArray<string> {
  const many: unknown = Reflect.get(message, "user_message_uuids");
  if (Array.isArray(many)) return many.filter((uuid): uuid is string => typeof uuid === "string");
  const one: unknown = Reflect.get(message, "user_message_uuid");
  return typeof one === "string" ? [one] : [];
}

/** A segment cut short so Claude Code could take a steer: the turn goes on. */
const isSteerAbort = (message: SDKResultMessage): boolean => {
  const reason: unknown = Reflect.get(message, "terminal_reason");
  return reason === "aborted_streaming" || reason === "aborted_tools";
};

/** Usage of two segments of one turn, added up. */
export function addUsage(a: ProviderTurnUsage, b: ProviderTurnUsage): ProviderTurnUsage {
  const costUsd = a.costUsd === undefined || b.costUsd === undefined ? undefined : a.costUsd + b.costUsd;
  const model = b.model ?? a.model;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    ...(costUsd === undefined ? {} : { costUsd }),
    durationMs: a.durationMs + b.durationMs,
    ...(model === undefined ? {} : { model }),
  };
}

interface PendingRequest {
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly suggestions: ReadonlyArray<PermissionUpdate> | undefined;
  readonly toolUseID: string;
  readonly resolve: (result: PermissionResult) => void;
}

/** The child's environment with the Ajustes in force now (or just the static options). */
function runtimeEnv(options: ClaudeAdapterOptions): Record<string, string> {
  const base = options.env ?? process.env;
  const runtime = options.runtime?.();
  if (runtime === undefined) return sessionEnv(base, options.claudeAiConnectors ?? false);
  return sessionEnv(base, runtime.claudeAiConnectors, runtime);
}

export function openClaudeSession(config: ProviderSessionConfig, options: ClaudeAdapterOptions = {}): ProviderSession {
  const query = options.query ?? sdkQuery;
  const input = new AsyncQueue<SDKUserMessage>();
  const events = new AsyncQueue<ProviderEvent>();
  const translator = new ClaudeTranslator({ resumed: config.resumeSessionId !== undefined });
  const pending = new Map<string, PendingRequest>();
  const abortController = new AbortController();
  const stderrTail: Array<string> = [];
  let closed = false;
  // The turn as the session shows it: its prompt and steers not answered yet (by uuid), whether it
  // was steered, the usage of the segments that did not end it, and a close owed after an interrupt.
  const unanswered: Array<string> = [];
  let turnActive = false;
  let steered = false;
  let heldUsage: ProviderTurnUsage | undefined;
  let closeAfterTurn = false;

  /** The events of a `result`: its `turn.completed` ends the turn, or is held while a prompt is unanswered. */
  const settle = (
    message: SDKResultMessage,
    translated: ReadonlyArray<ProviderEvent>,
    interrupting: boolean,
  ): ReadonlyArray<ProviderEvent> => {
    const answered = resultPromptUuids(message);
    // A result for no prompt of this turn (a repeat, or with no turn): it ends nothing.
    const stray = !turnActive || (answered.length > 0 && !answered.some((uuid) => unanswered.includes(uuid)));
    if (answered.length > 0) {
      for (const uuid of answered) {
        const index = unanswered.indexOf(uuid);
        if (index >= 0) unanswered.splice(index, 1);
      }
    } else if (!stray) unanswered.shift();
    const hold = !interrupting && (unanswered.length > 0 || (steered && isSteerAbort(message)));
    const out: Array<ProviderEvent> = [];
    for (const event of translated) {
      if (event.type !== "turn.completed") {
        out.push(event);
        continue;
      }
      if (stray && !interrupting) continue;
      const usage =
        heldUsage === undefined || event.usage === undefined
          ? (event.usage ?? heldUsage)
          : addUsage(heldUsage, event.usage);
      if (hold) {
        heldUsage = usage;
        continue;
      }
      out.push({ ...event, ...(usage === undefined ? {} : { usage }) });
      turnActive = false;
      steered = false;
      heldUsage = undefined;
      unanswered.length = 0;
    }
    return out;
  };

  const denyAll = (message: string) => {
    for (const [requestId, request] of pending) {
      pending.delete(requestId);
      request.resolve({ behavior: "deny", message, toolUseID: request.toolUseID });
      events.push({ type: "request.closed", requestId });
    }
  };

  const canUseTool: NonNullable<Options["canUseTool"]> = (toolName, toolInput, callOptions) =>
    new Promise<PermissionResult>((resolve) => {
      const requestId = randomUUID();
      const question = toolName === "AskUserQuestion";
      pending.set(requestId, {
        toolName,
        input: toolInput,
        suggestions: callOptions.suggestions,
        toolUseID: callOptions.toolUseID,
        resolve,
      });
      const onAbort = () => {
        if (!pending.delete(requestId)) return;
        resolve({ behavior: "deny", message: "The request was cancelled.", toolUseID: callOptions.toolUseID });
        events.push({ type: "request.closed", requestId });
      };
      events.push({
        type: "request.opened",
        request: {
          requestId,
          kind: question ? "question" : "permission",
          toolName,
          input: toolInput,
          callId: callOptions.toolUseID,
          ...(callOptions.title === undefined ? {} : { title: callOptions.title }),
          ...(callOptions.decisionReason === undefined ? {} : { reason: callOptions.decisionReason }),
          ...(question ? { questions: askUserQuestions(toolInput) } : {}),
          canRemember: !question && callOptions.suppressAlwaysAllowRule !== true,
        },
      });
      if (callOptions.signal.aborted) onAbort();
      else callOptions.signal.addEventListener("abort", onAbort, { once: true });
    });

  const executable =
    options.resolveExecutable?.() ??
    resolveClaudeExecutable(options.claudePath === undefined ? {} : { configuredPath: options.claudePath });

  const queryOptions: Options = {
    cwd: config.cwd,
    ...(executable === undefined ? {} : { pathToClaudeCodeExecutable: executable }),
    env: runtimeEnv(options),
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      ...(config.systemAppend === undefined || config.systemAppend === "" ? {} : { append: config.systemAppend }),
    },
    settingSources: ["user", "project", "local"],
    includePartialMessages: true,
    ...(config.model === "default" || config.model === "" ? {} : { model: config.model }),
    ...(config.effort !== undefined && EFFORT_LEVELS.has(config.effort)
      ? { effort: config.effort as EffortLevel }
      : {}),
    ...claudePermissionOptions(config.permissionMode),
    canUseTool,
    ...(config.resumeSessionId === undefined ? {} : { resume: config.resumeSessionId }),
    abortController,
    stderr: (data: string) => {
      for (const line of data.split(/\r?\n/)) {
        if (line.trim() === "") continue;
        stderrTail.push(line);
        if (stderrTail.length > STDERR_TAIL_LINES) stderrTail.shift();
      }
    },
  };

  const run = withoutShadowedWarning(() => query({ prompt: input, options: queryOptions }));

  function close(): void {
    if (closed) return;
    closed = true;
    denyAll("The session was closed.");
    input.close();
    try {
      run.close();
    } catch {
      abortController.abort();
    }
  }

  void (async () => {
    try {
      for await (const message of run) {
        const interrupting = translator.interruptRequested;
        const translated = translator.translate(message);
        for (const event of message.type === "result" ? settle(message, translated, interrupting) : translated) {
          events.push(event);
        }
        if (closeAfterTurn && !turnActive) {
          closeAfterTurn = false;
          close();
        }
      }
      events.push({ type: "session.exited" });
    } catch (error) {
      if (closed) events.push({ type: "session.exited" });
      else {
        const detail = stderrTail.length > 0 ? `\n${stderrTail.join("\n")}` : "";
        events.push({
          type: "session.exited",
          error: {
            kind: "other",
            message: `${error instanceof Error ? error.message : String(error)}${detail}`,
            retryable: true,
          },
        });
      }
    } finally {
      denyAll("The session ended.");
      events.close();
    }
  })();

  const respond = async (requestId: string, response: ProviderRequestResponse): Promise<boolean> => {
    const request = pending.get(requestId);
    if (request === undefined) return false;
    pending.delete(requestId);
    if (response.decision === "deny") {
      request.resolve({ behavior: "deny", message: "The user denied this request.", toolUseID: request.toolUseID });
      return true;
    }
    if (request.toolName === "AskUserQuestion") {
      request.resolve({
        behavior: "allow",
        updatedInput: { ...request.input, answers: { ...(response.answers ?? {}) } },
        toolUseID: request.toolUseID,
      });
      return true;
    }
    let updatedPermissions: Array<PermissionUpdate> | undefined;
    if (response.remember === true) {
      const rules = rememberRules(request.toolName, request.suggestions);
      updatedPermissions = [sessionRuleUpdate(rules)];
      try {
        await addLocalAllowRules(config.cwd, rules);
      } catch {
        // The rule still applies to this session; the file is the user's and stays as it was.
      }
    }
    request.resolve({
      behavior: "allow",
      ...(updatedPermissions === undefined ? {} : { updatedPermissions }),
      toolUseID: request.toolUseID,
    });
    return true;
  };

  return {
    events,
    send: (message) => {
      translator.interruptRequested = false;
      const uuid = randomUUID();
      unanswered.push(uuid);
      turnActive = true;
      input.push({ ...sdkUserMessage(message), uuid });
    },
    steer: (message) => {
      if (closed || !turnActive || translator.interruptRequested) return false;
      const uuid = randomUUID();
      unanswered.push(uuid);
      steered = true;
      input.push({ ...sdkUserMessage(message), uuid, priority: "next" });
      return true;
    },
    interrupt: async () => {
      translator.interruptRequested = true;
      if (steered && unanswered.length > 0) closeAfterTurn = true;
      denyAll("The user interrupted the turn.");
      try {
        await run.interrupt();
      } catch {
        // The process is gone: the session ends by itself (`session.exited`).
      }
    },
    respond,
    close,
    commands: async () => {
      if (closed) throw new Error("The session was closed.");
      const commands = await withTimeout(run.supportedCommands(), LIVE_TIMEOUT_MS);
      return commands.map(toProviderCommand);
    },
  };
}

export const make = (options: ClaudeAdapterOptions = {}): ProviderAdapterShape => {
  const status = cachedStatus(async () => {
    const [claude, git] = await Promise.all([
      claudeStatus({
        ...(options.claudePath === undefined ? {} : { claudePath: options.claudePath }),
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.runCommand === undefined ? {} : { run: options.runCommand }),
        ...(options.resolveExecutable === undefined ? {} : { resolveExecutable: options.resolveExecutable }),
      }),
      gitStatus({
        ...(options.runCommand === undefined ? {} : { run: options.runCommand }),
        ...(options.env === undefined ? {} : { env: options.env }),
      }),
    ]);
    return { claude, git };
  });
  // The live session of each thread, to ask for its commands (the orchestrator owns their life).
  const live = new Map<string, { readonly cwd: string; readonly session: ProviderSession }>();
  const probes = createProbeCache((cwd) => {
    const executable =
      options.resolveExecutable?.() ??
      resolveClaudeExecutable(options.claudePath === undefined ? {} : { configuredPath: options.claudePath });
    if (executable === undefined) return Promise.resolve([]);
    return probeCommands(options.query ?? sdkQuery, {
      cwd,
      pathToClaudeCodeExecutable: executable,
      env: sessionEnv(options.env ?? process.env, options.claudeAiConnectors ?? false),
      settingSources: ["user", "project", "local"],
    });
  });
  return {
    provider: "claude",
    status: (statusOptions) => status(statusOptions?.refresh ?? false),
    open: (config) => {
      const session = openClaudeSession(config, options);
      const entry = { cwd: config.cwd, session };
      live.set(config.threadId, entry);
      return {
        ...session,
        close: () => {
          if (live.get(config.threadId) === entry) live.delete(config.threadId);
          session.close();
        },
      };
    },
    commands: async ({ threadId, cwd }) => {
      const entry = threadId === undefined ? undefined : live.get(threadId);
      if (entry?.session.commands !== undefined) {
        try {
          const commands = await entry.session.commands();
          probes.put(entry.cwd, commands);
          return commands;
        } catch {
          // The session is gone or busy: fall back to a probe.
        }
      }
      return probes.get(cwd);
    },
  };
};

/**
 * The adapter. With the settings service in the app (and no `runtime` given), each session reads the
 * connectors switch and the automatic compaction from Ajustes when it opens.
 */
export const layer = (options: ClaudeAdapterOptions = {}): Layer.Layer<ProviderAdapter> =>
  Layer.effect(
    ProviderAdapter,
    Effect.gen(function* () {
      const settings = yield* SettingsService.optional;
      const runtime =
        options.runtime ??
        (settings === undefined
          ? undefined
          : () => {
              const current = settings.current();
              return {
                claudeAiConnectors: current.claudeAiConnectors,
                autoCompact: current.autoCompact,
                autoCompactPercent: current.autoCompactPercent,
              };
            });
      return ProviderAdapter.of(make(runtime === undefined ? options : { ...options, runtime }));
    }),
  );
