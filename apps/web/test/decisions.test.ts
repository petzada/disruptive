import { describe, expect, test } from "bun:test";
import type { Approval, DecisionItem } from "@disruptive/contracts";
import type { BotsApiRequest } from "@disruptive/desktop";
import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const { createBotsApi } = await import("../src/lib/bots/api.ts");
const { createInbox } = await import("../src/lib/bots/conversation.ts");
const { createDecisionsController, lineDiff, matchesFilter } = await import("../src/lib/bots/decisions.ts");
const { createVault } = await import("../src/lib/bots/vault.ts");
const { createAdePending } = await import("../src/lib/thread/pending.ts");
const { BOT_TESS } = await import("./fixtures/bots-form.tsx");
const { mountDecisions, mountDmWithDecisions } = await import("./fixtures/decisions.tsx");
const { createConversation } = await import("../src/lib/bots/conversation.ts");

type Draft = Extract<DecisionItem, { kind: "draft" }>;
type Memory = Extract<DecisionItem, { kind: "memory_proposal" }>;
type KeyRequest = Extract<DecisionItem, { kind: "key_request" }>;

const PROJECT = "22222222-2222-4222-8222-222222222222";
const CONVERSATION = "33333333-3333-4333-8333-333333333333";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const NOW = Date.parse("2026-12-16T10:05:00.000Z");
const MARKER = "sentinel-252-only";

const common = {
  botId: BOT_TESS.id,
  projectId: PROJECT,
  conversationId: CONVERSATION,
  version: 1,
  createdAt: "2026-12-16T10:00:00.000Z",
  external: false,
};

const draft = (over: Partial<Draft> = {}): Draft => ({
  ...common,
  id: A,
  kind: "draft",
  state: "pending",
  channelKind: "email",
  target: "cliente@example.com",
  subject: "Pedido 42",
  body: "Olá, seu pedido saiu hoje.",
  ...over,
});

const memory = (over: Partial<Memory> = {}): Memory => ({
  ...common,
  id: B,
  kind: "memory_proposal",
  state: "pending",
  scope: "project",
  proposedContent: "O deploy de sexta precisa de aprovação.",
  reason: "Você pediu isso duas vezes.",
  ...over,
});

const keyRequest = (over: Partial<KeyRequest> = {}): KeyRequest => ({
  ...common,
  id: C,
  kind: "key_request",
  state: "pending",
  purpose: "Publicar no Cloudflare",
  expiresAt: "2026-12-16T23:00:00.000Z",
  ...over,
});

const STATES: Record<string, string> = {
  approve: "approved",
  deny: "denied",
  accept: "accepted",
  reject: "rejected",
  discard: "discarded",
};

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** A fake VPS: `GET /decisions` and the decision routes, with a version check (409) like the server. */
function harness(initial: DecisionItem[], options: { online?: boolean } = {}) {
  const server = new Map<string, DecisionItem>(initial.map((item) => [item.id, { ...item }]));
  const calls: BotsApiRequest[] = [];
  let online = options.online ?? true;
  let hold: Promise<void> | undefined;
  const list = (state: string | null, kind: string | null) =>
    [...server.values()]
      .filter((item) => (state === "pending" ? item.state === "pending" : item.state !== "pending"))
      .filter((item) => kind === null || item.kind === kind)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const api = createBotsApi(async (request) => {
    calls.push(request);
    if (request.method === "GET" && request.path.startsWith("/decisions?")) {
      const query = new URLSearchParams(request.path.slice("/decisions?".length));
      const items = list(query.get("state"), query.get("kind"));
      const pending = list("pending", null).length;
      const byKind = {
        approval: 0,
        key_request: 0,
        instruction_proposal: 0,
        routine_proposal: 0,
        memory_proposal: 0,
        draft: 0,
      };
      return { status: 200, body: { items, counts: { pending, byKind }, nextCursor: null } };
    }
    if (request.method === "POST" && request.path.endsWith("/decision")) {
      if (hold !== undefined) await hold;
      const id = decodeURIComponent(request.path.split("/")[2] ?? "");
      const current = server.get(id);
      if (current === undefined) throw { code: "not_found" };
      const body = request.body as { version: number; decision: string };
      if (body.version !== current.version || current.state !== "pending") throw { code: "conflict" };
      const state = STATES[body.decision] ?? "approved";
      const next = { ...current, state, version: current.version + 1 } as DecisionItem;
      server.set(id, next);
      return { status: 200, body: { id, state, version: next.version } };
    }
    throw { code: "not_found" };
  });
  const decisions = createDecisionsController({
    api: api.decisions,
    online: () => online,
    now: () => NOW,
    initialItems: initial,
    refreshDelayMs: 0,
  });
  return {
    api,
    decisions,
    server,
    calls,
    posts: () => calls.filter((call) => call.method === "POST" && call.path.endsWith("/decision")),
    setOnline: (value: boolean) => {
      online = value;
    },
    hold: () => {
      const deferred = createDeferred();
      hold = deferred.promise;
      return () => {
        hold = undefined;
        deferred.resolve();
      };
    },
  };
}

const entries = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLElement>("li.dc-entry"));
const entry = (root: HTMLElement, key: string) => {
  const found = root.querySelector<HTMLElement>(`[data-decision-key="${key}"]`);
  if (found === null) throw new Error(`missing entry ${key}`);
  return found;
};
const button = (root: HTMLElement, text: string): HTMLButtonElement => {
  const found = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
    (item) => item.textContent?.includes(text) === true,
  );
  if (found === undefined) throw new Error(`missing button "${text}"`);
  return found;
};
const press = (target: EventTarget, key: string, init: KeyboardEventInit = {}) => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  flush();
};
const frame = (type: string, data: Record<string, unknown>, seq = 1) => ({
  v: 1,
  eventId: `ev-${seq}`,
  seq,
  type,
  at: "2026-12-16T10:06:00.000Z",
  data,
});

describe("Decisões (issue #252)", () => {
  test("J/K navegam entre os cartões, são ignorados em campo de texto, e Ctrl+Enter confirma o focado", async () => {
    const h = harness([
      draft({ id: A, createdAt: "2026-12-16T10:02:00.000Z" }),
      memory({ id: B, createdAt: "2026-12-16T10:01:00.000Z" }),
    ]);
    const view = mountDecisions(h.decisions, { now: () => NOW });
    try {
      const list = entries(view.root);
      expect(list.map((el) => el.dataset.decisionKey)).toEqual([`vps:${A}`, `vps:${B}`]);
      expect(list[0]?.classList.contains("is-focus")).toBe(true);

      press(window, "j");
      expect(document.activeElement).toBe(list[1] ?? null);
      expect(list[1]?.classList.contains("is-focus")).toBe(true);
      press(window, "k");
      expect(document.activeElement).toBe(list[0] ?? null);
      expect(list[0]?.classList.contains("is-focus")).toBe(true);

      // Dentro do campo de edição, J e K são texto: o foco da lista não muda.
      button(entry(view.root, `vps:${A}`), "Editar antes").click();
      flush();
      const area = entry(view.root, `vps:${A}`).querySelector("textarea");
      expect(area).not.toBeNull();
      area?.focus();
      if (area !== null) press(area, "j");
      expect(document.activeElement).toBe(area);
      expect(entry(view.root, `vps:${A}`).classList.contains("is-focus")).toBe(true);
      expect(entry(view.root, `vps:${B}`).classList.contains("is-focus")).toBe(false);
      button(entry(view.root, `vps:${A}`), "Cancelar edição").click();
      flush();

      // Ctrl+Enter confirma o cartão focado (o rascunho A), com Idempotency-Key.
      press(window, "Enter", { ctrlKey: true });
      await settle();
      expect(h.posts()).toHaveLength(1);
      expect(h.posts()[0]?.path).toBe(`/drafts/${A}/decision`);
      expect(h.posts()[0]?.idempotencyKey).toBeString();
      expect(h.posts()[0]?.body).toEqual({ version: 1, decision: "approve" });
      expect(
        entry(view.root, `vps:${A}`).querySelector("[data-decision-state]")?.getAttribute("data-decision-state"),
      ).toBe("approved");
      expect(h.decisions.pendingCount()).toBe(1);
    } finally {
      h.decisions.dispose();
      view.unmount();
    }
  });

  test("clique duplo envia uma única decisão e os botões ficam desabilitados durante o envio", async () => {
    const h = harness([draft()]);
    const release = h.hold();
    const view = mountDecisions(h.decisions, { now: () => NOW });
    try {
      const card = entry(view.root, `vps:${A}`);
      const approve = button(card, "Aprovar");
      approve.click();
      approve.click();
      flush();
      expect(h.posts()).toHaveLength(1);
      const actions = Array.from(card.querySelectorAll<HTMLButtonElement>(".card-actions button"));
      expect(actions.length).toBe(3);
      expect(actions.every((item) => item.disabled)).toBe(true);
      // Ctrl+Enter durante o envio também não reenvia.
      press(window, "Enter", { ctrlKey: true });
      expect(h.posts()).toHaveLength(1);

      release();
      await settle();
      await settle();
      expect(h.posts()).toHaveLength(1);
      expect(card.querySelector("[data-decision-state]")?.getAttribute("data-decision-state")).toBe("approved");
      expect(card.querySelectorAll(".card-actions button")).toHaveLength(0);
    } finally {
      h.decisions.dispose();
      view.unmount();
    }
  });

  test("decision.changed atualiza a lista e o contador, e um item novo aparece", async () => {
    const h = harness([draft()]);
    const view = mountDecisions(h.decisions, { now: () => NOW });
    try {
      expect(entries(view.root)).toHaveLength(1);
      // Outro dispositivo descarta o rascunho.
      h.server.set(A, { ...draft(), state: "discarded", version: 2 });
      h.decisions.applyEvent(frame("decision.changed", { kind: "draft", id: A, state: "discarded", pendingCount: 0 }));
      flush();
      expect(entries(view.root)).toHaveLength(0);
      expect(h.decisions.pendingCount()).toBe(0);
      expect(view.root.querySelector("#decisions-tab-pending .ap-tab-count")?.textContent).toBe("0");
      expect(view.root.textContent).toContain("Nada esperando você");

      // Uma proposta de memória nova chega pelo evento e a lista se recarrega.
      h.server.set(B, memory());
      h.decisions.applyEvent(
        frame("decision.changed", { kind: "memory_proposal", id: B, state: "pending", pendingCount: 1 }, 2),
      );
      await waitFor(() => view.root.querySelector(`[data-decision-key="vps:${B}"]`) !== null);
      expect(h.decisions.pendingCount()).toBe(1);
      expect(view.root.querySelector("#decisions-tab-pending .ap-tab-count")?.textContent).toBe("1");

      // O rascunho descartado aparece em "Resolvidas hoje", sem ações.
      view.root.querySelector<HTMLButtonElement>("#decisions-tab-resolved")?.click();
      await settle();
      const resolved = entry(view.root, `vps:${A}`);
      expect(resolved.querySelectorAll(".card-actions button")).toHaveLength(0);
      expect(resolved.textContent).toContain("Descartado");
    } finally {
      h.decisions.dispose();
      view.unmount();
    }
  });

  test("com a VPS offline o desktop mostra e decide só os itens da ADE; o PWA mostra só os da VPS", async () => {
    const h = harness([draft()], { online: false });
    const decided: { id: string; decision: string }[] = [];
    const approval: Approval = {
      id: "ap-1",
      threadId: "thread-1",
      kind: "command",
      summary: "bun test",
      detail: "Rodar os testes do checkout",
      status: "pending",
    };
    const ade = createAdePending({
      port: {
        get: () => Promise.reject(new Error("unused")),
        decide: async (id, decision) => {
          decided.push({ id, decision: decision.decision });
        },
      },
      online: () => true,
      threads: () => [],
      initialItems: [
        { approval, threadId: "thread-1", projectId: "project-1", title: "Checkout", at: "2026-12-16T10:03:00.000Z" },
      ],
    });
    const view = mountDecisions(h.decisions, { ade, now: () => NOW });
    try {
      expect(view.root.querySelector("[data-vps-offline]")).not.toBeNull();
      expect(entries(view.root).map((el) => el.dataset.decisionKey)).toEqual(["ade:ap-1"]);
      expect(view.root.textContent).toContain("Sessão da ADE · Claude Code");
      expect(view.root.querySelector("#decisions-tab-pending .ap-tab-count")?.textContent).toBe("1");
      button(entry(view.root, "ade:ap-1"), "Aprovar").click();
      await settle();
      expect(decided).toEqual([{ id: "ap-1", decision: "approve" }]);
      expect(h.posts()).toHaveLength(0);
    } finally {
      view.unmount();
    }

    const pwa = mountDecisions(h.decisions, { ade, pwa: true, now: () => NOW });
    try {
      expect(pwa.root.querySelector("[data-vps-offline]")).toBeNull();
      expect(pwa.root.querySelector(`[data-decision-key^="ade:"]`)).toBeNull();
      expect(entries(pwa.root).map((el) => el.dataset.decisionKey)).toEqual([`vps:${A}`]);
      expect(pwa.root.textContent).toContain("Sem conexão com a VPS");
      expect(button(entry(pwa.root, `vps:${A}`), "Aprovar").disabled).toBe(true);
    } finally {
      h.decisions.dispose();
      pwa.unmount();
    }
  });

  test("item de origem externa tem aviso visual; os outros não", () => {
    const h = harness([draft({ external: true }), memory()]);
    const view = mountDecisions(h.decisions, { now: () => NOW });
    try {
      const external = entry(view.root, `vps:${A}`).querySelector<HTMLElement>(".dc-external");
      expect(external?.dataset.external).toBe("true");
      expect(external?.textContent).toContain("Origem externa");
      expect(entry(view.root, `vps:${B}`).querySelector(".dc-external")).toBeNull();
    } finally {
      h.decisions.dispose();
      view.unmount();
    }
  });

  test("pedido de chave: o valor vai para POST /secrets, o pedido é resolvido e o campo é limpo", async () => {
    const h = harness([keyRequest()]);
    const writes: string[] = [];
    const vault = createVault(async (request) => {
      if (request.method === "GET") return { status: 200, body: { items: [], nextCursor: null } };
      writes.push(`${request.method} ${request.path}`);
      if (request.path === "/secrets") {
        expect((request.body as { value: string }).value).toBe(MARKER);
        return {
          status: 201,
          body: {
            id: "key",
            type: "api_key",
            version: 1,
            name: "cloudflare",
            access: { botIds: [BOT_TESS.id], projectIds: [PROJECT], allBots: false, ade: false },
          },
        };
      }
      return { status: 204, body: null };
    });
    const inbox = createInbox(
      h.api,
      () => true,
      () => {},
      vault,
    );
    const view = mountDecisions(h.decisions, { inbox, now: () => NOW });
    try {
      await waitFor(() => view.root.querySelector("[type=password]") !== null);
      const name = view.root.querySelector<HTMLInputElement>(".vault-form input:not([type])");
      const password = view.root.querySelector<HTMLInputElement>("[type=password]");
      if (name === null || password === null) throw new Error("missing key form");
      for (const [input, value] of [
        [name, "cloudflare"],
        [password, MARKER],
      ] as const) {
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      flush();
      view.root.querySelector(".vault-form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      expect(password.value).toBe("");
      await waitFor(() => writes.includes(`POST /key-requests/${C}/resolve`));
      await settle();
      expect(writes.filter((write) => !write.includes("/connections/"))).toEqual([
        "POST /secrets",
        `POST /key-requests/${C}/resolve`,
      ]);
      expect(h.decisions.byId(C)?.state).toBe("resolved");
      expect(view.root.textContent).toContain("Chave fornecida");
      expect(view.root.innerHTML).not.toContain(MARKER);
      expect(JSON.stringify(h.decisions.state)).not.toContain(MARKER);
      expect(h.posts()).toHaveLength(0);
    } finally {
      h.decisions.dispose();
      view.unmount();
    }
  });

  test("409 recarrega o item do servidor e avisa que ele mudou", async () => {
    const h = harness([draft()]);
    // Outro dispositivo já aprovou (versão 2); a cópia local ainda é a versão 1.
    h.server.set(A, { ...draft(), state: "approved", version: 2, decidedAt: "2026-12-16T10:04:00.000Z" });
    const view = mountDecisions(h.decisions, { now: () => NOW });
    try {
      button(entry(view.root, `vps:${A}`), "Aprovar").click();
      await waitFor(() => view.root.textContent?.includes("Este item mudou em outro dispositivo") === true);
      expect(h.posts()).toHaveLength(1);
      const reload = h.calls.filter((call) => call.method === "GET").map((call) => call.path);
      expect(reload.some((path) => path.includes("state=resolved") && path.includes("kind=draft"))).toBe(true);
      expect(h.decisions.byId(A)?.version).toBe(2);
      expect(h.decisions.byId(A)?.state).toBe("approved");
      expect(entry(view.root, `vps:${A}`).querySelectorAll(".card-actions button")).toHaveLength(0);
    } finally {
      h.decisions.dispose();
      view.unmount();
    }
  });

  test("filtro por tipo, diff de linhas e textos em en", () => {
    expect(matchesFilter("proposals", "memory_proposal")).toBe(true);
    expect(matchesFilter("proposals", "draft")).toBe(false);
    expect(matchesFilter("keys", "key_request")).toBe(true);
    expect(lineDiff("a\nb\nc", "a\nx\nc")).toEqual([
      { kind: "same", text: "a" },
      { kind: "del", text: "b" },
      { kind: "add", text: "x" },
      { kind: "same", text: "c" },
    ]);

    const h = harness([draft(), memory()]);
    const view = mountDecisions(h.decisions, { now: () => NOW });
    try {
      view.root.querySelector<HTMLButtonElement>('[data-filter="drafts"]')?.click();
      flush();
      expect(entries(view.root).map((el) => el.dataset.decisionKey)).toEqual([`vps:${A}`]);
      view.root.querySelector<HTMLButtonElement>('[data-filter="proposals"]')?.click();
      flush();
      expect(entries(view.root).map((el) => el.dataset.decisionKey)).toEqual([`vps:${B}`]);
      expect(view.root.querySelector('[data-filter="proposals"]')?.getAttribute("aria-pressed")).toBe("true");
    } finally {
      view.unmount();
    }

    const en = mountDecisions(h.decisions, { locale: "en", now: () => NOW });
    try {
      const text = en.root.textContent ?? "";
      for (const expected of ["Decisions", "Waiting for you", "Resolved today", "Open conversation", "Approve"]) {
        expect(text).toContain(expected);
      }
    } finally {
      h.decisions.dispose();
      en.unmount();
    }
  });

  test("na DM, propostas de memória e de instrução viram um cartão compacto que leva a Decisões", () => {
    const h = harness([memory(), memory({ id: C, projectId: "44444444-4444-4444-8444-444444444444" })]);
    const chat = createConversation(BOT_TESS.id, h.api, () => true, {
      status: "ready",
      projectId: PROJECT,
      messages: [],
      runs: [],
    });
    let opened = 0;
    const view = mountDmWithDecisions(chat, h.decisions, () => {
      opened += 1;
    });
    try {
      const cards = view.root.querySelectorAll<HTMLElement>(".dc-dm[data-decision-id]");
      // Só a proposta deste projeto; a do outro projeto fica fora da DM.
      expect(Array.from(cards).map((card) => card.dataset.decisionId)).toEqual([B]);
      expect(cards[0]?.textContent).toContain("Esperando sua decisão em Decisões");
      // Sem estado duplicado: nenhum botão de decidir na DM, só o link.
      expect(cards[0]?.querySelectorAll("button")).toHaveLength(1);
      button(cards[0] as HTMLElement, "Abrir em Decisões").click();
      expect(opened).toBe(1);

      h.decisions.settle(B, "accepted");
      flush();
      expect(view.root.querySelector(".dc-dm")?.textContent).toContain("Aceita");
      expect(view.root.querySelector(".dc-dm")?.textContent).not.toContain("Esperando sua decisão");
    } finally {
      h.decisions.dispose();
      view.unmount();
    }
  });
});
