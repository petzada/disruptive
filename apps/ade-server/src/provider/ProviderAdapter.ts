/**
 * What the orchestrator needs from an agent provider (ADR 0003 §Agentes). M1 has one: Claude Code
 * (`claude/ClaudeAdapter.ts`); Codex and ACP come in M5 behind the same interface.
 *
 * A session is one live conversation with the provider, bound to a thread: the user messages go in
 * (`send`, an input stream, so `steer` can deliver a message into a running turn) and the
 * provider's output comes back as normalized `ProviderEvent`s, which the orchestrator turns into
 * `Message`/`Part`, approvals and events. The adapter keeps no database state: the orchestrator
 * persists the provider session id and passes it back as `resumeSessionId`.
 *
 * Plain promises and async iterables (no Effect): the SDKs are promise-based, and the tests drive
 * an adapter over a fake SDK without a runtime.
 *
 * Shape inspired by T3 Code (v0.1.15, packages/provider-core and
 * apps/server/src/orchestration-v2/Adapters/ProviderAdapterV2), much reduced.
 */
import type { ProvidersStatus, TurnErrorKind } from "@disruptive/contracts";
import * as Context from "effect/Context";

export type ProviderPermissionMode = "auto" | "bypass";

export interface ProviderSessionConfig {
  readonly threadId: string;
  /** Folder of the thread (the worktree, or the project folder). */
  readonly cwd: string;
  /** Model id, or `default` for the provider's own default. */
  readonly model: string;
  readonly effort?: string;
  readonly permissionMode: ProviderPermissionMode;
  /** Provider session to resume (`Thread.providerSessionId`). */
  readonly resumeSessionId?: string;
  /**
   * Added to the provider's system prompt: after a compaction (spec m1/04 §Compactação), the summary
   * the agent goes on from. Given to every session of the thread until the next compaction.
   */
  readonly systemAppend?: string;
}

export interface ProviderImage {
  readonly mime: string;
  readonly dataBase64: string;
}

/** One user message, already resolved to what the provider takes. */
export interface ProviderUserInput {
  readonly text: string;
  readonly images: ReadonlyArray<ProviderImage>;
}

export interface ProviderQuestion {
  readonly question: string;
  readonly header: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>;
  readonly multiSelect: boolean;
}

/** The provider waits for the user: a tool permission, or questions (`question`). */
export interface ProviderRequest {
  readonly requestId: string;
  readonly kind: "permission" | "question";
  readonly toolName: string;
  readonly input: unknown;
  /** Tool call the request is about, when the provider says. */
  readonly callId?: string;
  /** The provider's own one-line prompt ("Claude wants to run npm test"). */
  readonly title?: string;
  /** Why the provider asks. */
  readonly reason?: string;
  readonly questions?: ReadonlyArray<ProviderQuestion>;
  /** False when a persistent "always allow" must not be offered. */
  readonly canRemember: boolean;
}

export interface ProviderRequestResponse {
  readonly decision: "approve" | "deny";
  /** Persist the permission rule for this folder (Claude: `.claude/settings.local.json`). */
  readonly remember?: boolean;
  /** Answers of a `question` request: question text → chosen label(s). */
  readonly answers?: Readonly<Record<string, string>>;
}

export interface ProviderTurnUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly costUsd?: number;
  readonly durationMs: number;
  readonly model?: string;
}

export interface ProviderError {
  readonly kind: TurnErrorKind;
  readonly message: string;
  readonly retryable: boolean;
  /** ISO 8601 UTC, for `rate_limit`. */
  readonly resetsAt?: string;
}

/**
 * Normalized output of a session, in order. `itemId`s are unique in the session; text and thinking
 * stream as `content.started` → `content.delta`* → `content.completed` (with the whole text).
 */
export type ProviderEvent =
  | { readonly type: "session.started"; readonly sessionId: string; readonly model?: string }
  | { readonly type: "content.started"; readonly itemId: string; readonly kind: "text" | "thinking" }
  | { readonly type: "content.delta"; readonly itemId: string; readonly text: string }
  | { readonly type: "content.completed"; readonly itemId: string; readonly text: string }
  | { readonly type: "tool.started"; readonly callId: string; readonly name: string; readonly input: unknown }
  | { readonly type: "tool.input"; readonly callId: string; readonly input: unknown }
  | { readonly type: "tool.completed"; readonly callId: string; readonly output: unknown; readonly isError: boolean }
  | { readonly type: "request.opened"; readonly request: ProviderRequest }
  /** The provider withdrew the request (the turn was interrupted or the call aborted). */
  | { readonly type: "request.closed"; readonly requestId: string }
  /** Tokens in the context window after the last model call, and the window size (either may be missing). */
  | { readonly type: "context.usage"; readonly usedTokens?: number; readonly windowTokens?: number }
  | {
      readonly type: "turn.completed";
      readonly outcome: "success" | "interrupted" | "error";
      readonly usage?: ProviderTurnUsage;
      readonly error?: ProviderError;
    }
  /** The session ended by itself (process exit, crash). A turn in progress is lost. */
  | { readonly type: "session.exited"; readonly error?: ProviderError };

/** A slash command or skill the provider can run (`/name`), as it reports it. */
export interface ProviderCommand {
  readonly name: string;
  readonly description: string;
  readonly argumentHint?: string;
  /** The provider's own command (Claude Code's `/init`), not one of a user, project, plugin or MCP server. */
  readonly builtin: boolean;
}

export interface ProviderSession {
  readonly events: AsyncIterable<ProviderEvent>;
  /** Queues a user message: it starts a turn when the provider is idle. */
  readonly send: (input: ProviderUserInput) => void;
  /**
   * Steer ("Enviar agora", 1.4.4): delivers a user message into the running turn, which goes on to
   * answer it and still ends with a single `turn.completed`. Returns false when it cannot (no turn
   * running, session closed); the message is then not sent. Absent: the provider cannot steer.
   */
  readonly steer?: (input: ProviderUserInput) => boolean;
  /** Stops the running turn; it still ends with `turn.completed` (`interrupted`). */
  readonly interrupt: () => Promise<void>;
  /** Answers an open request. Unknown or already answered ids are ignored (returns false). */
  readonly respond: (requestId: string, response: ProviderRequestResponse) => Promise<boolean>;
  /** Ends the session and its process. `events` ends after it. */
  readonly close: () => void;
  /** Slash commands and skills of this session. Absent: the provider cannot say. */
  readonly commands?: () => Promise<ReadonlyArray<ProviderCommand>>;
}

export interface ProviderAdapterShape {
  readonly provider: "claude";
  /** Installed, version, signed in; and git. Cached for about a minute unless `refresh`. */
  readonly status: (options?: { readonly refresh?: boolean }) => Promise<ProvidersStatus>;
  readonly open: (config: ProviderSessionConfig) => ProviderSession;
  /**
   * Slash commands and skills the provider can run in `cwd` (`commands.list`): the live session's of
   * `threadId` when there is one, else what a short probe in `cwd` reports. Empty when it cannot tell.
   * Absent: the provider has no commands.
   */
  readonly commands?: (input: {
    readonly threadId?: string;
    readonly cwd: string;
  }) => Promise<ReadonlyArray<ProviderCommand>>;
}

export class ProviderAdapter extends Context.Service<ProviderAdapter, ProviderAdapterShape>()(
  "disruptive/ade/ProviderAdapter",
) {}
