// "Entrar no Claude" do bot (#350): painel, cliente da API e a falha `login_required` na DM.
import { expect, test } from "bun:test";
import type { ConversationMessage } from "@disruptive/contracts";
import type { BotsApiRequest } from "@disruptive/desktop";
import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const { createBotsApi } = await import("../src/lib/bots/api.ts");
const { createInbox } = await import("../src/lib/bots/conversation.ts");
const { mountDm, mountPanel } = await import("./fixtures/claude-login.tsx");
const { BOT_TESS } = await import("./fixtures/bots-form.tsx");

const URL_OK = "https://claude.ai/oauth/authorize?code=true&state=abc";
const CODE = "codigo-de-teste#estado";

type Reply = { status: number; body: unknown } | { error: string };

function fakeApi(replies: Reply[], status = "absent") {
  const calls: BotsApiRequest[] = [];
  const api = createBotsApi(async (request) => {
    if (request.path === "/connections/claude/check")
      return { status: 200, body: { provider: "claude", state: status, checkedAt: "2026-12-17T00:00:00Z" } };
    calls.push(request);
    const reply = replies.shift();
    if (reply === undefined) throw { code: "unavailable" };
    if ("error" in reply) throw { code: reply.error };
    return reply;
  });
  return { api, calls };
}

function type(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
}

const button = (root: HTMLElement, label: string) =>
  Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes(label));

test("painel: bot já logado aparece como logado", async () => {
  const { api } = fakeApi([], "ok");
  const view = mountPanel(api.claudeLogin);
  try {
    await waitFor(() => view.root.querySelector(".claude-login-status.ok") !== null);
    expect(view.root.textContent).toContain("está logado");
  } finally {
    view.unmount();
  }
});

test("cliente: rotas do login e URL conferida de novo", async () => {
  const { api, calls } = fakeApi([
    { status: 200, body: { state: "awaiting_code", url: URL_OK } },
    { status: 200, body: { state: "ok" } },
    { status: 200, body: { state: "awaiting_code", url: "https://evil.test/oauth" } },
  ]);
  const login = api.claudeLogin;
  if (!login) throw new Error("sem cliente");
  expect(await login.start(BOT_TESS.id)).toEqual({ state: "awaiting_code", url: URL_OK });
  expect(await login.submit(BOT_TESS.id, `  ${CODE} `)).toEqual({ state: "ok" });
  await expect(login.start(BOT_TESS.id)).rejects.toEqual({ code: "protocol" });
  expect(calls.slice(0, 2)).toEqual([
    { method: "POST", path: `/bots/${BOT_TESS.id}/login`, body: {} },
    { method: "POST", path: `/bots/${BOT_TESS.id}/login/code`, body: { code: CODE } },
  ]);
});

test("painel: Entrar no Claude mostra o link da Anthropic, envia o código e confirma", async () => {
  const { api, calls } = fakeApi([
    { status: 200, body: { state: "awaiting_code", url: URL_OK } },
    { status: 200, body: { state: "ok" } },
  ]);
  let signedIn = 0;
  const view = mountPanel(api.claudeLogin, () => signedIn++);
  try {
    expect(view.root.querySelector("h3")?.textContent).toContain("Conta do Claude");
    await waitFor(
      () => view.root.querySelector(".claude-login-status")?.textContent?.includes("não está logado") === true,
    );
    button(view.root, "Entrar no Claude")?.click();
    await waitFor(() => view.root.querySelector("a[href]") !== null);
    const link = view.root.querySelector<HTMLAnchorElement>("a[href]");
    expect(link?.getAttribute("href")).toBe(URL_OK);
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toContain("noopener");
    expect(view.root.querySelector("code")?.textContent).toBe(URL_OK);
    const input = view.root.querySelector<HTMLInputElement>("input");
    if (!input) throw new Error("sem campo");
    // O campo tem rótulo acessível.
    expect(view.root.querySelector(`label[for="${input.id}"]`)?.textContent).toContain("Código de autorização");
    type(input, "curto");
    button(view.root, "Confirmar código")?.click();
    await settle();
    expect(view.root.querySelector('[role="alert"]')?.textContent).toContain("código inteiro");
    expect(calls).toHaveLength(1);
    type(input, CODE);
    input.form?.requestSubmit();
    await waitFor(() => view.root.textContent?.includes("entrou no Claude") === true);
    expect(signedIn).toBe(1);
    expect(view.root.querySelector(".claude-login-status")).toBeNull();
    expect(calls[1]?.body).toEqual({ code: CODE });
    // O código não fica na tela depois do envio.
    expect(view.root.innerHTML).not.toContain(CODE);
  } finally {
    view.unmount();
  }
});

test("painel: código recusado pede outro link; container fora e login em andamento têm aviso próprio", async () => {
  const { api } = fakeApi([
    { status: 200, body: { state: "awaiting_code", url: URL_OK } },
    { status: 200, body: { state: "failed" } },
    { error: "unavailable" },
    { error: "conflict" },
  ]);
  const view = mountPanel(api.claudeLogin);
  try {
    button(view.root, "Entrar no Claude")?.click();
    await waitFor(() => view.root.querySelector("input") !== null);
    const input = view.root.querySelector<HTMLInputElement>("input");
    if (!input) throw new Error("sem campo");
    type(input, CODE);
    input.form?.requestSubmit();
    await waitFor(() => view.root.querySelector('[role="alert"]') !== null);
    expect(view.root.querySelector('[role="alert"]')?.textContent).toContain("não foi aceito");
    expect(view.root.querySelector("input")).toBeNull();
    button(view.root, "Entrar no Claude")?.click();
    await waitFor(() => view.root.querySelector('[role="alert"]')?.textContent?.includes("container") === true);
    button(view.root, "Entrar no Claude")?.click();
    await waitFor(() => view.root.querySelector('[role="alert"]')?.textContent?.includes("em andamento") === true);
  } finally {
    view.unmount();
  }
});

test("DM: turno com login_required mostra Entrar no Claude, e outras falhas continuam genéricas", async () => {
  const at = "2026-12-03T14:30:00Z";
  const message = (id: string, runId: string): ConversationMessage => ({
    id,
    conversationId: "dm",
    runId,
    createdAt: at,
    text: id,
    role: "owner",
  });
  const history = [message("one", "a"), message("two", "b")];
  const api = createBotsApi(async (request) => {
    const path = request.path;
    if (path.endsWith("/dm")) return { status: 200, body: { conversationId: "dm", projectId: "personal" } };
    if (path.endsWith("/suggestions")) return { status: 200, body: { items: [], nextCursor: null } };
    if (path.startsWith("/routine-proposals")) return { status: 200, body: { items: [], nextCursor: null } };
    if (path.includes("/messages?")) return { status: 200, body: { items: history, nextCursor: null } };
    if (path === "/runs/a")
      return {
        status: 200,
        body: {
          id: "a",
          sessionId: "s-a",
          conversationId: "dm",
          state: "failed",
          lastSeq: 1,
          failure: "login_required",
        },
      };
    if (path === "/runs/b")
      return { status: 200, body: { id: "b", sessionId: "s-b", conversationId: "dm", state: "running", lastSeq: 1 } };
    if (path.endsWith("/login")) return { status: 200, body: { state: "awaiting_code", url: URL_OK } };
    throw { code: "not_found" };
  });
  const inbox = createInbox(
    api,
    () => true,
    () => {},
  );
  const chat = inbox.open("bot");
  await settle();
  const view = mountDm(inbox, chat);
  try {
    await waitFor(() => view.root.textContent?.includes("precisa entrar no Claude") === true);
    expect(view.root.textContent).not.toContain("O turno falhou.");
    // Falha genérica pelo evento: sem `failure`, o aviso continua o de antes.
    inbox.receive({
      v: 1,
      seq: 5,
      eventId: "5",
      at,
      type: "run.changed",
      data: { conversationId: "dm", runId: "b", sessionId: "s-b", state: "failed", failure: "outra" },
    });
    await settle();
    expect(view.root.textContent).toContain("O turno falhou.");
    expect(view.root.querySelectorAll(".claude-login")).toHaveLength(1);
    button(view.root, "Entrar no Claude")?.click();
    await waitFor(() => view.root.querySelector(`a[href="${URL_OK}"]`) !== null);
  } finally {
    view.unmount();
  }
});
