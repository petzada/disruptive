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
  await settle();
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

test("a DM só lista propostas pendentes da própria conversa e do projeto dela", async () => {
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
  expect(paths).toContain(`/routine-proposals?state=pending&botId=${BOT}`);
  expect(chat.state.proposals.map((p) => p.id)).toEqual([id(5)]);
});
