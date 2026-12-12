import { describe, expect, test } from "bun:test";

import type { AdeEvent, AdeRpcClient, Approval, ThreadDetail } from "@disruptive/contracts";
import { type ConnectionState, makeObservable } from "@disruptive/contracts/client";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { createRoot } from "solid-js";

import {
  answerOf,
  answersOf,
  approvalShortcut,
  approvalView,
  canRemember,
  emptyDraft,
  isGoToApprovalShortcut,
  rememberTarget,
  toggleOption,
  waitingApprovals,
} from "../src/lib/thread/approvals.ts";
import { applySnapshot, applyThreadEvent, emptyThreadState } from "../src/lib/thread/state.ts";
import { createThreadController } from "../src/lib/thread/store.ts";
import { buildTimeline } from "../src/lib/thread/timeline.ts";
import { detail, event, message, THREAD_ID, text, thread } from "./fixtures/thread.ts";

const approval = (over: Partial<Approval> = {}): Approval => ({
  id: "ap1",
  threadId: THREAD_ID,
  kind: "command",
  summary: "bun test",
  detail: "Rodar os testes",
  status: "pending",
  turnId: "turn1",
  ...over,
});

const QUESTIONS: NonNullable<Approval["questions"]> = [
  {
    question: "Base do imposto?",
    header: "Imposto",
    multiSelect: false,
    options: [
      { label: "Sem frete", description: "" },
      { label: "Com frete", description: "" },
    ],
  },
  {
    question: "Estados?",
    header: "Testes",
    multiSelect: true,
    options: [
      { label: "SP", description: "" },
      { label: "RJ", description: "" },
    ],
  },
];

/** The assistant message of turn1 that carries the approval part. */
const asking = (approvalId = "ap1") =>
  message("a1", "assistant", [text("Vou rodar os testes."), { type: "approval", approvalId }], {
    turnId: "turn1",
    createdAt: "2026-12-01T10:00:01.000Z",
  });

describe("approvals (pure)", () => {
  test("the view: pending while its turn runs, expired after; decided ones keep their status", () => {
    expect(approvalView({ status: "pending" }, true)).toBe("pending");
    expect(approvalView({ status: "pending" }, false)).toBe("expired");
    expect(approvalView({ status: "approved" }, false)).toBe("approved");
    expect(approvalView({ status: "denied" }, true)).toBe("denied");
  });

  test("question answers: one per question, labels and free text comma-separated", () => {
    let first = toggleOption(emptyDraft(), "Sem frete", false);
    first = toggleOption(first, "Com frete", false);
    expect(first.selected).toEqual(["Com frete"]);
    let second = toggleOption(emptyDraft(), "SP", true);
    second = toggleOption(second, "RJ", true);
    second = toggleOption(second, "SP", true);
    second = { ...second, other: " MG " };
    expect(answerOf(second)).toBe("RJ, MG");
    expect(answersOf(QUESTIONS, [first])).toBeUndefined();
    expect(answersOf(QUESTIONS, [first, second])).toEqual({ "Base do imposto?": "Com frete", "Estados?": "RJ, MG" });
  });

  test("remember: the short command is named; never for questions or when the provider forbids it", () => {
    expect(rememberTarget(approval())).toBe("bun test");
    expect(rememberTarget(approval({ summary: "x".repeat(80) }))).toBeUndefined();
    expect(rememberTarget(approval({ kind: "file-write", summary: "src/a.ts" }))).toBeUndefined();
    expect(canRemember(approval())).toBe(true);
    expect(canRemember(approval({ canRemember: false }))).toBe(false);
    expect(canRemember(approval({ kind: "question" }))).toBe(false);
  });

  test("waiting: pending approvals of the running turn, in timeline order, without repeats", () => {
    const messages = [
      message("old", "assistant", [{ type: "approval", approvalId: "gone" }], { turnId: "turn0" }),
      message("a1", "assistant", [
        { type: "approval", approvalId: "ap2" },
        { type: "approval", approvalId: "ap1" },
        { type: "approval", approvalId: "ap2" },
        { type: "approval", approvalId: "done" },
      ]),
    ].map((item) => ({ ...item, turnId: item.turnId ?? "turn1" }));
    const approvals = {
      gone: approval({ id: "gone" }),
      ap1: approval(),
      ap2: approval({ id: "ap2" }),
      done: approval({ id: "done", status: "approved" }),
    };
    expect(waitingApprovals(messages, approvals, "turn1")).toEqual(["ap2", "ap1"]);
    expect(waitingApprovals(messages, approvals, undefined)).toEqual([]);
  });

  test("shortcuts: Ctrl+Enter approves, Ctrl+Backspace denies, Ctrl+Shift+A goes to the request", () => {
    const key = (k: string, over: Partial<KeyboardEvent> = {}) => ({
      key: k,
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      ...over,
    });
    expect(approvalShortcut(key("Enter"))).toBe("approve");
    expect(approvalShortcut(key("Backspace"))).toBe("deny");
    expect(approvalShortcut(key("Enter", { ctrlKey: false }))).toBeUndefined();
    expect(approvalShortcut(key("Enter", { shiftKey: true }))).toBeUndefined();
    expect(isGoToApprovalShortcut(key("A", { shiftKey: true }))).toBe(true);
    expect(isGoToApprovalShortcut(key("a"))).toBe(false);
  });
});

describe("approvals in the thread state", () => {
  test("approval.requested adds the request; approval.resolved decides it", () => {
    const state = emptyThreadState(THREAD_ID);
    applySnapshot(state, detail({ thread: thread({ status: "running" }), messages: [asking()] }));
    applyThreadEvent(state, event("approval.requested", { approval: approval() }));
    expect(waitingApprovals(state.messages, state.approvals, state.turn?.turnId)).toEqual(["ap1"]);
    applyThreadEvent(
      state,
      event("approval.resolved", { approvalId: "ap1", status: "denied" }, true, "2026-12-01T10:03:00.000Z"),
    );
    expect(state.approvals.ap1?.status).toBe("denied");
    expect(state.approvals.ap1?.decidedAt).toBe("2026-12-01T10:03:00.000Z");
    expect(waitingApprovals(state.messages, state.approvals, state.turn?.turnId)).toEqual([]);
  });

  test("a snapshot after a reconnection and the replayed events keep one card per request", () => {
    const state = emptyThreadState(THREAD_ID);
    const snapshot = detail({ thread: thread({ status: "waiting" }), messages: [asking()], approvals: [approval()] });
    applySnapshot(state, snapshot);
    applyThreadEvent(state, event("message.added", { message: asking() }));
    applyThreadEvent(state, event("approval.requested", { approval: approval() }));
    // Reconnection: the snapshot again, then the same events again.
    applySnapshot(state, snapshot);
    applyThreadEvent(state, event("approval.requested", { approval: approval() }));
    applyThreadEvent(
      state,
      event("message.partUpdated", { messageId: "a1", partIndex: 1, part: { type: "approval", approvalId: "ap1" } }),
    );
    expect(Object.keys(state.approvals)).toEqual(["ap1"]);
    const blocks = buildTimeline(state.messages, state.turn?.turnId).flatMap((item) =>
      item.kind === "agent" ? item.blocks.filter((block) => block.kind === "approval") : [],
    );
    expect(blocks).toHaveLength(1);
  });
});

/** A fake ADE server for the thread controller: `thread.get`, the events and the RPCs it records. */
function fakeServer(snapshot: ThreadDetail) {
  const state = makeObservable<ConnectionState>("open");
  const calls: { name: string; payload: unknown }[] = [];
  const queues: Queue.Queue<AdeEvent, Error>[] = [];
  let failNext: unknown;
  const answer = <A>(name: string, payload: unknown, value: A) => {
    calls.push({ name, payload });
    if (failNext !== undefined) {
      const error = failNext;
      failNext = undefined;
      return Effect.fail(error);
    }
    return Effect.succeed(value);
  };
  const rpc = {
    "events.subscribe": () =>
      Stream.unwrap(
        Effect.map(Queue.unbounded<AdeEvent, Error>(), (queue) => {
          queues.push(queue);
          return Stream.fromQueue(queue);
        }),
      ),
    "thread.get": (payload: unknown) => answer("thread.get", payload, snapshot),
    "approval.decide": (payload: unknown) => answer("approval.decide", payload, {}),
    "thread.setPermissionMode": (payload: { mode: "auto" | "bypass" }) =>
      answer("thread.setPermissionMode", payload, { ...snapshot.thread, permissionMode: payload.mode }),
  } as unknown as AdeRpcClient;
  return {
    client: {
      state,
      client: Effect.succeed(rpc),
      run: <A, E>(f: (client: AdeRpcClient) => Effect.Effect<A, E>) => Effect.runPromise(f(rpc)),
    },
    calls,
    state,
    push: (index: number, value: AdeEvent) => {
      const queue = queues[index];
      if (queue === undefined) throw new Error(`no subscription ${index}`);
      Queue.offerUnsafe(queue, value);
    },
    drop: (index: number) => {
      const queue = queues[index];
      if (queue !== undefined) Effect.runSync(Queue.fail(queue, new Error("socket closed")));
    },
    subscriptions: () => queues.length,
    failWith: (error: unknown) => {
      failNext = error;
    },
  };
}

const waitFor = async (check: () => boolean, timeout = 2000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error("waitFor: timed out");
    await Bun.sleep(5);
  }
};

function controllerOver(server: ReturnType<typeof fakeServer>) {
  return createRoot((dispose) => ({ controller: createThreadController(server.client, THREAD_ID), dispose }));
}

describe("thread controller: approvals and permission mode", () => {
  const fresh = () => detail({ thread: thread({ status: "waiting" }), messages: [asking()], approvals: [approval()] });

  test("Aprovar calls approval.decide; 'Sempre permitir' sends remember: true", async () => {
    const server = fakeServer(fresh());
    const { controller, dispose } = controllerOver(server);
    await waitFor(() => controller.state.status === "ready");
    expect(await controller.decide("ap1", { decision: "approve", remember: true })).toBeUndefined();
    expect(server.calls.filter((call) => call.name === "approval.decide").map((call) => call.payload)).toEqual([
      { approvalId: "ap1", decision: "approve", remember: true },
    ]);
    expect(controller.state.approvals.ap1?.status).toBe("approved");
    dispose();
  });

  test("Negar sends deny without remember; a question sends its answers", async () => {
    const server = fakeServer(
      detail({
        ...fresh(),
        approvals: [approval(), approval({ id: "q1", kind: "question", questions: QUESTIONS })],
      }),
    );
    const { controller, dispose } = controllerOver(server);
    await waitFor(() => controller.state.status === "ready");
    await controller.decide("ap1", { decision: "deny" });
    const answers = { "Base do imposto?": "Sem frete", "Estados?": "SP" };
    await controller.decide("q1", { decision: "approve", answers });
    expect(server.calls.filter((call) => call.name === "approval.decide").map((call) => call.payload)).toEqual([
      { approvalId: "ap1", decision: "deny" },
      { approvalId: "q1", decision: "approve", answers },
    ]);
    expect(controller.state.approvals.ap1?.status).toBe("denied");
    expect(controller.state.approvals.q1?.answers).toEqual(answers);
    dispose();
  });

  test("a request no longer pending (NotFound) says so and reloads the thread", async () => {
    const server = fakeServer(fresh());
    const { controller, dispose } = controllerOver(server);
    await waitFor(() => controller.state.status === "ready");
    const loads = server.calls.filter((call) => call.name === "thread.get").length;
    server.failWith({ _tag: "NotFound", message: "approval" });
    expect(await controller.decide("ap1", { decision: "approve" })).toEqual({ key: "thread.approval.gone", vars: {} });
    expect(controller.state.approvals.ap1?.status).toBe("pending");
    await waitFor(() => server.calls.filter((call) => call.name === "thread.get").length > loads);
    dispose();
  });

  test("the permission mode goes through thread.setPermissionMode and updates the thread", async () => {
    const server = fakeServer(fresh());
    const { controller, dispose } = controllerOver(server);
    await waitFor(() => controller.state.status === "ready");
    expect(await controller.setPermissionMode("bypass")).toBe(true);
    expect(server.calls.filter((call) => call.name === "thread.setPermissionMode").map((call) => call.payload)).toEqual(
      [{ id: THREAD_ID, mode: "bypass" }],
    );
    expect(controller.state.thread?.permissionMode).toBe("bypass");
    dispose();
  });

  test("after a reconnection (snapshot again, events replayed) there is still one card per request", async () => {
    const server = fakeServer(fresh());
    const { controller, dispose } = controllerOver(server);
    await waitFor(() => controller.state.status === "ready" && server.subscriptions() === 1);
    server.push(0, event("approval.requested", { approval: approval() }));
    server.state.set("reconnecting");
    server.drop(0);
    server.state.set("open");
    await waitFor(() => server.subscriptions() === 2);
    await waitFor(() => server.calls.filter((call) => call.name === "thread.get").length === 2);
    server.push(1, event("message.added", { message: asking() }));
    server.push(1, event("approval.requested", { approval: approval() }));
    await Bun.sleep(20);
    expect(Object.keys(controller.state.approvals)).toEqual(["ap1"]);
    const cards = buildTimeline(controller.state.messages, controller.state.turn?.turnId).flatMap((item) =>
      item.kind === "agent" ? item.blocks.filter((block) => block.kind === "approval") : [],
    );
    expect(cards).toHaveLength(1);
    expect(
      waitingApprovals(controller.state.messages, controller.state.approvals, controller.state.turn?.turnId),
    ).toEqual(["ap1"]);
    dispose();
  });
});
