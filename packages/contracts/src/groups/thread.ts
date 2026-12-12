/** `thread` group: conversations with an agent, each in its own worktree (ADR 0003 §Thread = worktree, spec m1/02). */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { GitError, NotFound } from "../errors.ts";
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
  /** ISO 8601 UTC. */
  createdAt: Schema.String,
  /** ISO 8601 UTC. */
  updatedAt: Schema.String,
  /** ISO 8601 UTC. */
  archivedAt: Schema.optionalKey(Schema.String),
});
export type Thread = typeof Thread.Type;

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
export const MarkerPart = Schema.Struct({
  type: Schema.Literal("marker"),
  kind: Schema.Literals(["compacted", "agent-switched", "worktree-removed"]),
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
]);
export type Part = typeof Part.Type;

export const Message = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  role: Schema.Literals(["user", "assistant", "system"]),
  parts: Schema.Array(Part),
  createdAt: Schema.String,
  turnId: Schema.optionalKey(Schema.String),
});
export type Message = typeof Message.Type;

export const QueuedMessage = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  parts: Schema.Array(Part),
  createdAt: Schema.String,
});
export type QueuedMessage = typeof QueuedMessage.Type;

export const Approval = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  kind: Schema.Literals(["tool", "command", "file-write", "other"]),
  summary: Schema.String,
  detail: Schema.String,
  status: Schema.Literals(["pending", "approved", "denied"]),
  decidedAt: Schema.optionalKey(Schema.String),
});
export type Approval = typeof Approval.Type;

export const ThreadDetail = Schema.Struct({
  thread: Thread,
  messages: Schema.Array(Message),
  queue: Schema.Array(QueuedMessage),
  approvals: Schema.Array(Approval),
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

export const ThreadRpcs = RpcGroup.make(
  ThreadListRpc,
  ThreadCreateRpc,
  ThreadGetRpc,
  ThreadRenameRpc,
  ThreadSetPermissionModeRpc,
  ThreadSetModelRpc,
);
