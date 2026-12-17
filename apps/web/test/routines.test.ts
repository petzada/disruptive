import { expect, test } from "bun:test";
import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const routines = await import("../src/lib/bots/routines.ts");
const { mountRoutines, mountProposal, mountEditor, BOT, PROJECT, DM } = await import("./fixtures/routines.tsx");

const marker = "sentinel-248-segredo";
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
function routine(n: number, extra: Record<string, unknown> = {}) {
  return {
    id: id(n),
    botId: BOT,
    projectId: PROJECT,
    conversationId: DM,
    name: `Rotina ${n}`,
    prompt: "Resuma o dia",
    triggerKind: "cron",
    triggerConfig: { expression: "0 9 * * 1-5", timezone: "America/Sao_Paulo" },
    preapprovals: [],
    state: "active",
    version: 2,
    updatedAt: "2026-12-15T10:00:00.000Z",
    ...extra,
  };
}
const list = [
  routine(1, { nextRunAt: "2026-12-16T12:00:00.000Z" }),
  routine(2, { lastRunStatus: "failed", lastRunAt: "2026-12-15T12:00:00.000Z" }),
  routine(3, {
    state: "paused",
    triggerKind: "webhook",
    triggerConfig: { hookId: id(9) },
    preapprovals: [{ tool: "git.merge_pr", targetPattern: "org/repo" }],
  }),
];
const proposal = {
  id: id(5),
  botId: BOT,
  projectId: PROJECT,
  conversationId: DM,
  runId: id(6),
  state: "pending",
  version: 1,
  createdAt: "2026-12-15T10:00:00.000Z",
  draft: {
    name: "Revisar PRs",
    prompt: "<b>texto do bot</b>",
    triggerKind: "cron",
    triggerConfig: { expression: "0 9 * * 1-5", timezone: "America/Sao_Paulo" },
    preapprovals: [{ tool: "git.merge_pr", targetPattern: "org/repo" }],
  },
};
function type(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
}
const buttons = (root: ParentNode, label: string) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent?.trim() === label);
const button = (root: ParentNode, label: string) =>
  buttons(root, label)[0] ??
  (() => {
    throw Error(label);
  })();

test("abas filtram, contam e respondem ao teclado", () => {
  const items = list as never[];
  expect(routines.filtered(items, "all")).toHaveLength(3);
  expect(routines.filtered(items, "failed").map((r: { id: string }) => r.id)).toEqual([id(2)]);
  expect(routines.filtered(items, "paused").map((r: { id: string }) => r.id)).toEqual([id(3)]);
  expect(routines.tabKey("all", "ArrowRight")).toBe("failed");
  expect(routines.tabKey("all", "ArrowLeft")).toBe("history");
  expect(routines.tabKey("paused", "Home")).toBe("all");
  expect(routines.tabKey("failed", "End")).toBe("history");
  expect(routines.tabKey("failed", "Enter")).toBeUndefined();
});

test("validação de cron, GitHub e pré-aprovação com alvo exato", () => {
  expect(routines.validCron("0 9 * * 1-5", "America/Sao_Paulo")).toBe(true);
  expect(routines.validCron("*/5 * * * *", "UTC")).toBe(true);
  expect(routines.validCron("* * * * *", "UTC")).toBe(false);
  expect(routines.validCron("0 9 * *", "UTC")).toBe(false);
  expect(routines.validCron("0 9 * * *", "Lua/Base")).toBe(false);
  expect(routines.validCron("0 9 31 2 *", "UTC")).toBe(false);
  const draft = { ...proposal.draft };
  expect(routines.invalid(draft as never)).toBeUndefined();
  expect(routines.invalid({ ...draft, triggerKind: "email" } as never)).toBe("invalid");
  expect(routines.invalid({ ...draft, triggerConfig: { expression: "* * * * *", timezone: "UTC" } } as never)).toBe(
    "badCron",
  );
  expect(
    routines.invalid({ ...draft, triggerKind: "github", triggerConfig: { repo: "Org/*", events: ["push"] } } as never),
  ).toBe("badGithub");
  for (const preapprovals of [
    [{ tool: "git.merge_pr", targetPattern: "org/*" }],
    [{ tool: "git.merge_pr" }],
    [{ tool: "spend.pay", targetPattern: "org/repo" }],
    [{ tool: "email.send", targetPattern: "*@example.com" }],
    [
      { tool: "deploy.trigger", targetPattern: "org/repo" },
      { tool: "deploy.trigger", targetPattern: "org/repo" },
    ],
  ])
    expect(routines.invalid({ ...draft, preapprovals } as never)).toBe("badTarget");
  const hook = list[2] as never;
  expect(routines.hookUrl("https://vps.example.test", hook)).toBe(
    `https://vps.example.test:8443/webhooks/routines/${id(9)}`,
  );
  expect(routines.hookUrl("tauri://localhost", hook)).toBe("");
  expect(routines.hookUrl("http://127.0.0.1:3000", hook)).toBe("");
});

test("editor recusa cron curto e alvo com curinga e deixa claro o que fica pré-aprovado", async () => {
  const saved: unknown[] = [];
  const view = mountEditor((d) => saved.push(d), proposal.draft as never);
  expect(view.root.textContent).toContain("Fazer merge de PR");
  expect(view.root.textContent).toContain("Gastos sempre exigem aprovação");
  const inputs = [...view.root.querySelectorAll<HTMLInputElement>("input")];
  const expression = inputs.find((i) => i.value === "0 9 * * 1-5");
  if (!expression) throw Error("expression");
  type(expression, "* * * * *");
  view.root.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await settle();
  expect(view.root.querySelector("[role=alert]")?.textContent).toContain("5 minutos");
  expect(saved).toHaveLength(0);
  type(expression, "0 9 * * 1-5");
  const target = [...view.root.querySelectorAll<HTMLInputElement>("input")].find((i) => i.value === "org/repo");
  if (!target) throw Error("target");
  type(target, "org/*");
  view.root.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await settle();
  expect(view.root.querySelector("[role=alert]")?.textContent).toContain("curingas");
  expect(saved).toHaveLength(0);
  type(target, "org/repo");
  view.root.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await settle();
  expect(saved).toEqual([
    {
      name: "Revisar PRs",
      prompt: "<b>texto do bot</b>",
      triggerKind: "cron",
      triggerConfig: { expression: "0 9 * * 1-5", timezone: "America/Sao_Paulo" },
      preapprovals: [{ tool: "git.merge_pr", targetPattern: "org/repo" }],
    },
  ]);
  view.unmount();
});

test("tela de rotinas: abas, teclado, pausar, rodar agora e segredo rotacionado nunca exibido", async () => {
  const calls: { method: string; path: string; key?: string | undefined; body?: unknown }[] = [];
  const copied: string[] = [];
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (value: string) => void copied.push(value) },
  });
  const view = mountRoutines(async (req) => {
    calls.push({ method: req.method, path: req.path, key: req.idempotencyKey, body: req.body });
    if (req.method === "GET" && req.path.startsWith("/routines/"))
      return { status: 200, body: { items: [], nextCursor: null } };
    if (req.method === "GET" && req.path === "/routines")
      return { status: 200, body: { items: list, nextCursor: null } };
    if (req.method === "PATCH") {
      const body = req.body as { state: string };
      return { status: 200, body: { ...list[0], state: body.state, version: 3 } };
    }
    if (req.path.endsWith("/run")) return { status: 202, body: { routineRunId: id(7), runId: id(8) } };
    if (req.path.endsWith("/rotate-webhook-secret")) return { status: 200, body: { secret: marker } };
    return { status: 200, body: { items: [], nextCursor: null } };
  });
  await waitFor(() => view.root.querySelectorAll("tbody tr").length === 3);
  const tabs = [...view.root.querySelectorAll<HTMLButtonElement>("[role=tab]")];
  expect(tabs.map((t) => t.textContent)).toEqual(["Todas3", "Falharam1", "Pausadas1", "Histórico"]);
  expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
  tabs[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  await waitFor(() => document.activeElement === tabs[1]);
  expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(tabs[1] ?? null);
  expect([...view.root.querySelectorAll("tbody tr")].map((r) => r.textContent)).toEqual([
    expect.stringContaining("Rotina 2"),
  ]);
  tabs[2]?.click();
  await settle();
  expect(view.root.querySelector("tbody")?.textContent).toContain("Rotina 3");
  expect(view.root.querySelector("tbody")?.textContent).not.toContain("Rotina 1");

  // Rotacionar pede confirmação, devolve o segredo só para a cópia e nunca o põe na tela.
  button(view.root, "Rotina 3").click();
  await settle();
  expect(button(view.root, "Rodar agora").disabled).toBe(true);
  button(view.root, "Copiar URL do webhook").click();
  await settle();
  expect(copied.at(-1)).toContain(`/webhooks/routines/${id(9)}`);
  button(view.root, "Rotacionar segredo").click();
  await settle();
  expect(calls.some((c) => c.path.endsWith("/rotate-webhook-secret"))).toBe(false);
  button(view.root, "Invalidar o segredo atual e gerar outro").click();
  await waitFor(() => buttons(view.root, "Copiar segredo uma única vez").length === 1);
  const rotate = calls.find((c) => c.path === `/routines/${id(3)}/rotate-webhook-secret`);
  expect(rotate?.method).toBe("POST");
  expect(rotate?.key).toMatch(/^[\da-f-]{36}$/);
  expect(document.body.innerHTML).not.toContain(marker);
  button(view.root, "Copiar segredo uma única vez").click();
  await waitFor(() => buttons(view.root, "Copiar segredo uma única vez").length === 0);
  expect(copied.at(-1)).toBe(marker);
  expect(document.body.innerHTML).not.toContain(marker);

  // Pausar envia a versão com chave de idempotência; rodar agora vira POST /run.
  tabs[0]?.click();
  await settle();
  button(view.root, "Rotina 1").click();
  await settle();
  button(view.root, "Rodar agora").click();
  await waitFor(() => view.root.textContent?.includes("Na fila") === true);
  const run = calls.find((c) => c.path === `/routines/${id(1)}/run`);
  expect(run?.method).toBe("POST");
  expect(run?.key).toMatch(/^[\da-f-]{36}$/);
  button(view.root, "Pausar").click();
  await waitFor(() => buttons(view.root, "Retomar").length === 1);
  const patch = calls.find((c) => c.method === "PATCH");
  expect(patch?.path).toBe(`/routines/${id(1)}`);
  expect(patch?.body).toEqual({ state: "paused", version: 2 });
  expect(patch?.key).toMatch(/^[\da-f-]{36}$/);
  view.unmount();
});

const failedRun = {
  id: id(6),
  routineId: id(1),
  triggerSource: "cron",
  status: "failed",
  startedAt: "2026-12-15T12:00:00.000Z",
  errorCode: "runner_timeout",
};
/** Transporte das rotinas: lista, histórico com uma falha e ações aceitas. */
function panelTransport(calls: { method: string; path: string; body?: unknown }[] = []) {
  return async (req: { method: string; path: string; body?: unknown }) => {
    calls.push({ method: req.method, path: req.path, body: req.body });
    if (req.method === "GET" && req.path === "/routines")
      return { status: 200, body: { items: list, nextCursor: null } };
    if (req.method === "GET" && req.path.endsWith("/runs"))
      return { status: 200, body: { items: [failedRun], nextCursor: null } };
    if (req.method === "PATCH") {
      const body = req.body as { state: string };
      return { status: 200, body: { ...list[0], state: body.state, version: 3 } };
    }
    if (req.path.endsWith("/run")) return { status: 202, body: { routineRunId: id(7), runId: id(8) } };
    return { status: 200, body: { items: [], nextCursor: null } };
  };
}
let scope: ParentNode = document;
const panel = () => scope.querySelector<HTMLElement>("#routine-detail");
const row = (n: number) =>
  scope.querySelector<HTMLButtonElement>(`[data-routine="${id(n)}"]`) ??
  (() => {
    throw Error(`row ${n}`);
  })();
const key = (el: Element | null, k: string, shiftKey = false) =>
  el?.dispatchEvent(new KeyboardEvent("keydown", { key: k, shiftKey, bubbles: true, cancelable: true }));

test("painel lateral: abre pelo teclado com foco no título, Esc fecha e devolve o foco ao item da lista", async () => {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const view = mountRoutines(panelTransport(calls));
  scope = view.root;
  await waitFor(() => view.root.querySelectorAll("tbody tr").length === 3);
  expect(panel()).toBeNull();
  const first = row(1);
  first.focus();
  first.click();
  await waitFor(() => document.activeElement?.id === "routine-detail-title");
  const aside = panel();
  expect(aside?.tagName).toBe("ASIDE");
  expect(aside?.getAttribute("aria-labelledby")).toBe("routine-detail-title");
  expect(aside?.getAttribute("aria-modal")).toBeNull();
  expect(document.activeElement?.textContent).toBe("Rotina 1");
  expect(first.getAttribute("aria-expanded")).toBe("true");
  expect(first.getAttribute("aria-controls")).toBe("routine-detail");
  expect(first.closest("tr")?.classList.contains("selected")).toBe(true);
  expect(view.root.querySelector(".rt-layout")?.classList.contains("with-detail")).toBe(true);
  // Quando, instrução, pré-aprovações e as últimas execuções (com o código de erro no Avançado).
  await waitFor(() => aside?.textContent?.includes("runner_timeout") === true);
  expect(calls.some((c) => c.path === `/routines/${id(1)}/runs`)).toBe(true);
  expect(aside?.textContent).toContain("Últimas vezes");
  expect(aside?.textContent).toContain("Falhou");
  expect(aside?.textContent).toContain("Resuma o dia");
  expect(aside?.querySelector(".rt-run .ti.err")).not.toBeNull();

  key(document.activeElement, "Escape");
  await waitFor(() => panel() === null && document.activeElement === row(1));
  expect(row(1).getAttribute("aria-expanded")).toBe("false");

  // O botão de fechar também devolve o foco; Esc com o foco na lista fecha o painel não modal.
  row(2).click();
  await waitFor(() => document.activeElement?.id === "routine-detail-title");
  panel()?.querySelector<HTMLButtonElement>('[aria-label="Fechar detalhes da rotina"]')?.click();
  await waitFor(() => panel() === null && document.activeElement === row(2));
  row(3).click();
  await waitFor(() => panel() !== null);
  row(3).focus();
  key(row(3), "Escape");
  await waitFor(() => panel() === null && document.activeElement === row(3));
  view.unmount();
});

test("painel lateral: rodar agora, pausar e editar continuam funcionando dentro do painel", async () => {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const view = mountRoutines(panelTransport(calls));
  scope = view.root;
  await waitFor(() => view.root.querySelectorAll("tbody tr").length === 3);
  row(1).click();
  await waitFor(() => panel() !== null);
  const aside = panel() as HTMLElement;
  button(aside, "Rodar agora").click();
  await waitFor(() => aside.textContent?.includes("Na fila") === true);
  expect(calls.find((c) => c.path === `/routines/${id(1)}/run`)?.method).toBe("POST");
  button(aside, "Pausar").click();
  await waitFor(() => buttons(aside, "Retomar").length === 1);
  expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ state: "paused", version: 2 });
  expect(panel()).toBe(aside);

  // Editar abre o editor no próprio painel; Cancelar volta ao detalhe com o foco no título.
  button(aside, "Editar").click();
  await waitFor(() => aside.querySelector("form") !== null && document.activeElement?.id === "routine-detail-title");
  expect(aside.textContent).toContain("Editar rotina");
  button(aside, "Cancelar").click();
  await waitFor(() => aside.querySelector("form") === null);
  expect(buttons(aside, "Retomar")).toHaveLength(1);
  view.unmount();

  // Criar abre o painel vazio; Esc fecha e o foco volta a "Criar rotina".
  const other = mountRoutines(panelTransport());
  scope = other.root;
  await waitFor(() => other.root.querySelectorAll("tbody tr").length === 3);
  const create = button(other.root, "Criar rotina");
  await waitFor(() => !create.disabled);
  create.focus();
  create.click();
  await waitFor(() => document.activeElement?.id === "routine-detail-title");
  expect(document.activeElement?.textContent).toBe("Nova rotina");
  expect(panel()?.querySelector("select")).not.toBeNull();
  key(document.activeElement, "Escape");
  await waitFor(() => panel() === null && document.activeElement === create);
  other.unmount();
});

test("painel lateral no modo simples esconde webhook, troca de segredo e códigos de erro", async () => {
  const view = mountRoutines(panelTransport(), "simple");
  scope = view.root;
  await waitFor(() => view.root.querySelectorAll("tbody tr").length === 3);
  row(3).click();
  await waitFor(() => panel()?.textContent?.includes("Falhou") === true);
  const aside = panel() as HTMLElement;
  expect(buttons(aside, "Copiar URL do webhook")).toHaveLength(0);
  expect(buttons(aside, "Rotacionar segredo")).toHaveLength(0);
  expect([...aside.querySelectorAll(".rt-sec-title")].map((el) => el.textContent)).not.toContain("Webhook");
  expect(aside.textContent).not.toContain("runner_timeout");
  expect(aside.textContent).not.toContain("git.merge_pr");
  expect(aside.textContent).toContain("Fazer merge de PR somente em org/repo");
  expect(aside.textContent).toContain("modo Avançado");
  // No Avançado o webhook volta, na mesma rotina.
  view.uiMode.setMode("advanced");
  await waitFor(() => buttons(aside, "Copiar URL do webhook").length === 1);
  expect(buttons(aside, "Rotacionar segredo")).toHaveLength(1);
  view.unmount();
});

test("painel em tela estreita vira folha modal e prende o foco", async () => {
  const original = globalThis.matchMedia;
  globalThis.matchMedia = ((query: string) => ({
    matches: query === "(max-width: 900px)",
    media: query,
    addEventListener() {},
    removeEventListener() {},
  })) as never;
  try {
    const view = mountRoutines(panelTransport());
    scope = view.root;
    await waitFor(() => view.root.querySelectorAll("tbody tr").length === 3);
    row(1).click();
    await waitFor(() => document.activeElement?.id === "routine-detail-title");
    const sheet = panel() as HTMLElement;
    expect(sheet.getAttribute("role")).toBe("dialog");
    expect(sheet.getAttribute("aria-modal")).toBe("true");
    expect(sheet.classList.contains("is-sheet")).toBe(true);
    const focusable = [...sheet.querySelectorAll<HTMLElement>("button:not([disabled])")];
    const first = focusable[0],
      last = focusable.at(-1);
    if (!first || !last) throw Error("focusable");
    // O Tab do último controle volta ao primeiro, e o Shift+Tab do primeiro vai ao último.
    last.focus();
    key(last, "Tab");
    expect(document.activeElement).toBe(first);
    key(first, "Tab", true);
    expect(document.activeElement).toBe(last);
    key(last, "Escape");
    await waitFor(() => panel() === null && document.activeElement === row(1));
    view.unmount();
  } finally {
    globalThis.matchMedia = original;
  }
});

test("cartão de proposta: recusa ou aceita com versão, repete a mesma chave e mostra o prompt como texto", async () => {
  const calls: { path: string; key?: string | undefined; body?: unknown }[] = [];
  let fail = true;
  const view = mountProposal(proposal as never, async (req) => {
    calls.push({ path: req.path, key: req.idempotencyKey, body: req.body });
    if (fail) {
      fail = false;
      throw { code: "unavailable" };
    }
    return {
      status: 200,
      body: { ...proposal, state: "accepted", version: 2, routineId: id(1), routine: list[0] },
    };
  });
  expect(view.root.querySelector("b b")).toBeNull();
  expect(view.root.textContent).toContain("<b>texto do bot</b>");
  expect(view.root.textContent).toContain("Fazer merge de PR somente em org/repo");
  expect(view.root.textContent).toContain("Nada é agendado até você aceitar");
  button(view.root, "Aceitar e ativar").click();
  await waitFor(() => view.root.querySelector("[role=alert]") !== null);
  button(view.root, "Aceitar e ativar").click();
  await waitFor(() => view.root.textContent?.includes("Rotina ativada") === true);
  expect(calls).toHaveLength(2);
  expect(calls[0]?.path).toBe(`/routine-proposals/${id(5)}/decision`);
  expect(calls[0]?.body).toEqual({ version: 1, decision: "accept" });
  expect(calls[1]?.key).toBe(calls[0]?.key ?? "");
  expect(buttons(view.root, "Aceitar e ativar")).toHaveLength(0);
  view.unmount();

  const rejected: { key?: string | undefined; body?: unknown }[] = [];
  const other = mountProposal(proposal as never, async (req) => {
    rejected.push({ key: req.idempotencyKey, body: req.body });
    return { status: 200, body: { ...proposal, state: "rejected", version: 2 } };
  });
  button(other.root, "Recusar").click();
  await waitFor(() => other.root.textContent?.includes("Proposta recusada") === true);
  expect(rejected).toEqual([
    { key: expect.stringMatching(/^[\da-f-]{36}$/), body: { version: 1, decision: "reject" } },
  ]);
  other.unmount();
});

test("cartão de proposta: editar antes de aceitar manda só os overrides permitidos", async () => {
  const bodies: unknown[] = [];
  const view = mountProposal(proposal as never, async (req) => {
    bodies.push(req.body);
    return {
      status: 200,
      body: { ...proposal, state: "accepted", version: 2, routineId: id(1), routine: list[0] },
    };
  });
  button(view.root, "Editar").click();
  await settle();
  const name = [...view.root.querySelectorAll<HTMLInputElement>("input")].find((i) => i.value === "Revisar PRs");
  if (!name) throw Error("name");
  type(name, "Revisar PRs abertos");
  view.root.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await waitFor(() => view.root.textContent?.includes("Rotina ativada") === true);
  expect(bodies).toEqual([
    {
      version: 1,
      decision: "accept",
      overrides: {
        name: "Revisar PRs abertos",
        prompt: "<b>texto do bot</b>",
        triggerConfig: { expression: "0 9 * * 1-5", timezone: "America/Sao_Paulo" },
        preapprovals: [{ tool: "git.merge_pr", targetPattern: "org/repo" }],
      },
    },
  ]);
  view.unmount();
});

test("a DM lista as propostas da própria conversa e do projeto dela, pendentes e decididas (#362)", async () => {
  const { createBotsApi } = await import("../src/lib/bots/api.ts");
  const { createInbox } = await import("../src/lib/bots/conversation.ts");
  const paths: string[] = [];
  const api = createBotsApi(async (req) => {
    paths.push(req.path);
    if (req.path.endsWith("/dm")) return { status: 200, body: { conversationId: DM, projectId: PROJECT } };
    if (req.path.startsWith("/routine-proposals"))
      return {
        status: 200,
        body: {
          items: [
            proposal,
            { ...proposal, id: id(7), conversationId: id(8) },
            { ...proposal, id: id(8), projectId: id(9) },
            { ...proposal, id: id(9), state: "accepted", version: 2 },
          ],
          nextCursor: null,
        },
      };
    return { status: 200, body: { items: [], nextCursor: null } };
  });
  const chat = createInbox(
    api,
    () => true,
    () => {},
  ).open(BOT);
  await waitFor(() => chat.state.status === "ready" && chat.state.proposals.length > 0);
  expect(paths).toContain(`/routine-proposals?botId=${BOT}&projectId=${PROJECT}`);
  expect(chat.state.proposals.map((p) => p.id).sort()).toEqual([id(5), id(9)].sort());
});
