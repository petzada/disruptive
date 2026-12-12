/** Rows of `messages`, `queued_messages` and `approvals` ↔ the contract types. Nested values are JSON text. */
import type { Approval, ApprovalQuestion, Message, Part, QueuedMessage, TurnUsage } from "@disruptive/contracts";

export interface MessageRow {
  readonly id: string;
  readonly thread_id: string;
  readonly role: Message["role"];
  readonly parts: string;
  readonly created_at: string;
  readonly turn_id: string | null;
  readonly usage: string | null;
}

export interface QueuedMessageRow {
  readonly id: string;
  readonly thread_id: string;
  readonly parts: string;
  readonly created_at: string;
}

export interface ApprovalRow {
  readonly id: string;
  readonly thread_id: string;
  readonly turn_id: string | null;
  readonly kind: Approval["kind"];
  readonly summary: string;
  readonly detail: string;
  readonly status: Approval["status"];
  readonly tool_name: string | null;
  readonly input: string | null;
  readonly questions: string | null;
  readonly answers: string | null;
  readonly can_remember: number;
  readonly created_at: string;
  readonly decided_at: string | null;
}

export const toMessage = (row: MessageRow): Message => ({
  id: row.id,
  threadId: row.thread_id,
  role: row.role,
  parts: JSON.parse(row.parts) as Array<Part>,
  createdAt: row.created_at,
  ...(row.turn_id === null ? {} : { turnId: row.turn_id }),
  ...(row.usage === null ? {} : { usage: JSON.parse(row.usage) as TurnUsage }),
});

export const toQueuedMessage = (row: QueuedMessageRow): QueuedMessage => ({
  id: row.id,
  threadId: row.thread_id,
  parts: JSON.parse(row.parts) as Array<Part>,
  createdAt: row.created_at,
});

export const toApproval = (row: ApprovalRow): Approval => ({
  id: row.id,
  threadId: row.thread_id,
  kind: row.kind,
  summary: row.summary,
  detail: row.detail,
  status: row.status,
  ...(row.decided_at === null ? {} : { decidedAt: row.decided_at }),
  ...(row.turn_id === null ? {} : { turnId: row.turn_id }),
  ...(row.tool_name === null ? {} : { toolName: row.tool_name }),
  ...(row.input === null ? {} : { input: JSON.parse(row.input) as unknown }),
  ...(row.questions === null ? {} : { questions: JSON.parse(row.questions) as Array<ApprovalQuestion> }),
  ...(row.answers === null ? {} : { answers: JSON.parse(row.answers) as Record<string, string> }),
  canRemember: row.can_remember === 1,
});
