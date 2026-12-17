import { describe, expect, test } from "bun:test";
import type { DecisionItem, RoutineProposal } from "@disruptive/contracts";
import type { BotsApiRequest } from "@disruptive/desktop";
import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const { createBotsApi } = await import("../src/lib/bots/api.ts");
const { createConversation, createInbox } = await import("../src/lib/bots/conversation.ts");
const { createDecisionsController } = await import("../src/lib/bots/decisions.ts");
const { BOT_TESS } = await import("./fixtures/bots-form.tsx");
const { mountDmWithDecisions } = await import("./fixtures/decisions.tsx");

type Memory = Extract<DecisionItem, { kind: "memory_proposal" }>;
type Draft = Extract<DecisionItem, { kind: "draft" }>;
type Instruction = Extract<DecisionItem, { kind: "instruction_proposal" }>;

const PROJECT = "22222222-2222-4222-8222-222222222222";
const CONVERSATION = "33333333-3333-4333-8333-333333333333";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const R = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const RUN = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const NOW = Date.parse("2026-12-16T10:05:00.000Z");

const common = {
  botId: BOT_TESS.id,
  projectId: PROJECT,
  conversationId: CONVERSATION,
  version: 1,
  createdAt: "2026-12-16T10:00:00.000Z",
  external: false,
};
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
const instruction = (over: Partial<Instruction> = {}): Instruction => ({
  ...common,
  id: C,
  kind: "instruction_proposal",
  state: "pending",
  before: "Responda curto.",
  after: "Responda curto e cite o arquivo.",
  ...over,
});
const routineProposal = (over: Partial<RoutineProposal> = {}): RoutineProposal => ({
  id: R,
  botId: BOT_TESS.id,
  projectId: PROJECT,
  conversationId: CONVERSATION,
  runId: RUN,
  state: "pending",
  version: 1,
  createdAt: "2026-12-16T10:00:00.000Z",
  draft: {
    name: "Revisar PRs",
    prompt: "Revise as PRs abertas",
    triggerKind: "cron",
    triggerConfig: { expression: "0 9 * * 1-5", timezone: "America/Sao_Paulo" },
    preapprovals: [],
  },
  ...over,
});

const frame = (type: string, data: Record<string, unknown>, seq = 1) => ({
  v: 1,
  eventId: `ev-${seq}`,
  seq,
  type,
  at: "2026-12-16T10:06:00.000Z",
  data,
});

function harness(items: DecisionItem[]) {
  const calls: BotsApiRequest[] = [];
  const api = createBotsApi(async (request) => {
    calls.push(request);
    if (request.method === "POST" && request.path === `/routine-proposals/${R}/decision`) {
      const body = request.body as { decision: string };
      return {
        status: 200,
        body: { ...routineProposal(), state: body.decision === "accept" ? "accepted" : "rejected", version: 2 },
      };
    }
    if (request.method === "GET" && request.path.startsWith("/decisions?")) {
      const byKind = {
        approval: 0,
        key_request: 0,
        instruction_proposal: 0,
        routine_proposal: 0,
        memory_proposal: 0,
        draft: 0,
      };
      return { status: 200, body: { items: [], counts: { pending: 0, byKind }, nextCursor: null } };
    }
    throw { code: "not_found" };
  });
  const decisions = createDecisionsController({
    api: api.decisions,
    online: () => true,
    now: () => NOW,
    initialItems: items,
    refreshDelayMs: 60_000,
  });
  const chat = createConversation(BOT_TESS.id, api, () => true, {
    status: "ready",
    projectId: PROJECT,
    messages: [],
    runs: [],
  });
  return { api, calls, decisions, chat };
}

const card = (root: HTMLElement, id: string) => {
  const found = root.querySelector<HTMLElement>(`[data-decision-id="${id}"]`);
  if (found === null) throw new Error(`missing card ${id}`);
  return found;
};

describe("Cards decididos na DM ficam compactos (#359)", () => {
  test("decidido em Decisões: o evento decision.changed troca o cartão por uma linha sem ação", () => {
    const h = harness([memory()]);
    const view = mountDmWithDecisions(h.chat, h.decisions, () => {});
    try {
      const el = card(view.root, B);
      expect(el.dataset.decisionState).toBe("pending");
      expect(el.querySelectorAll("button")).toHaveLength(1);
      expect(el.querySelector("details.decided")).toBeNull();

      h.decisions.applyEvent(
        frame("decision.changed", { kind: "memory_proposal", id: B, state: "accepted", pendingCount: 0 }),
      );
      flush();

      const after = card(view.root, B);
      // O mesmo elemento: a troca acontece dentro do cartão, sem recarregar a DM.
      expect(after).toBe(el);
      expect(after.dataset.decisionState).toBe("accepted");
      expect(after.classList.contains("resolved")).toBe(true);
      expect(after.classList.contains("done")).toBe(true);
      expect(after.querySelectorAll("button")).toHaveLength(0);
      expect(after.textContent).not.toContain("Abrir em Decisões");
      expect(after.textContent).not.toContain("Esperando sua decisão");
      const summary = after.querySelector<HTMLElement>("details.decided > summary");
      expect(summary?.textContent).toContain("Proposta de memória");
      expect(summary?.textContent).toContain("O deploy de sexta precisa de aprovação.");
      expect(summary?.textContent).toContain("Aceita");
    } finally {
      h.decisions.dispose();
      view.unmount();
    }
  });

  test("estados decididos de memória, rascunho e instrução: linha com estado, tipo e resumo; o conteúdo abre", () => {
    const h = harness([
      memory({ state: "rejected", decidedAt: "2026-12-16T10:04:00.000Z" }),
      draft({ state: "discarded" }),
      instruction({ state: "obsolete" }),
    ]);
    const view = mountDmWithDecisions(h.chat, h.decisions, () => {});
    try {
      const rejected = card(view.root, B);
      expect(rejected.dataset.decisionState).toBe("rejected");
      expect(rejected.classList.contains("done")).toBe(false);
      expect(rejected.querySelector("summary")?.textContent).toMatch(/Recusada às \d/);

      const discarded = card(view.root, A);
      expect(discarded.querySelector("summary")?.textContent).toContain("Rascunho");
      expect(discarded.querySelector("summary")?.textContent).toContain("cliente@example.com · Pedido 42");
      expect(discarded.querySelector("summary")?.textContent).toContain("Descartado");

      const obsolete = card(view.root, C);
      expect(obsolete.querySelector("summary")?.textContent).toContain("Proposta de instrução");
      expect(obsolete.querySelector("summary")?.textContent).toContain("Obsoleta");

      for (const el of [rejected, discarded, obsolete]) {
        expect(el.querySelectorAll("button, input, textarea")).toHaveLength(0);
      }

      // O conteúdo fica atrás da linha, num <details> nativo (Enter ou Espaço no resumo).
      const details = discarded.querySelector<HTMLDetailsElement>("details.decided");
      expect(details?.open).toBe(false);
      if (details) details.open = true;
      flush();
      expect(discarded.querySelector(".decided-body")?.textContent).toContain("Olá, seu pedido saiu hoje.");
      expect(obsolete.querySelector(".decided-body")?.textContent).toContain("Responda curto e cite o arquivo.");
    } finally {
      h.decisions.dispose();
      view.unmount();
    }
  });

  test("foco por teclado: o cartão que encolhe pelo evento fica com o foco", async () => {
    const h = harness([memory()]);
    const view = mountDmWithDecisions(h.chat, h.decisions, () => {});
    try {
      const el = card(view.root, B);
      const open = el.querySelector<HTMLButtonElement>("button");
      open?.focus();
      expect(document.activeElement).toBe(open ?? null);

      h.decisions.applyEvent(
        frame("decision.changed", { kind: "memory_proposal", id: B, state: "rejected", pendingCount: 0 }),
      );
      flush();
      await waitFor(() => card(view.root, B).dataset.decisionState === "rejected" && document.activeElement === el);
      expect(el.querySelectorAll("button")).toHaveLength(0);
    } finally {
      h.decisions.dispose();
      view.unmount();
    }
  });

  test("o foco fora do cartão não é roubado quando ele encolhe", async () => {
    const h = harness([memory()]);
    const view = mountDmWithDecisions(h.chat, h.decisions, () => {});
    try {
      const composer = view.root.querySelector<HTMLTextAreaElement>("textarea");
      composer?.focus();
      h.decisions.applyEvent(
        frame("decision.changed", { kind: "memory_proposal", id: B, state: "accepted", pendingCount: 0 }),
      );
      flush();
      await waitFor(() => card(view.root, B).dataset.decisionState === "accepted");
      await settle();
      expect(document.activeElement).toBe(composer ?? null);
    } finally {
      h.decisions.dispose();
      view.unmount();
    }
  });

  test("proposta de rotina: decidida em Decisões, o evento encolhe o cartão da DM", () => {
    const h = harness([]);
    const inbox = createInbox(
      h.api,
      () => true,
      () => {},
    );
    const chat = createConversation(BOT_TESS.id, h.api, () => true, {
      status: "ready",
      projectId: PROJECT,
      messages: [],
      runs: [],
      proposals: [routineProposal()],
    });
    const view = mountDmWithDecisions(chat, h.decisions, () => {}, inbox);
    try {
      const el = view.root.querySelector<HTMLElement>(`[data-routine-proposal-id="${R}"]`);
      expect(el?.dataset.proposalState).toBe("pending");
      expect(el?.querySelectorAll("button").length).toBeGreaterThan(0);

      chat.apply(
        frame("decision.changed", { kind: "routine_proposal", id: R, state: "accepted", pendingCount: 0 }) as never,
      );
      flush();

      const after = view.root.querySelector<HTMLElement>(`[data-routine-proposal-id="${R}"]`);
      expect(after).toBe(el);
      expect(after?.dataset.proposalState).toBe("accepted");
      expect(after?.classList.contains("resolved")).toBe(true);
      expect(after?.querySelectorAll("button")).toHaveLength(0);
      const summary = after?.querySelector("summary")?.textContent ?? "";
      expect(summary).toContain("Proposta de rotina");
      expect(summary).toContain("Revisar PRs");
      expect(summary).toContain("Rotina ativada");
    } finally {
      h.decisions.dispose();
      view.unmount();
    }
  });

  test("proposta de rotina: recusada na própria DM, encolhe e o foco fica no cartão", async () => {
    const h = harness([]);
    const inbox = createInbox(
      h.api,
      () => true,
      () => {},
    );
    const chat = createConversation(BOT_TESS.id, h.api, () => true, {
      status: "ready",
      projectId: PROJECT,
      messages: [],
      runs: [],
      proposals: [routineProposal()],
    });
    const view = mountDmWithDecisions(chat, h.decisions, () => {}, inbox);
    try {
      const el = view.root.querySelector<HTMLElement>(`[data-routine-proposal-id="${R}"]`);
      const reject = Array.from(el?.querySelectorAll<HTMLButtonElement>("button") ?? []).find(
        (button) => button.textContent?.trim() === "Recusar",
      );
      if (reject === undefined) throw new Error("missing Recusar");
      reject.focus();
      reject.click();
      await waitFor(() => el?.dataset.proposalState === "rejected" && document.activeElement === el);
      expect(el?.querySelectorAll("button")).toHaveLength(0);
      expect(el?.querySelector("summary")?.textContent).toContain("Proposta recusada");
      expect(h.calls.filter((call) => call.method === "POST")).toHaveLength(1);
    } finally {
      h.decisions.dispose();
      view.unmount();
    }
  });
});
