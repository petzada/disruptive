/** `thread` group: conversations with an agent, each in its own worktree (ADR 0003 §Thread = worktree, spec m1/02). */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { Busy, GitError, NotFound, WorktreeDirty } from "../errors.ts";
import { PermissionMode } from "./project.ts";

export const ThreadStatus = Schema.Literals(["idle", "running", "waiting", "error", "archived"]);
export type ThreadStatus = typeof ThreadStatus.Type;

/** The thread works in its own worktree, on the branch `dsr/<slug>`. */
export const WorktreeWorkspace = Schema.Struct({
  kind: Schema.Literal("worktree"),
  /** Absolute path of the worktree: `<worktrees>/<repo>/<slug>`. */
  path: Schema.String,
  /** Local branch of the worktree: `dsr/<slug>`. */
  branch: Schema.String,
  /** Where the branch started: `origin/<default>`, or a local branch (or `HEAD`) without a remote. */
  baseRef: Schema.String,
});
export type WorktreeWorkspace = typeof WorktreeWorkspace.Type;

/** The thread works straight in the project folder (no git, or "Trabalhar na pasta atual"). */
export const FolderWorkspace = Schema.Struct({
  kind: Schema.Literal("folder"),
  path: Schema.String,
});
export type FolderWorkspace = typeof FolderWorkspace.Type;

export const ThreadWorkspace = Schema.Union([WorktreeWorkspace, FolderWorkspace]);
export type ThreadWorkspace = typeof ThreadWorkspace.Type;

export const ContextUsage = Schema.Struct({
  usedTokens: Schema.Number,
  windowTokens: Schema.Number,
});
export type ContextUsage = typeof ContextUsage.Type;

export const ThreadPr = Schema.Struct({
  number: Schema.Number,
  url: Schema.String,
  state: Schema.String,
  checks: Schema.Literals(["pending", "passing", "failing", "none"]),
});
export type ThreadPr = typeof ThreadPr.Type;

export const ThreadIssue = Schema.Struct({
  number: Schema.Number,
  url: Schema.String,
  title: Schema.String,
});
export type ThreadIssue = typeof ThreadIssue.Type;

/**
 * Setup of a new worktree (spec m1/02 §Criação items 7–8): `.disruptive/setup.ps1` (or `setup.sh` with
 * Git Bash), else the install of the lockfile (`bun.lock`, `package-lock.json`, `pnpm-lock.yaml`).
 * Absent when there was nothing to run (or the thread works in the project folder).
 * - `running`: the agent waits; `message.send` is `Busy`.
 * - `succeeded`: the first message went to the agent.
 * - `failed`: the thread is `error`; the way out is `thread.rerunSetup` ("Tentar de novo") or
 *   `thread.skipSetup` ("Continuar mesmo assim"). `message.send` is `Busy` meanwhile.
 * - `skipped`: the user went on without a working setup (the fields of the failure stay).
 */
export const ThreadSetupStatus = Schema.Literals(["running", "succeeded", "failed", "skipped"]);
export type ThreadSetupStatus = typeof ThreadSetupStatus.Type;

/** Why a setup failed: exit code not 0, time limit, could not start, cancelled, or the server stopped. */
export const ThreadSetupFailure = Schema.Literals(["exit", "timeout", "spawn", "cancelled", "interrupted"]);
export type ThreadSetupFailure = typeof ThreadSetupFailure.Type;

export const ThreadSetup = Schema.Struct({
  status: ThreadSetupStatus,
  /** `script`: `.disruptive/setup.ps1` or `setup.sh`; `install`: the package manager of the lockfile. */
  kind: Schema.Literals(["script", "install"]),
  /** What runs, for display: `.disruptive/setup.ps1`, `bun install`, `npm ci`... */
  command: Schema.String,
  /** ISO 8601 UTC. */
  startedAt: Schema.String,
  /** ISO 8601 UTC. */
  finishedAt: Schema.optionalKey(Schema.String),
  exitCode: Schema.optionalKey(Schema.Number),
  failure: Schema.optionalKey(ThreadSetupFailure),
});
export type ThreadSetup = typeof ThreadSetup.Type;

export const TextPart = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });
export const ImagePart = Schema.Struct({
  type: Schema.Literal("image"),
  attachmentId: Schema.String,
  mime: Schema.String,
});
export const FileRefPart = Schema.Struct({
  type: Schema.Literal("fileRef"),
  path: Schema.String,
  range: Schema.optionalKey(Schema.Struct({ start: Schema.Number, end: Schema.Number })),
});
export const ToolCallPart = Schema.Struct({
  type: Schema.Literal("toolCall"),
  callId: Schema.String,
  name: Schema.String,
  input: Schema.Unknown,
  status: Schema.Literals(["running", "done", "error"]),
  output: Schema.optionalKey(Schema.Unknown),
  durationMs: Schema.optionalKey(Schema.Number),
});
export const ThinkingPart = Schema.Struct({ type: Schema.Literal("thinking"), text: Schema.String });
export const ApprovalPart = Schema.Struct({ type: Schema.Literal("approval"), approvalId: Schema.String });
/**
 * A line in the timeline. `interrupted`: the turn was stopped (`turn.interrupt`) or the server went
 * down in the middle of it (on the next start, a `running` thread goes back to `idle` with this marker).
 * `worktree-removed`: archiving (or the cleanup after a merge) removed the worktree.
 * `handed-off`: the case was handed off to a bot on the VPS (`handoff.recordSent`).
 */
export const MarkerPart = Schema.Struct({
  type: Schema.Literal("marker"),
  kind: Schema.Literals(["compacted", "agent-switched", "worktree-removed", "interrupted", "handed-off"]),
  /** `compacted`: the summary the agent goes on from (Markdown). */
  summary: Schema.optionalKey(Schema.String),
  /** `compacted`: tokens in the context before the compaction. */
  tokensBefore: Schema.optionalKey(Schema.Number),
  /** `compacted`: size of the summary in tokens (what the new session starts with, besides its system prompt). */
  tokensAfter: Schema.optionalKey(Schema.Number),
  /** `handed-off`: display name of the target bot. */
  botName: Schema.optionalKey(Schema.String),
  /** `handed-off`: display name of the target bot project. */
  projectName: Schema.optionalKey(Schema.String),
  /** `handed-off`: id of the created handoff on the bots-server. */
  handoffId: Schema.optionalKey(Schema.String),
});

/**
 * Why a turn ended with an error. `rate_limit` comes with `resetsAt` when the provider says it.
 * `not_installed` ("Instale o Claude Code") and `auth` ("Entre no Claude Code") get their own cards.
 */
export const TurnErrorKind = Schema.Literals(["rate_limit", "auth", "overloaded", "not_installed", "other"]);
export type TurnErrorKind = typeof TurnErrorKind.Type;

/** The provider error that ended a turn, kept in the timeline (card with "Tentar de novo"). */
export const ErrorPart = Schema.Struct({
  type: Schema.Literal("error"),
  kind: TurnErrorKind,
  message: Schema.String,
  retryable: Schema.Boolean,
  /** ISO 8601 UTC: when a usage limit frees up. */
  resetsAt: Schema.optionalKey(Schema.String),
});

/** A piece of a message. The user sends `text`, `image` and `fileRef`; the rest comes from the agent. */
export const Part = Schema.Union([
  TextPart,
  ImagePart,
  FileRefPart,
  ToolCallPart,
  ThinkingPart,
  ApprovalPart,
  MarkerPart,
  ErrorPart,
]);
export type Part = typeof Part.Type;

export const Thread = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  /** Starts as the first 40 characters of the message; the generated title replaces it. */
  title: Schema.String,
  /** kebab-case, up to 40 characters of `[a-z0-9-]`, unique in the project. Never changes. */
  slug: Schema.String,
  status: ThreadStatus,
  workspace: ThreadWorkspace,
  provider: Schema.Literal("claude"),
  /** Model id, or `default` for the default model of Claude Code. */
  model: Schema.String,
  effort: Schema.optionalKey(Schema.String),
  permissionMode: PermissionMode,
  providerSessionId: Schema.optionalKey(Schema.String),
  contextUsage: Schema.optionalKey(ContextUsage),
  pr: Schema.optionalKey(ThreadPr),
  issue: Schema.optionalKey(ThreadIssue),
  /** Setup of the worktree. Its output is in `ThreadDetail.setupOutput` and the `thread.setupOutput` event. */
  setup: Schema.optionalKey(ThreadSetup),
  /**
   * The first message, held while the setup runs or after it failed (spec m1/02 §Criação item 8). The
   * timeline shows it as "aguardando o setup"; it goes to the agent (and leaves this field) when the
   * setup succeeds, on "Continuar mesmo assim", or when "Tentar de novo" finds nothing to run.
   */
  setupPending: Schema.optionalKey(Schema.Array(Part)),
  /** ISO 8601 UTC. */
  createdAt: Schema.String,
  /** ISO 8601 UTC. */
  updatedAt: Schema.String,
  /** ISO 8601 UTC. */
  archivedAt: Schema.optionalKey(Schema.String),
  /**
   * Automatic cleanup after a merge (1.2.3). `notified`: the PR was merged but there are local changes;
   * the thread shows the card "PR mergeada; há mudanças locais" with "Remover" (`thread.archive` with
   * `removeWorktree` and `force`) and "Manter" (`thread.keepWorktree`). `kept`: the user chose "Manter"
   * (or archived keeping the worktree); the cleanup leaves the worktree alone.
   */
  cleanup: Schema.optionalKey(Schema.Literals(["notified", "kept"])),
});
export type Thread = typeof Thread.Type;

/** Usage of one turn (footer of the turn: duration, tokens, estimated cost, model). */
export const TurnUsage = Schema.Struct({
  inputTokens: Schema.Number,
  outputTokens: Schema.Number,
  cacheReadTokens: Schema.Number,
  cacheWriteTokens: Schema.Number,
  /** Estimate in USD from the provider's list prices. Absent when it is not known for this turn. */
  costUsd: Schema.optionalKey(Schema.Number),
  durationMs: Schema.Number,
  /** Model that answered, as the provider names it. */
  model: Schema.optionalKey(Schema.String),
});
export type TurnUsage = typeof TurnUsage.Type;

export const Message = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  role: Schema.Literals(["user", "assistant", "system"]),
  parts: Schema.Array(Part),
  createdAt: Schema.String,
  turnId: Schema.optionalKey(Schema.String),
  /** On the assistant message of a finished turn. */
  usage: Schema.optionalKey(TurnUsage),
});
export type Message = typeof Message.Type;

export const QueuedMessage = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  parts: Schema.Array(Part),
  createdAt: Schema.String,
});
export type QueuedMessage = typeof QueuedMessage.Type;

/** One question of the agent (Claude's `AskUserQuestion`), with 2 to 4 options. */
export const ApprovalQuestion = Schema.Struct({
  question: Schema.String,
  /** Short label (chip). */
  header: Schema.String,
  options: Schema.Array(Schema.Struct({ label: Schema.String, description: Schema.String })),
  multiSelect: Schema.Boolean,
});
export type ApprovalQuestion = typeof ApprovalQuestion.Type;

/**
 * A request of the agent waiting for the user: a permission to run a tool (`tool`, `command`,
 * `file-write`, `other`) or questions (`question`, answered with `answers` in `approval.decide`).
 * While one is pending, the thread is `waiting`.
 */
export const Approval = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  kind: Schema.Literals(["tool", "command", "file-write", "other", "question"]),
  /** One line: the command, the file, or the tool name. */
  summary: Schema.String,
  /** Longer text: the reason the provider gave, or the tool input as JSON (truncated). */
  detail: Schema.String,
  status: Schema.Literals(["pending", "approved", "denied"]),
  decidedAt: Schema.optionalKey(Schema.String),
  turnId: Schema.optionalKey(Schema.String),
  /** Name of the tool in the provider (`Bash`, `Edit`, `mcp__server__tool`...). */
  toolName: Schema.optionalKey(Schema.String),
  /** The tool input as the provider sent it. */
  input: Schema.optionalKey(Schema.Unknown),
  /** `question` only. */
  questions: Schema.optionalKey(Schema.Array(ApprovalQuestion)),
  /** `question` only, once answered: question text → chosen label(s), comma-separated. */
  answers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** False when the provider forbids a persistent "Sempre neste projeto" for this request. */
  canRemember: Schema.optionalKey(Schema.Boolean),
});
export type Approval = typeof Approval.Type;

export const ThreadDetail = Schema.Struct({
  thread: Thread,
  messages: Schema.Array(Message),
  queue: Schema.Array(QueuedMessage),
  approvals: Schema.Array(Approval),
  /** Output of the worktree setup (stdout and stderr, the last 64 KB), while it runs and after. */
  setupOutput: Schema.optionalKey(Schema.String),
  /** A compaction is running (`thread.compacting` … `thread.compacted`/`thread.compactFailed`). */
  compacting: Schema.optionalKey(Schema.Boolean),
});
export type ThreadDetail = typeof ThreadDetail.Type;

export const ThreadListRpc = Rpc.make("thread.list", {
  payload: Schema.Struct({
    projectId: Schema.String,
    includeArchived: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Array(Thread),
});

export const ThreadCreateRpc = Rpc.make("thread.create", {
  payload: Schema.Struct({
    projectId: Schema.String,
    /** The first message. Its first 40 characters are the provisional title. */
    text: Schema.optionalKey(Schema.String),
    parts: Schema.optionalKey(Schema.Array(Part)),
    /** `folder` = "Trabalhar na pasta atual". Default `worktree` (falls back to `folder` without git). */
    mode: Schema.optionalKey(Schema.Literals(["worktree", "folder"])),
    /** GitHub issue the thread works on: the slug becomes `<number>-<title>`. */
    issueNumber: Schema.optionalKey(Schema.Number),
    /** Title of that issue, when the UI already has it (the lookup on GitHub is 1.7.4). */
    issueTitle: Schema.optionalKey(Schema.String),
  }),
  success: Thread,
  error: Schema.Union([NotFound, GitError]),
});

export const ThreadGetRpc = Rpc.make("thread.get", {
  payload: Schema.Struct({ id: Schema.String }),
  success: ThreadDetail,
  error: NotFound,
});

export const ThreadRenameRpc = Rpc.make("thread.rename", {
  payload: Schema.Struct({ id: Schema.String, title: Schema.String }),
  success: Thread,
  error: NotFound,
});

export const ThreadSetPermissionModeRpc = Rpc.make("thread.setPermissionMode", {
  payload: Schema.Struct({ id: Schema.String, mode: PermissionMode }),
  success: Thread,
  error: NotFound,
});

export const ThreadSetModelRpc = Rpc.make("thread.setModel", {
  payload: Schema.Struct({
    id: Schema.String,
    model: Schema.String,
    effort: Schema.optionalKey(Schema.String),
  }),
  success: Thread,
  error: NotFound,
});

/** "Tentar de novo": runs the setup again (detected anew), then sends the first message. */
export const ThreadRerunSetupRpc = Rpc.make("thread.rerunSetup", {
  payload: Schema.Struct({ id: Schema.String }),
  success: Thread,
  /** `Busy`: the setup is already running. */
  error: Schema.Union([NotFound, Busy]),
});

/** "Continuar mesmo assim": goes on after a failed setup (`skipped`) and sends the first message. */
export const ThreadSkipSetupRpc = Rpc.make("thread.skipSetup", {
  payload: Schema.Struct({ id: Schema.String }),
  success: Thread,
  /** `Busy`: the setup is still running. */
  error: Schema.Union([NotFound, Busy]),
});

/**
 * Archives the thread (menu of the thread): stops its turn, its setup and its terminals, and with
 * `removeWorktree` removes the worktree (the branch stays). The worktree is removed only with
 * `git status` clean; otherwise `WorktreeDirty`, and the UI offers "Remover mesmo assim" (`force`).
 * A thread in the project folder (`folder`) is archived without touching the folder.
 */
export const ThreadArchiveRpc = Rpc.make("thread.archive", {
  payload: Schema.Struct({
    id: Schema.String,
    removeWorktree: Schema.Boolean,
    /** Removes the worktree even with uncommitted changes (destructive; the UI confirms first). */
    force: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({}),
  error: Schema.Union([NotFound, WorktreeDirty, GitError]),
});

/**
 * Reopens an archived thread: recreates the worktree from `dsr/<slug>` (local, else `origin`) and runs
 * its setup; the agent session resumes (`providerSessionId`) on the next message. `GitError` when the
 * branch no longer exists anywhere. An open thread comes back as it is.
 */
export const ThreadUnarchiveRpc = Rpc.make("thread.unarchive", {
  payload: Schema.Struct({ id: Schema.String }),
  success: Thread,
  error: Schema.Union([NotFound, GitError]),
});

/** "Manter" on the card (`cleanup: "notified"`): the automatic cleanup leaves this worktree alone. */
export const ThreadKeepWorktreeRpc = Rpc.make("thread.keepWorktree", {
  payload: Schema.Struct({ id: Schema.String }),
  success: Thread,
  error: NotFound,
});

/**
 * Runs the automatic cleanup now (the UI calls it when the window gains focus; the server also runs it
 * every 10 minutes): threads whose PR was merged, and orphan worktrees.
 */
export const ThreadCleanupRpc = Rpc.make("thread.cleanup", {
  payload: Schema.Struct({}),
  success: Schema.Struct({
    /** Threads archived with their worktree and branch removed. */
    archived: Schema.Number,
    /** Threads that got the card (`cleanup: "notified"`). */
    notified: Schema.Number,
    /** Orphan worktree folders removed. */
    orphans: Schema.Number,
  }),
});

/**
 * Compacts the conversation now ("Compactar agora", `/compact`; spec m1/04 §Compactação): the agent
 * summarizes it and starts a new session from the summary. With a turn running, it runs when the turn
 * ends; nothing happens when there is no session yet or a compaction is already running.
 */
export const ThreadCompactRpc = Rpc.make("thread.compact", {
  payload: Schema.Struct({ threadId: Schema.String }),
  success: Schema.Struct({}),
  /** `Busy`: the thread is archived. */
  error: Schema.Union([NotFound, Busy]),
});

export const ThreadRpcs = RpcGroup.make(
  ThreadListRpc,
  ThreadCreateRpc,
  ThreadGetRpc,
  ThreadRenameRpc,
  ThreadSetPermissionModeRpc,
  ThreadSetModelRpc,
  ThreadRerunSetupRpc,
  ThreadSkipSetupRpc,
  ThreadArchiveRpc,
  ThreadUnarchiveRpc,
  ThreadKeepWorktreeRpc,
  ThreadCleanupRpc,
  ThreadCompactRpc,
);
