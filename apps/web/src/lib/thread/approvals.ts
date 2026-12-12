/**
 * Approvals and questions of the agent as plain data (spec m1/03 §Permissão, screen 04, guide of the
 * card): what the card shows, which requests still wait for you, and the answers of a question.
 * No Solid here; the card (`thread/ApprovalCard.tsx`) and the tests use these functions.
 */
import type { Approval, Message, PermissionMode } from "@disruptive/contracts";

/**
 * What the card shows. `expired`: still `pending` on the server, but its turn is over (stopped,
 * failed or restarted), so no answer reaches the agent anymore.
 */
export type ApprovalView = "pending" | "approved" | "denied" | "expired";

export function approvalView(approval: Pick<Approval, "status">, live: boolean): ApprovalView {
  if (approval.status === "pending") return live ? "pending" : "expired";
  return approval.status;
}

/** One question of a `question` approval. */
export type ApprovalQuestion = NonNullable<Approval["questions"]>[number];

/** What you picked for one question: the labels of the options and a free text ("Outra resposta"). */
export interface QuestionDraft {
  readonly selected: ReadonlyArray<string>;
  readonly other: string;
}

export const emptyDraft = (): QuestionDraft => ({ selected: [], other: "" });

/** Picks `label`: replaces the choice of a single-choice question, toggles it in a multiple one. */
export function toggleOption(draft: QuestionDraft, label: string, multiSelect: boolean): QuestionDraft {
  if (!multiSelect) return { selected: [label], other: "" };
  const selected = draft.selected.includes(label)
    ? draft.selected.filter((item) => item !== label)
    : [...draft.selected, label];
  return { ...draft, selected };
}

/** The answer of one question: the picked labels and the free text, comma-separated (the contract). */
export function answerOf(draft: QuestionDraft | undefined): string {
  if (draft === undefined) return "";
  const parts = [...draft.selected];
  const other = draft.other.trim();
  if (other !== "") parts.push(other);
  return parts.join(", ");
}

/**
 * `approval.decide` answers: question text → answer. `undefined` while a question has no answer
 * (the send button stays disabled).
 */
export function answersOf(
  questions: ReadonlyArray<ApprovalQuestion>,
  drafts: ReadonlyArray<QuestionDraft | undefined>,
): Record<string, string> | undefined {
  const answers: Record<string, string> = {};
  for (let index = 0; index < questions.length; index++) {
    const question = questions[index];
    if (question === undefined) continue;
    const answer = answerOf(drafts[index]);
    if (answer === "") return undefined;
    answers[question.question] = answer;
  }
  return answers;
}

/** Longest command shown inside "Sempre permitir `…` neste projeto". */
const REMEMBER_MAX = 40;

/** The command named in "Sempre permitir `bun test` neste projeto", when it is short enough. */
export function rememberTarget(approval: Pick<Approval, "kind" | "summary">): string | undefined {
  if (approval.kind !== "command") return undefined;
  const command = approval.summary.trim();
  if (command === "" || command.length > REMEMBER_MAX || command.includes("\n")) return undefined;
  return command;
}

/** "Sempre permitir" only where the provider lets it be remembered (and never for a question). */
export function canRemember(approval: Pick<Approval, "kind" | "canRemember">): boolean {
  return approval.kind !== "question" && approval.canRemember !== false;
}

/**
 * The approvals that still wait for you, in the order of the timeline: those with an `approval`
 * part in a message of the running turn and status `pending`. Requests of a finished turn are
 * expired, not waiting.
 */
export function waitingApprovals(
  messages: ReadonlyArray<Message>,
  approvals: Readonly<Record<string, Approval>>,
  turnId: string | undefined,
): string[] {
  const ids: string[] = [];
  for (const message of messages) {
    if (turnId === undefined || message.turnId !== turnId) continue;
    for (const part of message.parts) {
      if (part.type !== "approval" || ids.includes(part.approvalId)) continue;
      if (approvals[part.approvalId]?.status === "pending") ids.push(part.approvalId);
    }
  }
  return ids;
}

/** Ctrl+Enter (approve or answer) and Ctrl+Backspace (deny), the shortcuts of the card. */
export function approvalShortcut(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">) {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return undefined;
  if (event.key === "Enter") return "approve" as const;
  if (event.key === "Backspace") return "deny" as const;
  return undefined;
}

/** Ctrl+Shift+A: go to the request waiting for you. */
export function isGoToApprovalShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
): boolean {
  return (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "a";
}

/**
 * What picking `next` in the "+" menu does: nothing (already on), ask first (turning bypass on) or
 * apply right away (back to Automático).
 */
export function permissionStep(current: PermissionMode, next: PermissionMode): "none" | "confirm" | "apply" {
  if (current === next) return "none";
  return next === "bypass" ? "confirm" : "apply";
}
