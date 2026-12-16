import { describe, expect, test } from "bun:test";
import type { BotApprovalCard, ConversationMessage } from "@disruptive/contracts";
import type { BotsApiRequest } from "@disruptive/desktop";
import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const { createBotsApi } = await import("../src/lib/bots/api.ts");
const { createBotApprovalsController } = await import("../src/lib/bots/approvals.ts");
const { createConversation } = await import("../src/lib/bots/conversation.ts");
const { BOT_DEPLOY, BOT_TESS, mountApprovalsPage, mountDmWithApprovals, sampleApproval } = await import(
  "./fixtures/bot-approvals.tsx"
);

const BASE_NOW = Date.parse("2026-12-15T22:50:00.000Z");

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setupHarness(initialCards: BotApprovalCard[] = [sampleApproval()]) {
  const cards = new Map(initialCards.map((card) => [card.id, card]));
  const calls: BotsApiRequest[] = [];
  let online = true;
  let clock = BASE_NOW;
  let nextDecisionResult: (() => Promise<BotApprovalCard>) | undefined;

  const api = createBotsApi(async (request) => {
    calls.push(request);
    if (request.path.endsWith("/dm")) {
      return { status: 200, body: { conversationId: "dm-1", projectId: "22222222-2222-4222-8222-222222222222" } };
    }
    if (request.path.includes("/messages")) {
      const msg: ConversationMessage = {
        id: "msg-1",
        conversationId: "dm-1",
        role: "owner",
        text: "Suba a branch do checkout",
        createdAt: "2026-12-15T22:45:00.000Z",
        runId: "33333333-3333-4333-8333-333333333333",
      };
      return { status: 200, body: { items: [msg], nextCursor: null } };
    }
    if (request.path.startsWith("/runs/")) {
      return {
        status: 200,
        body: {
          id: request.path.slice(6),
          conversationId: "dm-1",
          sessionId: "sess-1",
          state: "waiting",
          lastSeq: 1,
        },
      };
    }
    if (request.method === "GET" && (request.path === "/approvals" || request.path.startsWith("/approvals?"))) {
      return { status: 200, body: { items: Array.from(cards.values()), nextCursor: null } };
    }
    if (request.method === "GET" && request.path.startsWith("/approvals/")) {
      const id = request.path.slice("/approvals/".length);
      const found = cards.get(id);
      if (found === undefined) throw { code: "not_found" };
      return { status: 200, body: found };
    }
    if (request.method === "POST" && request.path.endsWith("/decision")) {
      const id = request.path.slice("/approvals/".length, -"/decision".length);
      if (nextDecisionResult !== undefined) {
        const handler = nextDecisionResult;
        nextDecisionResult = undefined;
        const body = await handler();
        cards.set(body.id, body);
        return { status: 200, body };
      }
      const existing = cards.get(id);
      if (existing === undefined) throw { code: "not_found" };
      const payload = request.body as { version: number; decision: "approve" | "deny"; reason?: string };
      if (payload.version !== existing.version) throw { code: "conflict" };
      const updated: BotApprovalCard = {
        ...existing,
        state: payload.decision === "approve" ? "approved" : "denied",
        version: existing.version + 1,
      };
      cards.set(id, updated);
      return { status: 200, body: updated };
    }
    throw { code: "not_found" };
  });

  const approvals = createBotApprovalsController({
    api,
    online: () => online,
    now: () => clock,
    initialItems: initialCards,
    initialStatus: "ready",
  });

  const chat = createConversation(BOT_TESS.id, api, () => online, {
    status: "ready",
    messages: [
      {
        id: "msg-1",
        conversationId: "dm-1",
        role: "owner",
        text: "Suba a branch do checkout",
        createdAt: "2026-12-15T22:45:00.000Z",
        runId: "33333333-3333-4333-8333-333333333333",
      },
    ],
    runs: [
      {
        id: "33333333-3333-4333-8333-333333333333",
        conversationId: "dm-1",
        sessionId: "sess-1",
        state: "waiting",
        lastSeq: 1,
      },
    ],
  });

  return {
    api,
    approvals,
    chat,
    calls,
    cards,
    setOnline: (value: boolean) => {
      online = value;
    },
    setClock: (ms: number) => {
      clock = ms;
      approvals.tick();
    },
    holdDecision: (fn: () => Promise<BotApprovalCard>) => {
      nextDecisionResult = fn;
    },
    decisionCalls: () => calls.filter((c) => c.method === "POST" && c.path.endsWith("/decision")),
  };
}

function findButton(root: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find((btn) =>
    btn.textContent?.includes(label),
  );
  if (found === undefined) throw new Error(`missing button "${label}"`);
  return found;
}

describe("Cartões de aprovação na DM e na tela de Aprovações (issue #176)", () => {
  test("exibe ação, destino, risco, custo conhecido, origem e escopo sem segredos, e envia motivo opcional", async () => {
    const h = setupHarness();
    const view = mountDmWithApprovals(h.chat, h.approvals);
    try {
      const card = view.root.querySelector<HTMLElement>("[data-bot-approval-id]");
      expect(card).not.toBeNull();
      const text = card?.textContent ?? "";
      expect(text).toContain("git.push");
      expect(text).toContain("origin/feat/checkout-tax");
      expect(text).toContain("Risco médio");
      expect(text).toContain("US$ 0.12");
      expect(text).toContain("Tess · QA");
      expect(text).toContain("22222222");

      const reasonInput = card?.querySelector<HTMLInputElement>("input");
      expect(reasonInput).not.toBeNull();
      if (reasonInput) {
        reasonInput.value = "Branch revisada";
        reasonInput.dispatchEvent(new Event("input", { bubbles: true }));
        flush();
      }

      findButton(view.root, "Negar").click();
      await settle();

      const sent = h.decisionCalls();
      expect(sent).toHaveLength(1);
      expect(sent[0]?.body).toEqual({ version: 1, decision: "deny", reason: "Branch revisada" });
      expect(sent[0]?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);
      expect(card?.dataset.approvalState).toBe("denied");
      expect(card?.querySelectorAll("button")).toHaveLength(0);
    } finally {
      h.approvals.dispose();
      view.unmount();
    }
  });

  test("clique duplo envia uma única requisição e desabilita botões durante o envio", async () => {
    const h = setupHarness();
    const deferred = createDeferred<BotApprovalCard>();
    h.holdDecision(() => deferred.promise);
    const view = mountDmWithApprovals(h.chat, h.approvals);
    try {
      const approveBtn = findButton(view.root, "Aprovar");
      const denyBtn = findButton(view.root, "Negar");

      approveBtn.click();
      flush();
      expect(approveBtn.disabled).toBe(true);
      expect(denyBtn.disabled).toBe(true);
      expect(approveBtn.getAttribute("aria-busy")).toBe("true");

      // Clique duplo + tentativa de negar + Ctrl+Enter durante envio não disparam segunda chamada.
      approveBtn.click();
      denyBtn.click();
      const cardEl = view.root.querySelector<HTMLElement>("[data-bot-approval-id]");
      cardEl?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
      void h.approvals.decide("11111111-1111-4111-8111-111111111111", "approve");
      flush();

      expect(h.decisionCalls()).toHaveLength(1);

      deferred.resolve(sampleApproval({ state: "approved", version: 2 }));
      await settle();
      expect(cardEl?.dataset.approvalState).toBe("approved");
      expect(h.decisionCalls()).toHaveLength(1);
    } finally {
      h.approvals.dispose();
      view.unmount();
    }
  });

  test("conflito 409 recarrega o cartão do servidor e mostra o desfecho real sem ações", async () => {
    const h = setupHarness([sampleApproval({ version: 1 })]);
    // Simula decisão concorrente já persistida no servidor (versão 2, negado em outro dispositivo).
    h.cards.set("11111111-1111-4111-8111-111111111111", sampleApproval({ state: "denied", version: 2 }));
    const view = mountDmWithApprovals(h.chat, h.approvals);
    try {
      findButton(view.root, "Aprovar").click();
      await settle();

      const cardEl = view.root.querySelector<HTMLElement>("[data-bot-approval-id]");
      expect(cardEl?.dataset.approvalState).toBe("denied");
      expect(cardEl?.classList.contains("resolved")).toBe(true);
      expect(cardEl?.querySelectorAll("button")).toHaveLength(0);
      expect(cardEl?.textContent).toContain("Negado");
      expect(cardEl?.textContent).toContain("Decisão atualizada a partir de outro dispositivo.");
      expect(
        h.calls.some((c) => c.method === "GET" && c.path === "/approvals/11111111-1111-4111-8111-111111111111"),
      ).toBe(true);
    } finally {
      h.approvals.dispose();
      view.unmount();
    }
  });

  test("offline não envia decisão, desabilita controles e mostra o estado offline", async () => {
    const h = setupHarness();
    h.setOnline(false);
    const view = mountDmWithApprovals(h.chat, h.approvals);
    try {
      const approveBtn = findButton(view.root, "Aprovar");
      const denyBtn = findButton(view.root, "Negar");
      const input = view.root.querySelector<HTMLInputElement>("[data-bot-approval-id] input");

      expect(approveBtn.disabled).toBe(true);
      expect(denyBtn.disabled).toBe(true);
      expect(input?.disabled).toBe(true);
      expect(view.root.textContent).toContain("Sem conexão com a VPS");

      approveBtn.click();
      const res = await h.approvals.decide("11111111-1111-4111-8111-111111111111", "approve");
      expect(res.ok).toBe(false);
      expect(h.decisionCalls()).toHaveLength(0);
    } finally {
      h.approvals.dispose();
      view.unmount();
    }
  });

  test("expiração remove ações automaticamente e impede envio", async () => {
    const h = setupHarness([sampleApproval({ expiresAt: "2026-12-15T22:55:00.000Z" })]);
    const view = mountDmWithApprovals(h.chat, h.approvals);
    try {
      const cardEl = view.root.querySelector<HTMLElement>("[data-bot-approval-id]");
      expect(cardEl?.dataset.approvalState).toBe("pending");
      expect(cardEl?.querySelectorAll("button")).toHaveLength(2);

      // Avança o relógio além de expiresAt.
      h.setClock(Date.parse("2026-12-15T22:56:00.000Z"));
      flush();

      expect(cardEl?.dataset.approvalState).toBe("expired");
      expect(cardEl?.classList.contains("resolved")).toBe(true);
      expect(cardEl?.querySelectorAll("button")).toHaveLength(0);
      expect(cardEl?.textContent).toContain("Expirado");

      const res = await h.approvals.decide("11111111-1111-4111-8111-111111111111", "approve");
      expect(res.ok).toBe(false);
      expect(h.decisionCalls()).toHaveLength(0);
    } finally {
      h.approvals.dispose();
      view.unmount();
    }
  });

  test("foco por teclado: Ctrl+Enter aprova, preserva foco no cartão resolvido, e J/K navegam na lista", async () => {
    const c1 = sampleApproval({ id: "11111111-1111-4111-8111-111111111111", action: "git.push" });
    const c2 = sampleApproval({
      id: "44444444-4444-4444-8444-444444444444",
      botId: BOT_DEPLOY.id,
      action: "deploy.staging",
    });
    const h = setupHarness([c1, c2]);
    const page = mountApprovalsPage(h.approvals);
    try {
      const cards = Array.from(page.root.querySelectorAll<HTMLElement>("[data-bot-approval-id]"));
      expect(cards).toHaveLength(2);

      // J move o foco para o segundo cartão; K volta para o primeiro.
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
      flush();
      expect(document.activeElement).toBe(cards[1] ?? null);
      expect(cards[1]?.classList.contains("is-focus")).toBe(true);

      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true }));
      flush();
      expect(document.activeElement).toBe(cards[0] ?? null);
    } finally {
      page.unmount();
    }

    // Na DM: foco dentro do cartão antes de aprovar por teclado -> foco preservado no cartão após resolver.
    const dm = mountDmWithApprovals(h.chat, h.approvals);
    try {
      const cardEl = dm.root.querySelector<HTMLElement>(
        '[data-bot-approval-id="11111111-1111-4111-8111-111111111111"]',
      );
      const approveBtn = cardEl?.querySelector<HTMLButtonElement>("button");
      expect(approveBtn).not.toBeNull();
      approveBtn?.focus();
      expect(document.activeElement).toBe(approveBtn ?? null);

      approveBtn?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
      await settle();
      await waitFor(() => document.activeElement === cardEl);

      expect(cardEl?.dataset.approvalState).toBe("approved");
      expect(cardEl?.querySelectorAll("button")).toHaveLength(0);
      expect(document.activeElement).toBe(cardEl);
    } finally {
      h.approvals.dispose();
      dm.unmount();
    }
  });

  test("cartão resolvido permanece no histórico da DM e na aba Resolvidas sem nenhuma ação", () => {
    const resolved = sampleApproval({ state: "approved", version: 2 });
    const h = setupHarness([resolved]);
    const dm = mountDmWithApprovals(h.chat, h.approvals);
    try {
      const cardEl = dm.root.querySelector<HTMLElement>("[data-bot-approval-id]");
      expect(cardEl).not.toBeNull();
      expect(cardEl?.classList.contains("resolved")).toBe(true);
      expect(cardEl?.querySelectorAll("button")).toHaveLength(0);
      expect(cardEl?.querySelectorAll("input")).toHaveLength(0);
      expect(cardEl?.textContent).toContain("Aprovado");
    } finally {
      dm.unmount();
    }

    const page = mountApprovalsPage(h.approvals);
    try {
      expect(page.root.textContent).toContain("Nada esperando você");
      findButton(page.root, "Ver as resolvidas").click();
      flush();
      const cardEl = page.root.querySelector<HTMLElement>("[data-bot-approval-id]");
      expect(cardEl).not.toBeNull();
      expect(cardEl?.querySelectorAll("button")).toHaveLength(0);
    } finally {
      h.approvals.dispose();
      page.unmount();
    }
  });

  test("sincronização em tempo real via evento approval.changed atualiza cartão existente e busca novo", async () => {
    const h = setupHarness([sampleApproval({ state: "pending", version: 1 })]);
    const { cost: _omitCost, ...baseCard } = sampleApproval({
      id: "55555555-5555-4555-8555-555555555555",
      action: "email.send",
      target: "cliente@example.com",
      risk: "high",
    });
    const newCard: BotApprovalCard = baseCard;
    h.cards.set(newCard.id, newCard);

    const view = mountDmWithApprovals(h.chat, h.approvals);
    try {
      // Outro dispositivo aprova o cartão existente.
      h.cards.set("11111111-1111-4111-8111-111111111111", sampleApproval({ state: "approved", version: 2 }));
      h.approvals.applyEvent({
        v: 1,
        eventId: "ev-1",
        seq: 10,
        type: "approval.changed",
        at: "2026-12-15T22:51:00.000Z",
        data: {
          id: "11111111-1111-4111-8111-111111111111",
          runId: "33333333-3333-4333-8333-333333333333",
          state: "approved",
        },
      });
      await settle();

      const first = view.root.querySelector<HTMLElement>(
        '[data-bot-approval-id="11111111-1111-4111-8111-111111111111"]',
      );
      expect(first?.dataset.approvalState).toBe("approved");
      expect(first?.querySelectorAll("button")).toHaveLength(0);

      // Novo pedido chega via evento approval.changed e aparece na DM.
      h.approvals.applyEvent({
        v: 1,
        eventId: "ev-2",
        seq: 11,
        type: "approval.changed",
        at: "2026-12-15T22:52:00.000Z",
        data: {
          id: newCard.id,
          runId: newCard.runId,
          state: "pending",
        },
      });
      await settle();

      const second = view.root.querySelector<HTMLElement>(`[data-bot-approval-id="${newCard.id}"]`);
      expect(second).not.toBeNull();
      expect(second?.textContent).toContain("email.send");
      expect(second?.textContent).toContain("Risco alto");
    } finally {
      h.approvals.dispose();
      view.unmount();
    }
  });

  test("renderiza todos os textos traduzidos em pt-BR e em en", () => {
    const hPt = setupHarness();
    const viewPt = mountApprovalsPage(hPt.approvals, { locale: "pt-BR", onOpenBot: () => {} });
    try {
      const textPt = viewPt.root.textContent ?? "";
      expect(textPt).toContain("Aprovações");
      expect(textPt).toContain("Esperando você");
      expect(textPt).toContain("Resolvidas");
      expect(textPt).toContain("Aprovar");
      expect(textPt).toContain("Negar");
      expect(textPt).toContain("Risco médio");
      expect(textPt).toContain("Abrir conversa");
    } finally {
      hPt.approvals.dispose();
      viewPt.unmount();
    }

    const hEn = setupHarness();
    const viewEn = mountApprovalsPage(hEn.approvals, { locale: "en", onOpenBot: () => {} });
    try {
      const textEn = viewEn.root.textContent ?? "";
      expect(textEn).toContain("Approvals");
      expect(textEn).toContain("Waiting for you");
      expect(textEn).toContain("Resolved");
      expect(textEn).toContain("Approve");
      expect(textEn).toContain("Deny");
      expect(textEn).toContain("Medium risk");
      expect(textEn).toContain("Open conversation");
    } finally {
      hEn.approvals.dispose();
      viewEn.unmount();
    }
  });
});
