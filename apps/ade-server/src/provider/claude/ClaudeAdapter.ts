/**
 * Claude Code over the Claude Agent SDK (ADR 0003 §Agentes, spec m1/03 §Adaptador, spike 0.5.3).
 *
 * One `query()` per session, in streaming input: the user messages are an async iterable that stays
 * open between turns, so the same CLI process serves every turn of the thread (and can later take a
 * message in the middle of a turn, 1.4.4). Options, as the spike settled:
 * - `pathToClaudeCodeExecutable`: the Claude Code installed on the PC (the compiled sidecar cannot
 *   find one by itself);
 * - `env`: the parent's without the inherited `ANTHROPIC_*`/`CLAUDE*` (except `CLAUDE_CONFIG_DIR`), and
 *   the claude.ai connectors off (`ENABLE_CLAUDEAI_MCP_SERVERS=false`) unless `claudeAiConnectors`;
 * - `settingSources: user, project, local`: the user's and the project's MCP servers, skills and
 *   permission rules keep working;
 * - `cwd` = the thread folder; `resume` = the saved session id; model and effort of the thread
 *   (`default` = Claude Code's default model); permission mode from `permissions.ts`;
 * - `includePartialMessages`: text streams as deltas.
 *
 * Port of T3 Code (v0.1.15, apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts), in slices:
 * query options and permission policy, the `canUseTool` bridge (approvals and `AskUserQuestion`),
 * interrupt, and the stream projection (`translate.ts`). Left out: cloud/relay, telemetry, plan mode,
 * subagent trees, hooks, rewind and the rest of the v2 machinery.
 */
import { randomUUID } from "node:crypto";

import {
  type EffortLevel,
  type Options,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKUserMessage,
  query as sdkQuery,
} from "@anthropic-ai/claude-agent-sdk";
import * as Layer from "effect/Layer";

import { claudeChildEnv, resolveClaudeExecutable } from "../../textGeneration/claudeExecutable.ts";
import { AsyncQueue } from "../AsyncQueue.ts";
import {
  ProviderAdapter,
  type ProviderAdapterShape,
  type ProviderEvent,
  type ProviderRequestResponse,
  type ProviderSession,
  type ProviderSessionConfig,
  type ProviderUserInput,
} from "../ProviderAdapter.ts";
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
  /** Commands of `providers.status` (`--version`, `auth status`). Tests pass a fake. */
  readonly runCommand?: RunCommand;
  readonly resolveExecutable?: () => string | undefined;
}

const EFFORT_LEVELS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh", "max"]);
const STDERR_TAIL_LINES = 20;

/** Environment of the CLI child: cleaned, and with or without the claude.ai connectors. */
export function sessionEnv(
  base: Readonly<Record<string, string | undefined>>,
  claudeAiConnectors: boolean,
): Record<string, string> {
  const env = claudeChildEnv(base);
  if (claudeAiConnectors) delete env.ENABLE_CLAUDEAI_MCP_SERVERS;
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

interface PendingRequest {
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly suggestions: ReadonlyArray<PermissionUpdate> | undefined;
  readonly toolUseID: string;
  readonly resolve: (result: PermissionResult) => void;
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
    env: sessionEnv(options.env ?? process.env, options.claudeAiConnectors ?? false),
    systemPrompt: { type: "preset", preset: "claude_code" },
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

  void (async () => {
    try {
      for await (const message of run) {
        for (const event of translator.translate(message)) events.push(event);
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
      input.push(sdkUserMessage(message));
    },
    interrupt: async () => {
      translator.interruptRequested = true;
      denyAll("The user interrupted the turn.");
      try {
        await run.interrupt();
      } catch {
        // The process is gone: the session ends by itself (`session.exited`).
      }
    },
    respond,
    close: () => {
      if (closed) return;
      closed = true;
      denyAll("The session was closed.");
      input.close();
      try {
        run.close();
      } catch {
        abortController.abort();
      }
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
  return {
    provider: "claude",
    status: (statusOptions) => status(statusOptions?.refresh ?? false),
    open: (config) => openClaudeSession(config, options),
  };
};

export const layer = (options: ClaudeAdapterOptions = {}): Layer.Layer<ProviderAdapter> =>
  Layer.succeed(ProviderAdapter, ProviderAdapter.of(make(options)));
