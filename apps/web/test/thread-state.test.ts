import { describe, expect, test } from "bun:test";

import type { Approval } from "@disruptive/contracts";

import {
  applySnapshot,
  applyThreadEvent,
  emptyThreadState,
  isBusy,
  lastUserMessage,
  resendableParts,
  type ThreadState,
} from "../src/lib/thread/state.ts";
import { buildTimeline, heldItem } from "../src/lib/thread/timeline.ts";
import { added, delta, detail, event, message, partUpdated, THREAD_ID, text, thread, tool } from "./fixtures/thread.ts";

const ready = (): ThreadState => {
  const state = emptyThreadState(THREAD_ID);
  applySnapshot(state, detail({ messages: [message("u1", "user", [text("oi")])] }), "2026-12-01T10:00:00.000Z");
  return state;
};

const textOf = (state: ThreadState, messageId: string, index = 0): string | undefined => {
  const part = state.messages.find((candidate) => candidate.id === messageId)?.parts[index];
  return part?.type === "text" || part?.type === "thinking" ? part.text : undefined;
};

const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, durationMs: 1200 };

describe("thread state", () => {
  test("the snapshot fills the state; a running thread keeps a turn", () => {
    const state = emptyThreadState(THREAD_ID);
    applySnapshot(
      state,
      detail({
        thread: thread({ status: "running" }),
        messages: [
          message("u1", "user", [text("oi")], { turnId: "turn1" }),
          message("a1", "assistant", [text("olá")], { turnId: "turn1", createdAt: "2026-12-01T10:00:02.000Z" }),
        ],
      }),
      "2026-12-01T10:00:05.000Z",
    );
    expect(state.status).toBe("ready");
    expect(state.messages.map((item) => item.id)).toEqual(["u1", "a1"]);
    expect(state.turn).toEqual({
      turnId: "turn1",
      startedAt: "2026-12-01T10:00:00.000Z",
      lastEventAt: "2026-12-01T10:00:05.000Z",
    });
    expect(isBusy(state)).toBe(true);
  });

  test("events of another thread are ignored", () => {
    const state = ready();
    const other = { ...added(message("x", "assistant", [text("não")])), payload: { threadId: "t2", message: {} } };
    expect(applyThreadEvent(state, other)).toBe(false);
    expect(state.messages).toHaveLength(1);
  });

  test("streams text: the message, then deltas in order, then the final text", () => {
    const state = ready();
    applyThreadEvent(state, event("turn.started", { turnId: "turn1" }));
    applyThreadEvent(state, added(message("a1", "assistant", [text("")], { turnId: "turn1" })));
    applyThreadEvent(state, delta("a1", 0, "Achei "));
    applyThreadEvent(state, delta("a1", 0, "a causa"));
    expect(textOf(state, "a1")).toBe("Achei a causa");
    applyThreadEvent(state, partUpdated("a1", 0, text("Achei a causa.")));
    expect(textOf(state, "a1")).toBe("Achei a causa.");
    // A delta that arrives after the final text is a duplicate.
    applyThreadEvent(state, delta("a1", 0, "a causa"));
    expect(textOf(state, "a1")).toBe("Achei a causa.");
  });

  test("a delta that arrives before its message waits for it", () => {
    const state = ready();
    applyThreadEvent(state, delta("a1", 0, "cedo "));
    applyThreadEvent(state, delta("a1", 0, "demais"));
    expect(state.messages).toHaveLength(1);
    applyThreadEvent(state, added(message("a1", "assistant", [text("")])));
    expect(textOf(state, "a1")).toBe("cedo demais");
    expect(state.pendingDeltas).toEqual({});
  });

  test("a delta of a part not appended yet waits for the part", () => {
    const state = ready();
    applyThreadEvent(state, added(message("a1", "assistant", [tool("c1", "Read", { file_path: "a.ts" })])));
    applyThreadEvent(state, delta("a1", 1, "depois"));
    applyThreadEvent(state, partUpdated("a1", 1, text("")));
    expect(textOf(state, "a1", 1)).toBe("depois");
  });

  test("a stale part update (the empty start of the part, late) does not roll back the streamed text", () => {
    const state = ready();
    applyThreadEvent(state, added(message("a1", "assistant", [tool("c1", "Bash", { command: "ls" })])));
    applyThreadEvent(state, delta("a1", 1, "texto"));
    applyThreadEvent(state, partUpdated("a1", 1, text("")));
    expect(textOf(state, "a1", 1)).toBe("texto");
  });

  test("part updates that arrive before the message (or with a gap) are applied in order once they connect", () => {
    const state = ready();
    applyThreadEvent(state, partUpdated("a1", 2, text("terceira")));
    applyThreadEvent(state, partUpdated("a1", 1, tool("c1", "Read", { file_path: "a.ts" })));
    expect(state.pendingParts.a1).toBeDefined();
    applyThreadEvent(state, added(message("a1", "assistant", [text("primeira")])));
    const parts = state.messages.find((item) => item.id === "a1")?.parts ?? [];
    expect(parts.map((part) => part.type)).toEqual(["text", "toolCall", "text"]);
    expect(state.pendingParts).toEqual({});
  });

  test("message.added twice keeps one message, without losing what streamed since", () => {
    const state = ready();
    const first = message("a1", "assistant", [text("")]);
    applyThreadEvent(state, added(first));
    applyThreadEvent(state, delta("a1", 0, "parcial"));
    applyThreadEvent(state, added(first));
    expect(state.messages.filter((item) => item.id === "a1")).toHaveLength(1);
    expect(textOf(state, "a1")).toBe("parcial");
  });

  test("a tool call is updated in place (running → done)", () => {
    const state = ready();
    applyThreadEvent(
      state,
      added(message("a1", "assistant", [tool("c1", "Bash", { command: "ls" }, { status: "running" })])),
    );
    applyThreadEvent(
      state,
      partUpdated("a1", 0, tool("c1", "Bash", { command: "ls" }, { output: "a\nb", durationMs: 30 })),
    );
    const part = state.messages[1]?.parts[0];
    expect(part?.type === "toolCall" ? [part.status, part.output] : undefined).toEqual(["done", "a\nb"]);
  });

  test("messages stay in creation order even when they arrive out of order", () => {
    const state = ready();
    applyThreadEvent(
      state,
      added(
        message("s1", "system", [{ type: "marker", kind: "interrupted" }], { createdAt: "2026-12-01T10:00:09.000Z" }),
      ),
    );
    applyThreadEvent(
      state,
      added(message("a1", "assistant", [text("antes")], { createdAt: "2026-12-01T10:00:05.000Z" })),
    );
    expect(state.messages.map((item) => item.id)).toEqual(["u1", "a1", "s1"]);
  });

  test("turn.finished ends the turn and puts the usage on the assistant message", () => {
    const state = ready();
    applyThreadEvent(state, event("turn.started", { turnId: "turn1" }, true, "2026-12-01T10:00:01.000Z"));
    applyThreadEvent(state, added(message("a1", "assistant", [text("ok")], { turnId: "turn1" })));
    expect(state.turn?.turnId).toBe("turn1");
    applyThreadEvent(
      state,
      event("turn.finished", { turnId: "turn1", outcome: "success", usage }, true, "2026-12-01T10:00:09.000Z"),
    );
    expect(state.turn).toBeUndefined();
    expect(state.messages[1]?.usage).toEqual(usage);
    expect(state.lastUsage).toEqual(usage);
  });

  test("every event of the thread moves the last activity of the turn", () => {
    const state = ready();
    applyThreadEvent(state, event("turn.started", { turnId: "turn1" }, true, "2026-12-01T10:00:01.000Z"));
    applyThreadEvent(state, { ...delta("a1", 0, "x"), at: "2026-12-01T10:00:30.000Z" });
    expect(state.turn?.lastEventAt).toBe("2026-12-01T10:00:30.000Z");
  });

  test("thread.updated, approvals and the queue", () => {
    const state = ready();
    applyThreadEvent(
      state,
      event("thread.updated", { threadId: undefined, thread: thread({ status: "waiting", title: "Novo" }) }),
    );
    expect(state.thread?.title).toBe("Novo");
    expect(isBusy(state)).toBe(true);
    const approval: Approval = {
      id: "ap1",
      threadId: THREAD_ID,
      kind: "command",
      summary: "bun test",
      detail: "",
      status: "pending",
    };
    applyThreadEvent(state, event("approval.requested", { approval }));
    applyThreadEvent(
      state,
      event("approval.resolved", { approvalId: "ap1", status: "approved" }, true, "2026-12-01T10:02:00.000Z"),
    );
    expect(state.approvals.ap1?.status).toBe("approved");
    expect(state.approvals.ap1?.decidedAt).toBe("2026-12-01T10:02:00.000Z");
    applyThreadEvent(
      state,
      event("queue.updated", { queue: [{ id: "q1", threadId: THREAD_ID, parts: [text("depois")], createdAt: "" }] }),
    );
    expect(state.queue).toHaveLength(1);
  });

  test("reconnection: a new snapshot replaces what was there and clears what was waiting", () => {
    const state = ready();
    applyThreadEvent(state, event("turn.started", { turnId: "turn1" }));
    applyThreadEvent(state, delta("zz", 0, "órfão"));
    applySnapshot(
      state,
      detail({
        messages: [
          message("u1", "user", [text("oi")]),
          message("a1", "assistant", [text("resposta inteira")], { turnId: "turn1", usage }),
        ],
      }),
    );
    expect(state.pendingDeltas).toEqual({});
    expect(state.turn).toBeUndefined();
    expect(textOf(state, "a1")).toBe("resposta inteira");
    expect(state.lastUsage).toEqual(usage);
  });

  test("Tentar de novo sends the last user message again, without the agent's parts", () => {
    const state = ready();
    applyThreadEvent(
      state,
      added(
        message("u2", "user", [text("de novo"), { type: "fileRef", path: "a.ts" }], {
          createdAt: "2026-12-01T10:01:00.000Z",
        }),
      ),
    );
    const last = lastUserMessage(state);
    expect(last?.id).toBe("u2");
    expect(last === undefined ? [] : resendableParts(last)).toEqual([
      text("de novo"),
      { type: "fileRef", path: "a.ts" },
    ]);
  });
});

describe("compaction (1.4.5)", () => {
  test("thread.compacting makes the thread busy (sends go to the queue) until thread.compacted", () => {
    const state = ready();
    expect(isBusy(state)).toBe(false);
    applyThreadEvent(
      state,
      event("thread.compacting", { threadId: THREAD_ID, trigger: "manual", tokensBefore: 41_000 }),
    );
    expect(state.compacting).toBe(true);
    expect(isBusy(state)).toBe(true);
    applyThreadEvent(
      state,
      event("thread.compacted", { threadId: THREAD_ID, messageId: "m9", tokensBefore: 41_000, tokensAfter: 3000 }),
    );
    expect(state.compacting).toBe(false);
    expect(isBusy(state)).toBe(false);
  });

  test("a failed compaction keeps the reason until the next turn starts", () => {
    const state = ready();
    applyThreadEvent(state, event("thread.compacting", { threadId: THREAD_ID, trigger: "auto" }));
    applyThreadEvent(state, event("thread.compactFailed", { threadId: THREAD_ID, message: "sem rede" }));
    expect(state.compacting).toBe(false);
    expect(state.compactError).toBe("sem rede");
    expect(state.messages).toHaveLength(1);
    applyThreadEvent(state, event("turn.started", { threadId: THREAD_ID, turnId: "t2" }));
    expect(state.compactError).toBeUndefined();
  });

  test("the snapshot says when a compaction is running", () => {
    const state = emptyThreadState(THREAD_ID);
    applySnapshot(state, { ...detail(), compacting: true }, "2026-12-01T10:00:00.000Z");
    expect(state.compacting).toBe(true);
    expect(isBusy(state)).toBe(true);
  });

  test("the compacted marker carries the summary and the tokens to the timeline", () => {
    const marker = message("s1", "system", [
      { type: "marker", kind: "compacted", summary: "## Objective\nx", tokensBefore: 41_000, tokensAfter: 3000 },
    ]);
    const items = buildTimeline([message("u1", "user", [text("oi")]), marker], undefined);
    const last = items[items.length - 1];
    expect(last?.kind).toBe("marker");
    if (last?.kind !== "marker") return;
    expect(last.marker).toBe("compacted");
    expect(last.compaction).toEqual({ summary: "## Objective\nx", tokensBefore: 41_000, tokensAfter: 3000 });
    const other = buildTimeline([message("s2", "system", [{ type: "marker", kind: "interrupted" }])], undefined)[0];
    expect(other?.kind === "marker" ? other.compaction : "x").toBeUndefined();
  });
});

describe("worktree setup in the conversation (#145)", () => {
  const failed = {
    status: "failed",
    kind: "install",
    command: "bun install",
    startedAt: "2026-12-01T10:00:00.000Z",
    finishedAt: "2026-12-01T10:00:16.000Z",
    exitCode: 1,
    failure: "exit",
  } as const;

  test("the snapshot and the live events keep the setup output; a new run starts empty", () => {
    const state = emptyThreadState(THREAD_ID);
    applySnapshot(state, detail({ thread: thread({ setup: failed }), setupOutput: "ENOENT\n" }));
    expect(state.setupOutput).toBe("ENOENT\n");
    applyThreadEvent(state, event("thread.setupOutput", { threadId: THREAD_ID, data: "mais\n" }, false));
    expect(state.setupOutput).toBe("ENOENT\nmais\n");
    // "Tentar de novo": a new startedAt.
    const again = thread({
      setup: { status: "running", kind: "install", command: "bun install", startedAt: "2026-12-01T10:01:00.000Z" },
    });
    applyThreadEvent(state, event("thread.updated", { thread: again }));
    expect(state.setupOutput).toBe("");
    applyThreadEvent(state, event("thread.setupOutput", { threadId: "t2", data: "outra" }, false));
    expect(state.setupOutput).toBe("");
  });

  test("the held first message becomes a user item; none when nothing is held", () => {
    const held = heldItem(
      thread({ setup: failed, setupPending: [text("Corrige a contagem"), { type: "fileRef", path: "a.ts" }] }),
    );
    expect(held?.kind).toBe("user");
    expect(held?.text).toBe("Corrige a contagem");
    expect(held?.blocks.map((block) => block.kind)).toEqual(["fileRef"]);
    expect(held?.key).toBe(`setup-pending:${THREAD_ID}`);
    expect(heldItem(thread({ setup: failed }))).toBeUndefined();
    expect(heldItem(thread({ setupPending: [] }))).toBeUndefined();
    expect(heldItem(undefined)).toBeUndefined();
  });
});
