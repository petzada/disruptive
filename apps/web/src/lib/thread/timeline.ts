/**
 * The messages of a thread turned into what the timeline draws: user messages, agent messages split
 * into blocks (text, thinking, a run of tool calls, an approval card...), and the system lines
 * (`interrupted` and other markers, the error card of a turn). Every item and block has a stable
 * key (`messageId:partIndex`), so `<For keyed>` keeps the rows while the parts stream in.
 */
import type { Message, Part, Thread, TurnUsage } from "@disruptive/contracts";

import type { ToolCall } from "./tools.ts";

export type ErrorPart = Extract<Part, { type: "error" }>;
export type MarkerPart = Extract<Part, { type: "marker" }>;
export type MarkerKind = MarkerPart["kind"];

/** What a `compacted` marker tells: the summary and the tokens before and after. */
export interface Compaction {
  readonly summary: string | undefined;
  readonly tokensBefore: number | undefined;
  readonly tokensAfter: number | undefined;
}

/** The compaction of a `compacted` marker; undefined for the other markers. */
export function compactionOf(part: MarkerPart): Compaction | undefined {
  if (part.kind !== "compacted") return undefined;
  return { summary: part.summary, tokensBefore: part.tokensBefore, tokensAfter: part.tokensAfter };
}

export type Block =
  | { readonly kind: "text"; readonly key: string; readonly text: string; readonly streaming: boolean }
  | { readonly kind: "thinking"; readonly key: string; readonly text: string; readonly streaming: boolean }
  | { readonly kind: "tools"; readonly key: string; readonly calls: ReadonlyArray<ToolCall> }
  | { readonly kind: "approval"; readonly key: string; readonly approvalId: string }
  | { readonly kind: "image"; readonly key: string; readonly attachmentId: string; readonly mime: string }
  | { readonly kind: "fileRef"; readonly key: string; readonly path: string }
  | { readonly kind: "error"; readonly key: string; readonly error: ErrorPart }
  | { readonly kind: "marker"; readonly key: string; readonly marker: MarkerKind };

export type TimelineItem =
  | {
      readonly kind: "user";
      readonly key: string;
      readonly message: Message;
      readonly text: string;
      readonly blocks: ReadonlyArray<Block>;
    }
  | {
      readonly kind: "agent";
      readonly key: string;
      readonly message: Message;
      readonly blocks: ReadonlyArray<Block>;
      /** The turn of this message is still running. */
      readonly live: boolean;
      readonly usage: TurnUsage | undefined;
    }
  | {
      readonly kind: "marker";
      readonly key: string;
      readonly marker: MarkerKind;
      readonly handoff?: MarkerPart;
      readonly at: string;
      /** `compacted`: the summary and the tokens (the line "Contexto compactado de X para Y tokens"). */
      readonly compaction?: Compaction | undefined;
    }
  | {
      readonly kind: "error";
      readonly key: string;
      readonly error: ErrorPart;
      readonly at: string;
      /** Only the last error of the thread offers "Tentar de novo". */
      readonly latest: boolean;
    };

/** Blocks of a message: consecutive tool calls become one run; empty text parts are skipped. */
export function blocksOf(message: Message, live: boolean): Block[] {
  const blocks: Block[] = [];
  let run: ToolCall[] | undefined;
  let lastStreamable = -1;
  if (live) {
    for (let index = message.parts.length - 1; index >= 0; index--) {
      const type = message.parts[index]?.type;
      if (type === "text" || type === "thinking") {
        lastStreamable = index;
        break;
      }
      if (type !== undefined) break;
    }
  }
  message.parts.forEach((part, index) => {
    const key = `${message.id}:${index}`;
    if (part.type === "toolCall") {
      if (run === undefined) {
        run = [];
        blocks.push({ kind: "tools", key, calls: run });
      }
      run.push(part);
      return;
    }
    run = undefined;
    switch (part.type) {
      case "text":
        if (part.text !== "" || index === lastStreamable) {
          blocks.push({ kind: "text", key, text: part.text, streaming: index === lastStreamable });
        }
        return;
      case "thinking":
        if (part.text !== "" || index === lastStreamable) {
          blocks.push({ kind: "thinking", key, text: part.text, streaming: index === lastStreamable });
        }
        return;
      case "approval":
        blocks.push({ kind: "approval", key, approvalId: part.approvalId });
        return;
      case "image":
        blocks.push({ kind: "image", key, attachmentId: part.attachmentId, mime: part.mime });
        return;
      case "fileRef":
        blocks.push({ kind: "fileRef", key, path: part.path });
        return;
      case "error":
        blocks.push({ kind: "error", key, error: part });
        return;
      case "marker":
        blocks.push({ kind: "marker", key, marker: part.kind });
        return;
    }
  });
  return blocks;
}

/**
 * The items of the timeline, oldest first. `liveTurnId` is the running turn (its agent message
 * streams); a system message becomes one line per part (marker or error card).
 */
export function buildTimeline(messages: ReadonlyArray<Message>, liveTurnId: string | undefined): TimelineItem[] {
  const items: TimelineItem[] = [];
  let lastError = -1;
  for (const message of messages) {
    if (message.role === "user") {
      const blocks = blocksOf(message, false);
      const text = message.parts
        .filter((part): part is Extract<Part, { type: "text" }> => part.type === "text")
        .map((part) => part.text)
        .join("\n\n");
      items.push({
        kind: "user",
        key: message.id,
        message,
        text,
        blocks: blocks.filter((block) => block.kind !== "text"),
      });
      continue;
    }
    if (message.role === "assistant") {
      const live = liveTurnId !== undefined && message.turnId === liveTurnId;
      items.push({
        kind: "agent",
        key: message.id,
        message,
        blocks: blocksOf(message, live),
        live,
        usage: message.usage,
      });
      continue;
    }
    message.parts.forEach((part, index) => {
      const key = `${message.id}:${index}`;
      if (part.type === "marker") {
        items.push({
          kind: "marker",
          key,
          marker: part.kind,
          ...(part.kind === "handed-off" ? { handoff: part } : {}),
          at: message.createdAt,
          compaction: compactionOf(part),
        });
      } else if (part.type === "error") {
        lastError = items.length;
        items.push({ kind: "error", key, error: part, at: message.createdAt, latest: false });
      }
    });
  }
  // Only the last error, and only when nothing the user sent came after it, offers "Tentar de novo".
  if (lastError !== -1) {
    const after = items.slice(lastError + 1);
    const item = items[lastError];
    if (item?.kind === "error" && !after.some((next) => next.kind === "user" || next.kind === "agent")) {
      items[lastError] = { ...item, latest: true };
    }
  }
  return items;
}

export type UserItem = Extract<TimelineItem, { kind: "user" }>;

/**
 * The first message held while the setup runs or after it failed (`Thread.setupPending`), drawn as a
 * user message marked "aguardando o setup". Undefined when nothing is held.
 */
export function heldItem(thread: Pick<Thread, "id" | "createdAt" | "setupPending"> | undefined): UserItem | undefined {
  const parts = thread?.setupPending;
  if (thread === undefined || parts === undefined || parts.length === 0) return undefined;
  const message: Message = {
    id: `setup-pending:${thread.id}`,
    threadId: thread.id,
    role: "user",
    parts,
    createdAt: thread.createdAt,
  };
  const item = buildTimeline([message], undefined)[0];
  return item?.kind === "user" ? item : undefined;
}
