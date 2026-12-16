import { expect, test } from "bun:test";
import type { ConversationMessage, RunView } from "@disruptive/contracts";
import type { BotsApiRequest } from "@disruptive/desktop";
import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { flush, settle } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const { createInbox } = await import("../src/lib/bots/conversation.ts");
const { createBotsApi } = await import("../src/lib/bots/api.ts");
const { mountChat, mountCase, dmCases } = await import("./fixtures/dm.tsx");
const at = "2026-12-03T14:30:00Z";
const message = (id: string, runId: string, role: ConversationMessage["role"] = "owner"): ConversationMessage => ({
  id,
  conversationId: "dm",
  runId,
  createdAt: at,
  text: id,
  role,
});
function setup() {
  const calls: BotsApiRequest[] = [];
  const history = [message("one", "a"), message("two", "b")];
  const statuses = new Map<string, RunView["state"]>();
  const notices: (string | undefined)[] = [];
  let online = true;
  let fail = false;
  const api = createBotsApi(async (request) => {
    calls.push(request);
    const path = request.path;
    if (path.endsWith("/dm")) return { status: 200, body: { conversationId: "dm", projectId: "personal" } };
    if (path.endsWith("/suggestions")) return { status: 200, body: { items: [], nextCursor: null } };
    if (path.startsWith("/routine-proposals")) return { status: 200, body: { items: [], nextCursor: null } };
    if (path.includes("/messages?")) {
      const next = path.includes("after=next");
      return {
        status: 200,
        body: { items: next ? history.slice(1) : history.slice(0, 1), nextCursor: next ? null : "next" },
      };
    }
    if (path.endsWith("/interrupt")) return { status: 202, body: { runId: path.split("/")[2] } };
    if (path.startsWith("/runs/")) {
      const id = path.slice(6);
      return {
        status: 200,
        body: {
          id,
          sessionId: `session-${id}`,
          conversationId: "dm",
          state: statuses.get(id) ?? "running",
          lastSeq: 1,
        },
      };
    }
    if (!history.some((m) => m.id === "sent")) history.push(message("sent", "c"));
    if (fail) {
      fail = false;
      throw { code: "network" };
    }
    return { status: 202, body: { messageId: "sent", runId: "c" } };
  });
  const inbox = createInbox(
    api,
    () => online,
    (bot) => notices.push(bot),
  );
  const chat = inbox.open("bot");
  const event = (seq: number, type: string, data: object) =>
    inbox.receive({
      v: 1,
      seq,
      eventId: String(seq),
      at,
      type,
      data: { conversationId: "dm", runId: "a", sessionId: "session-a", ...data },
    });
  return {
    chat,
    calls,
    inbox,
    history,
    statuses,
    event,
    notices,
    disconnect: () => {
      online = false;
    },
    connect: () => {
      online = true;
      inbox.reload();
    },
    fail: () => {
      fail = true;
    },
  };
}

test("duas sessões recebem deltas UTF-8 independentes e Parar interrompe só o turno escolhido", async () => {
  const { chat, calls, event } = setup();
  await settle();
  const view = mountChat(chat);
  try {
    event(1, "run.delta", { messageId: "reply", offset: 0, text: "olá" });
    event(2, "run.delta", { messageId: "other", runId: "b", sessionId: "session-b", offset: 0, text: "outra" });
    event(3, "run.delta", { messageId: "reply", offset: 4, text: "!" });
    event(3, "run.delta", { messageId: "reply", offset: 4, text: "!" });
    await settle();
    expect(chat.state.messages.map((m) => m.text)).toContain("olá!");
    expect(view.root.textContent).toContain("olá!");
    expect(view.root.textContent).toContain("outra");
    const stops = view.root.querySelectorAll<HTMLButtonElement>(".dm-work button");
    expect(stops.length).toBe(2);
    stops[1]?.click();
    await settle();
    expect(calls.filter((c) => c.path.endsWith("interrupt"))).toEqual([{ method: "POST", path: "/runs/b/interrupt" }]);
    event(4, "run.changed", { runId: "b", sessionId: "session-b", state: "interrupted" });
    flush();
    expect(view.root.querySelectorAll(".dm-work button").length).toBe(1);
  } finally {
    view.unmount();
  }
});
test("resync, volta à DM paginada e replay conciliam a resposta e notificam só uma vez", async () => {
  const { chat, inbox, history, calls, event, notices } = setup();
  await settle();
  event(1, "run.delta", { messageId: "reply", offset: 0, text: "parcial" });
  inbox.close();
  history.push(message("reply", "a", "bot"));
  event(2, "message.created", { messageId: "reply" });
  event(2, "message.created", { messageId: "reply" });
  await settle();
  expect(notices).toEqual(["bot"]);
  history.push(message("missed", "b", "bot"));
  inbox.open("bot");
  await settle();
  expect(chat.state.messages.some((m) => m.id === "missed")).toBe(true);
  history.push(message("resync", "b", "bot"));
  inbox.receive({ v: 1, type: "resync.required", data: { throughSeq: 5 } });
  await settle();
  expect(chat.state.messages.filter((m) => m.id === "reply").map((m) => m.text)).toEqual(["reply"]);
  expect(chat.state.messages.length).toBe(5);
  expect(calls.some((c) => c.path.includes("after=next"))).toBe(true);
});
test("VPS fora preserva o rascunho, só reenvia por ação explícita e reutiliza a chave após falha", async () => {
  const { chat, calls, disconnect, connect, fail, inbox } = setup();
  await settle();
  chat.edit("rascunho");
  flush();
  disconnect();
  const sent = () => calls.filter((c) => c.method === "POST" && c.path.endsWith("/messages"));
  expect(await chat.send()).toBe(false);
  inbox.close();
  inbox.open("bot");
  connect();
  await settle();
  expect(chat.state.draft).toBe("rascunho");
  expect(sent()).toHaveLength(0);
  fail();
  expect(await chat.send()).toBe(false);
  await settle();
  expect(chat.state.draft).toBe("rascunho");
  await Promise.all([chat.send(), chat.send()]);
  await settle();
  expect(sent()).toHaveLength(2);
  expect(sent()[1]).toEqual(sent()[0]);
  expect(sent()[0]?.body).toEqual({ clientMessageId: sent()[0]?.idempotencyKey, text: "rascunho" });
  expect(chat.state.messages.filter((m) => m.id === "sent")).toHaveLength(1);
  expect(chat.state.draft).toBe("");
});
test("pergunta em espera direciona o composer, Esc cancela e Enter responde em thread", async () => {
  const { chat, history, statuses, calls } = setup();
  history.push(message("question", "a", "bot"));
  statuses.set("a", "waiting");
  await settle();
  const view = mountChat(chat);
  try {
    const reply = view.root.querySelector<HTMLButtonElement>(".dm-line.warn button");
    const input = view.root.querySelector("textarea");
    if (!reply || !input) throw new Error("pergunta ausente");
    reply.click();
    flush();
    expect(document.activeElement).toBe(input);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    expect(chat.state.target).toBeUndefined();
    reply.click();
    flush();
    input.value = "sim";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(calls.find((c) => c.path.endsWith("/messages"))?.body).toMatchObject({
      parentId: "question",
      replyToRunId: "a",
      text: "sim",
    });
  } finally {
    view.unmount();
  }
});
test("galeria da DM nos temas claro e escuro", () => {
  for (const theme of ["light", "dark"] as const)
    for (const key of dmCases) {
      const view = mountCase(key, theme);
      try {
        expect(view.root.querySelector(`[data-theme="${theme}"] textarea`)).not.toBeNull();
        if (key === "offline") {
          expect(view.root.querySelector("textarea")?.value).toContain("carrinho");
          expect(view.root.querySelector("button")?.disabled).toBe(true);
        }
        if (key === "queue") expect(view.root.querySelectorAll(".queued-text")).toHaveLength(1);
        if (key === "parallel") expect(view.root.querySelectorAll(".dm-work button")).toHaveLength(2);
        if (key === "waiting") expect(view.root.querySelectorAll(".card")).toHaveLength(2);
      } finally {
        view.unmount();
      }
    }
});

test("eventos entre a abertura e a resposta HTTP não se perdem nem regridem o turno", async () => {
  const { chat, event, inbox } = setup();
  event(1, "run.changed", { state: "waiting" });
  event(2, "run.delta", { messageId: "question", offset: 0, text: "Confirma?" });
  event(3, "approval.changed", { id: "card", state: "pending" });
  await settle();
  expect(chat.state.runs.find((r) => r.id === "a")?.state).toBe("waiting");
  expect(chat.state.messages.find((m) => m.id === "question")?.text).toBe("Confirma?");
  expect(chat.state.cards).toHaveLength(1);
  inbox.receive({ v: 1, type: "resync.required", data: { throughSeq: 4 } });
  event(5, "run.changed", { state: "interrupted" });
  await settle();
  expect(chat.state.runs.find((r) => r.id === "a")?.state).toBe("interrupted");
});

test("proposta sem turno aparece apenas na DM indicada, mesmo sem mensagens", async () => {
  const { chat, history, inbox } = setup();
  history.length = 0;
  await settle();
  const view = mountChat(chat);
  const proposal = (seq: number, conversationId: string) =>
    inbox.receive({
      v: 1,
      seq,
      eventId: String(seq),
      at,
      type: "proposal.changed",
      data: { id: String(seq), conversationId, botId: "bot", state: "pending" },
    });
  try {
    proposal(1, "outra");
    flush();
    expect(view.root.querySelectorAll(".card")).toHaveLength(0);
    proposal(2, "dm");
    flush();
    expect(view.root.querySelectorAll(".card")).toHaveLength(1);
    expect(view.root.querySelector(".card")?.textContent).toContain("Proposta");
    expect(chat.state.cards[0]).toMatchObject({ id: "2", conversationId: "dm", botId: "bot" });
  } finally {
    view.unmount();
  }
});

test("ade-suggestion.created recarrega os cartões paginados da DM sem abrir nada", async () => {
  const botId = crypto.randomUUID(),
    conversationId = crypto.randomUUID(),
    projectId = crypto.randomUUID();
  const card = {
    id: crypto.randomUUID(),
    botId,
    conversationId,
    projectId,
    repo: "org/repo",
    kind: "pr",
    prNumber: 7,
    branch: "fix",
    title: "<img>",
    summary: "Resumo",
    createdAt: at,
  };
  let created = false;
  const calls: BotsApiRequest[] = [];
  const api = createBotsApi(async (request) => {
    calls.push(request);
    if (request.path.endsWith("/dm")) return { status: 200, body: { conversationId, projectId } };
    if (created && request.path.endsWith("/suggestions"))
      return { status: 200, body: { items: [], nextCursor: "next" } };
    if (request.path.endsWith("/suggestions?after=next"))
      return {
        status: 200,
        body: { items: [card, { ...card, conversationId: crypto.randomUUID() }], nextCursor: null },
      };
    return { status: 200, body: { items: [], nextCursor: null } };
  });
  const inbox = createInbox(
    api,
    () => true,
    () => {},
  );
  const chat = inbox.open(botId);
  await settle();
  expect(chat.state.suggestions).toHaveLength(0);
  created = true;
  inbox.receive({ v: 1, eventId: "1", seq: 1, at, type: "ade-suggestion.created", data: card });
  await settle();
  expect(chat.state.suggestions.map((item) => item.id)).toEqual([card.id]);
  expect(calls.some((call) => call.path.endsWith("/opened"))).toBe(false);
  await api.markOpened(card.id);
  expect(calls.at(-1)).toMatchObject({
    method: "POST",
    path: `/ade-suggestions/${card.id}/opened`,
    body: {},
    idempotencyKey: expect.any(String),
  });
});
