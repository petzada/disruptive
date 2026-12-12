/** Builders of threads, messages and events for the timeline tests. */
import type { AdeEvent, Message, Part, Thread, ThreadDetail } from "@disruptive/contracts";

import type { ToolCall } from "../../src/lib/thread/tools.ts";

export const THREAD_ID = "t1";

export const thread = (over: Partial<Thread> = {}): Thread => ({
  id: THREAD_ID,
  projectId: "p1",
  title: "Corrigir imposto",
  slug: "corrigir-imposto",
  status: "idle",
  workspace: {
    kind: "worktree",
    path: "C:\\wt\\loja\\corrigir-imposto",
    branch: "dsr/corrigir-imposto",
    baseRef: "origin/main",
  },
  provider: "claude",
  model: "default",
  permissionMode: "auto",
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  ...over,
});

export const message = (id: string, role: Message["role"], parts: Part[], over: Partial<Message> = {}): Message => ({
  id,
  threadId: THREAD_ID,
  role,
  parts,
  createdAt: "2026-12-01T10:00:00.000Z",
  ...over,
});

export const text = (value: string): Part => ({ type: "text", text: value });

export const tool = (callId: string, name: string, input: unknown, over: Partial<ToolCall> = {}): ToolCall => ({
  type: "toolCall",
  callId,
  name,
  input,
  status: "done",
  ...over,
});

export const detail = (over: Partial<ThreadDetail> = {}): ThreadDetail => ({
  thread: thread(),
  messages: [],
  queue: [],
  approvals: [],
  ...over,
});

let seq = 0;
export const event = (
  type: string,
  payload: Record<string, unknown>,
  durable = true,
  at = "2026-12-01T10:00:01.000Z",
): AdeEvent => ({
  seq: durable ? ++seq : null,
  at,
  type,
  payload: { threadId: THREAD_ID, ...payload },
});

export const added = (value: Message): AdeEvent => event("message.added", { message: value });
export const delta = (messageId: string, partIndex: number, textDelta: string): AdeEvent =>
  event("message.delta", { messageId, partIndex, textDelta }, false);
export const partUpdated = (messageId: string, partIndex: number, part: Part): AdeEvent =>
  event("message.partUpdated", { messageId, partIndex, part });
