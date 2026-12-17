import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const lib = await import("../src/lib/bots/connectors.ts");
const grants = await import("../src/lib/bots/grants.ts");
const { BOT_TESS, BOT_DEPLOY } = await import("./fixtures/bots-form.tsx");
const { PROJECT_ID, cid, connector, connectorServer, mountBotPermissions, mountConnectors, tid, tool } = await import(
  "./fixtures/connectors.tsx"
);

/** Conteúdo hostil vindo do servidor MCP: tem que aparecer como texto, nunca virar elemento. */
const HOSTILE = '<img src=x onerror="window.__pwned = true"><script>window.__pwned = true</script>';

const buttons = (root: ParentNode, label: string) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent?.trim() === label);
const button = (root: ParentNode, label: string) => {
  const found = buttons(root, label)[0];
  if (found === undefined) throw new Error(`botão: ${label}`);
  return found;
};
function type(field: HTMLInputElement, value: string) {
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}
const press = (el: HTMLElement, key: string) => el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.innerHTML = "";
  delete (globalThis as { __pwned?: boolean }).__pwned;
});

describe("regras puras", () => {
  test("estado mostrado, URL aceita, nome sugerido e código de erro", () => {
    expect(lib.connectorView("pending_auth")).toBe("connecting");
    expect(lib.connectorView("expired")).toBe("expired");
    expect(lib.needsAuthorization({ authKind: "oauth", state: "expired" })).toBe(true);
    expect(lib.needsAuthorization({ authKind: "api_key", state: "expired" })).toBe(false);
    expect(lib.canSync({ state: "error" })).toBe(true);
    expect(lib.canSync({ state: "pending_auth" })).toBe(false);

    expect(lib.normalizeConnectorUrl(" https://mcp.linear.app/sse ")).toBe("https://mcp.linear.app/sse");
    expect(lib.normalizeConnectorUrl("http://mcp.linear.app")).toBeUndefined();
    expect(lib.normalizeConnectorUrl("https://user:pw@mcp.linear.app")).toBeUndefined();
    expect(lib.normalizeConnectorUrl("https://mcp.linear.app/#x")).toBeUndefined();
    expect(lib.normalizeConnectorUrl("javascript:alert(1)")).toBeUndefined();
    expect(lib.suggestConnectorName("https://mcp.linear.app/sse")).toBe("Linear");
    expect(lib.validConnectorName("  ")).toBe(false);
    expect(lib.validConnectorName("x".repeat(61))).toBe(false);

    expect(lib.safeAuthorizeUrl("https://auth.example/a?x=1")).toBe("https://auth.example/a?x=1");
    expect(lib.safeAuthorizeUrl("javascript:alert(1)")).toBeUndefined();
    expect(lib.safeAuthorizeUrl("http://auth.example")).toBeUndefined();

    expect(lib.connectorErrorCode("oauth_denied")).toBe("oauth_denied");
    expect(lib.connectorErrorCode("<b>texto do provedor</b>")).toBe("unknown");
    expect(lib.connectorErrorCode(undefined)).toBeUndefined();
    expect(lib.toolHints({ readOnlyHint: true, destructiveHint: "sim" })).toEqual(["readOnly"]);

    const sorted = lib.sortConnectors([
      connector(1, "Beta"),
      connector(2, "Alfa", { state: "disabled" }),
      connector(3, "Gama", { state: "expired" }),
    ]);
    expect(sorted.map((item) => item.name)).toEqual(["Gama", "Beta", "Alfa"]);

    expect(
      lib.connectorEvent({ type: "connector.changed", data: { connectorId: "c", projectId: "p", state: "ok" } }),
    ).toEqual({ type: "connector.changed", data: { connectorId: "c", projectId: "p", state: "ok" } });
    expect(
      lib.connectorEvent({ type: "connector.changed", data: { connectorId: "c", projectId: "p", state: "x" } }),
    ).toBeUndefined();
    expect(lib.connectorEvent({ type: "message.created", data: {} })).toBeUndefined();
    expect(lib.connectorEvent({ type: "resync.required" })).toEqual({ type: "resync" });
  });

  test("regras de concessão: liga o conector, bloqueia ferramenta e mantém as outras regras", () => {
    const base = ["tool:git.open_pr", "ade:suggest"];
    const on = grants.withConnectorGrant(base, "linear", true);
    expect(on).toEqual(["ade:suggest", "mcp:linear", "tool:git.open_pr"]);
    expect(grants.hasConnectorGrant(on, "linear")).toBe(true);
    const denied = grants.withToolDenied(on, "mcp.linear.delete_issue", true);
    expect(grants.isToolDenied(denied, "mcp.linear.delete_issue")).toBe(true);
    expect(grants.withToolDenied(denied, "mcp.linear.delete_issue", false)).toEqual(on);
    expect(grants.withConnectorGrant(denied, "linear", false)).toEqual([
      "ade:suggest",
      "deny:mcp.linear.delete_issue",
      "tool:git.open_pr",
    ]);
    // Idempotente: ligar duas vezes não repete a regra.
    expect(grants.withConnectorGrant(on, "linear", true)).toEqual(on);
  });
});

describe("tela de Conectores", () => {
  test("estados principais, quem usa, teclado nas linhas e Esc fechando o detalhe", async () => {
    const server = connectorServer({
      connectors: [
        connector(1, "Linear", { toolCount: 24 }),
        connector(2, "Sentry", { state: "expired", toolCount: 11 }),
        connector(3, "Figma", { state: "pending_auth", toolCount: 0 }),
        connector(4, "Banco", { state: "error", authKind: "api_key", errorCode: "unreachable", toolCount: 3 }),
        connector(5, "Notion", { state: "disabled", toolCount: 4 }),
      ],
      grants: { [`${BOT_TESS.id}:${PROJECT_ID}`]: { rules: ["mcp:linear", "mcp:sentry"], version: 2 } },
    });
    const view = mountConnectors(server.transport);
    unmount = view.unmount;
    await waitFor(() => view.root.querySelectorAll(".cn-name").length === 5);

    // Ordem: vencido, erro, conectando, conectado, desligado.
    const names = () => [...view.root.querySelectorAll(".cn-name-title")].map((n) => n.textContent);
    expect(names()).toEqual(["Sentry", "Banco", "Figma", "Linear", "Notion"]);
    const states = [...view.root.querySelectorAll<HTMLElement>(".cn-table .cn-state")].map((n) => n.dataset.state);
    expect(states).toEqual(["expired", "error", "connecting", "ok", "disabled"]);
    expect(view.root.textContent).toContain("token venceu");
    expect(view.root.textContent).toContain("conectando");
    expect(view.root.textContent).toContain("desligado");

    // Token vencido: aviso com "Reautorizar".
    const expired = view.root.querySelector<HTMLElement>(`[data-expired="${cid(2)}"]`);
    expect(expired?.textContent).toContain("O token de Sentry venceu");
    expect(expired?.textContent).toContain("11 ferramentas");
    expect(buttons(expired as HTMLElement, "Reautorizar")).toHaveLength(1);

    // Usado por: os bots com `mcp:<slug>` no projeto.
    await waitFor(() => view.root.textContent?.includes("Tess · QA") === true);
    const linearRow = view.root.querySelector(`[data-connector="${cid(1)}"]`)?.closest("tr");
    expect(linearRow?.textContent).toContain("Tess · QA");
    const notionRow = view.root.querySelector(`[data-connector="${cid(5)}"]`)?.closest("tr");
    expect(notionRow?.textContent).toContain("nenhum bot ainda");

    // Teclado: setas, End e Home andam entre os servidores.
    const rows = [...view.root.querySelectorAll<HTMLButtonElement>(".cn-name")];
    rows[0]?.focus();
    press(rows[0] as HTMLButtonElement, "ArrowDown");
    expect(document.activeElement).toBe(rows[1] ?? null);
    press(rows[1] as HTMLButtonElement, "End");
    expect(document.activeElement).toBe(rows[4] ?? null);
    press(rows[4] as HTMLButtonElement, "Home");
    expect(document.activeElement).toBe(rows[0] ?? null);

    // Enter/clique abre o detalhe (aria-expanded) e Esc fecha devolvendo o foco à linha.
    rows[3]?.click();
    await waitFor(() => view.root.querySelector(".cn-detail") !== null);
    expect(rows[3]?.getAttribute("aria-expanded")).toBe("true");
    const panel = view.root.querySelector<HTMLElement>(".cn-detail");
    press(panel as HTMLElement, "Escape");
    await waitFor(() => view.root.querySelector(".cn-detail") === null);
    await waitFor(() => document.activeElement === rows[3]);
    expect(document.activeElement).toBe(rows[3] ?? null);
  });

  test("vazio, offline e falha", async () => {
    const empty = connectorServer();
    const view = mountConnectors(empty.transport);
    unmount = view.unmount;
    await waitFor(() => view.root.textContent?.includes("Nenhum servidor MCP") === true);
    view.unmount();

    const offline = connectorServer();
    offline.state.fail = () => ({ code: "network" });
    const second = mountConnectors(offline.transport, "en");
    unmount = second.unmount;
    await waitFor(() => second.root.textContent?.includes("No connection to the VPS") === true);
  });

  test("adicionar por URL com OAuth: abre o navegador, espera e conclui pelo evento ao vivo", async () => {
    const server = connectorServer();
    server.state.created = { next: "authorize", authKind: "oauth" };
    const view = mountConnectors(server.transport);
    unmount = view.unmount;
    await waitFor(() => view.root.textContent?.includes("Nenhum servidor MCP") === true);
    button(view.root, "Adicionar servidor").click();
    await waitFor(() => document.querySelector(".cn-add") !== null);
    const sheet = document.querySelector(".cn-add") as HTMLElement;

    // A aba Comando existe, mas desabilitada para bots, com o aviso.
    const tabs = [...sheet.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual(["Catálogo", "URL", "Comando"]);
    expect(
      tabs[2]?.disabled || tabs[2]?.getAttribute("aria-disabled") === "true" || tabs[2]?.hasAttribute("data-disabled"),
    ).toBe(true);
    expect(sheet.textContent).toContain("disponível só na ADE");

    // Catálogo: o Executor.sh aparece como sugestão de URL.
    await waitFor(() => sheet.querySelector('[data-preset="executor"]') !== null);

    // URL: só https; o nome vem do domínio.
    tabs[1]?.click();
    tabs[1]?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await waitFor(() => sheet.querySelector('input[type="url"]') !== null);
    const url = sheet.querySelector<HTMLInputElement>('input[type="url"]') as HTMLInputElement;
    type(url, "http://mcp.linear.app/sse");
    await settle();
    expect(sheet.textContent).toContain("Use uma URL https:// completa.");
    type(url, "https://mcp.linear.app/sse");
    await waitFor(() => buttons(document, "Conectar Linear").length === 1);
    button(document, "Conectar Linear").click();

    await waitFor(() => view.opened.length === 1);
    expect(view.opened[0]).toBe("https://auth.example/authorize?state=abc");
    expect(document.body.textContent).toContain("Esperando você entrar em Linear");
    const create = server.calls.find((c) => c.method === "POST" && c.path.endsWith("/connectors"));
    expect(create?.body).toEqual({ name: "Linear", url: "https://mcp.linear.app/sse" });
    expect(create?.idempotencyKey).toBeDefined();

    // "Abrir de novo" pede uma URL nova (nova chave).
    button(document, "Abrir de novo").click();
    await waitFor(() => view.opened.length === 2);
    const authorizes = server.calls.filter((c) => c.path.endsWith("/authorize"));
    expect(new Set(authorizes.map((c) => c.idempotencyKey)).size).toBe(2);

    // O retorno do OAuth chega como `connector.changed`: a folha fecha e a lista mostra conectado.
    const created = server.state.connectors[0];
    if (created === undefined) throw new Error("conector");
    server.state.connectors[0] = { ...created, state: "ok", version: 2, updatedAt: "2026-12-16T10:01:00.000Z" };
    view.emit({ type: "connector.changed", data: { connectorId: created.id, projectId: PROJECT_ID, state: "ok" } });
    await waitFor(() => view.root.textContent?.includes("Linear autorizado") === true);
    await waitFor(() => document.querySelector(".cn-add") === null);
    expect(view.root.querySelector(".cn-table .cn-state")?.getAttribute("data-state")).toBe("ok");
    // Nada de token em pedido algum.
    expect(JSON.stringify(server.calls)).not.toContain("access_token");
  });

  test("chave de API vai para o cofre com a finalidade connector, só para o projeto", async () => {
    const server = connectorServer();
    server.state.created = { next: "api_key", authKind: "api_key" };
    const base = server.transport;
    const transport: typeof base = async (request) => {
      if (request.method === "POST" && request.path === "/secrets") {
        server.calls.push(request);
        return { status: 201, body: { id: "5ec00000-0000-4000-8000-000000000001" } };
      }
      if (request.method === "POST" && request.path.endsWith("/api-key")) {
        server.calls.push(request);
        const current = server.state.connectors[0];
        if (current === undefined) throw { code: "not_found" };
        const updated = { ...current, state: "ok" as const, version: 2 };
        server.state.connectors[0] = updated;
        return { status: 200, body: updated };
      }
      return base(request);
    };
    const view = mountConnectors(transport);
    unmount = view.unmount;
    await waitFor(() => view.root.textContent?.includes("Nenhum servidor MCP") === true);
    button(view.root, "Adicionar servidor").click();
    await waitFor(() => document.querySelector(".cn-add") !== null);
    await waitFor(() => document.querySelector('[data-preset="executor"]') !== null);
    (document.querySelector('[data-preset="executor"]') as HTMLButtonElement).click();
    await waitFor(() => buttons(document, "Conectar Executor.sh").length === 1);
    button(document, "Conectar Executor.sh").click();
    await waitFor(() => document.querySelector('.cn-add input[type="password"]') !== null);
    type(document.querySelector('.cn-add input[type="password"]') as HTMLInputElement, "sk-SENTINELA");
    await settle();
    button(document, "Guardar no cofre").click();
    await waitFor(() => view.root.textContent?.includes("Executor.sh conectado") === true);
    const secret = server.calls.find((c) => c.path === "/secrets");
    expect(secret?.body).toEqual({
      name: "Executor.sh · chave MCP",
      type: "api_key",
      purpose: "connector",
      access: { botIds: [], projectIds: [PROJECT_ID], allBots: false, ade: false },
      value: "sk-SENTINELA",
    });
    expect(server.calls.find((c) => c.path.endsWith("/api-key"))?.body).toEqual({
      secretId: "5ec00000-0000-4000-8000-000000000001",
      version: 1,
    });
    // O valor nunca volta para a tela.
    expect(document.body.innerHTML).not.toContain("sk-SENTINELA");
  });

  test("detalhe: ferramentas como texto, aviso de mudança, decisão e remoção", async () => {
    const server = connectorServer({
      connectors: [connector(1, "Linear", { toolCount: 2 })],
      tools: {
        [cid(1)]: [
          tool(1, "linear", "list_issues", { description: HOSTILE, hints: { readOnlyHint: true } }),
          tool(2, "linear", "delete_issue", { changedSinceApproval: true }),
        ],
      },
    });
    const view = mountConnectors(server.transport);
    unmount = view.unmount;
    await waitFor(() => view.root.querySelectorAll(".cn-name").length === 1);
    (view.root.querySelector(".cn-name") as HTMLButtonElement).click();
    await waitFor(() => view.root.querySelectorAll(".cn-tool").length === 2);
    const detail = view.root.querySelector(".cn-detail") as HTMLElement;
    expect(detail.textContent).toContain(HOSTILE);
    expect(detail.querySelector("img, script")).toBeNull();
    expect((globalThis as { __pwned?: boolean }).__pwned).toBeUndefined();
    expect(detail.textContent).toContain("só lê");
    expect(detail.textContent).toContain("1 ferramenta mudou no servidor depois de permitida");

    // Permitir: PATCH com a versão da ferramenta.
    const allow = detail.querySelector<HTMLButtonElement>(`[data-tool="${tid(1)}"] [data-decision="allow"]`);
    expect(allow?.getAttribute("aria-pressed")).toBe("false");
    allow?.click();
    await waitFor(() => detail.textContent?.includes("Ferramenta permitida.") === true);
    const patch = server.calls.find((c) => c.method === "PATCH" && c.path.includes("/tools/"));
    expect(patch?.body).toEqual({ version: 1, decision: "allow" });
    expect(patch?.idempotencyKey).toBeDefined();
    expect(detail.querySelector(`[data-tool="${tid(1)}"] [data-decision="allow"]`)?.getAttribute("aria-pressed")).toBe(
      "true",
    );

    // 409: recarrega as ferramentas e avisa.
    server.state.fail = (request) => (request.method === "PATCH" ? { code: "conflict" } : undefined);
    detail.querySelector<HTMLButtonElement>(`[data-tool="${tid(2)}"] [data-decision="deny"]`)?.click();
    await waitFor(() => detail.textContent?.includes("A ferramenta mudou em outro lugar") === true);
    server.state.fail = undefined;

    // Evento de ferramentas do conector aberto recarrega a lista.
    const reads = server.calls.filter((c) => c.path.includes("/tools?")).length;
    view.emit({ type: "connector-tools.changed", data: { connectorId: cid(1), projectId: PROJECT_ID } });
    await waitFor(() => server.calls.filter((c) => c.path.includes("/tools?")).length > reads);

    // Remover pede confirmação em dois passos e avisa que o token saiu do cofre.
    button(detail, "Remover").click();
    await settle();
    expect(server.calls.some((c) => c.method === "DELETE")).toBe(false);
    button(view.root, "Remover de vez").click();
    await waitFor(() => view.root.textContent?.includes("Linear removido. O token saiu do cofre.") === true);
    expect(view.root.querySelector(".cn-name")).toBeNull();
  });
});

describe("Conectores na tela do bot", () => {
  test("liberar o conector, bloquear e liberar uma ferramenta, e 409 recarregando", async () => {
    const server = connectorServer({
      connectors: [connector(1, "Linear")],
      tools: {
        [cid(1)]: [
          tool(1, "linear", "list_issues", { decision: "allow" }),
          tool(2, "linear", "delete_issue", { decision: "deny" }),
        ],
      },
      grants: { [`${BOT_DEPLOY.id}:${PROJECT_ID}`]: { rules: ["tool:git.open_pr"], version: 3 } },
    });
    const view = mountBotPermissions(BOT_DEPLOY.id, server.transport);
    unmount = view.unmount;
    await waitFor(() => view.root.querySelectorAll(".cn-bot-row").length === 1);
    const grant = () =>
      view.root.querySelector<HTMLInputElement>(
        `[data-connector="${cid(1)}"] .cn-bot-head input[type="checkbox"]`,
      ) as HTMLInputElement;
    expect(grant().getAttribute("aria-label")).toBe("Liberar Linear para este bot em Loja");
    expect(grant().checked).toBe(false);

    // Liberar: PUT com a versão lida, mantendo as outras regras.
    grant().click();
    await waitFor(() => view.root.textContent?.includes("Conector liberado para este bot.") === true);
    const puts = () => server.calls.filter((c) => c.method === "PUT");
    expect(puts()[0]?.body).toEqual({ version: 3, rules: ["mcp:linear", "tool:git.open_pr"] });
    expect(puts()[0]?.idempotencyKey).toBeDefined();

    // Ferramentas: abre com o teclado (botão com aria-expanded).
    const expand = button(view.root, "2 ferramentas");
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    expand.click();
    await waitFor(() => view.root.querySelectorAll(".cn-bot-tool").length === 2);
    expect(expand.getAttribute("aria-expanded")).toBe("true");
    const toolToggle = (n: number) =>
      view.root.querySelector<HTMLInputElement>(`[data-tool="${tid(n)}"] input[type="checkbox"]`) as HTMLInputElement;
    expect(toolToggle(1).checked).toBe(true);
    // Bloqueada para todos no projeto: não dá para liberar por bot.
    expect(toolToggle(2).checked).toBe(false);
    expect(toolToggle(2).disabled).toBe(true);

    // Bloquear só para este bot.
    toolToggle(1).click();
    await waitFor(() => view.root.textContent?.includes("Ferramenta bloqueada para este bot.") === true);
    expect(puts()[1]?.body).toEqual({
      version: 4,
      rules: ["deny:mcp.linear.list_issues", "mcp:linear", "tool:git.open_pr"],
    });
    await waitFor(() => toolToggle(1).checked === false);

    // Liberar de novo.
    toolToggle(1).click();
    await waitFor(() => view.root.textContent?.includes("Ferramenta liberada para este bot.") === true);
    expect(puts()[2]?.body).toEqual({ version: 5, rules: ["mcp:linear", "tool:git.open_pr"] });

    // 409: alguém mudou antes; a seção recarrega e avisa.
    server.state.grants[`${BOT_DEPLOY.id}:${PROJECT_ID}`] = { rules: ["mcp:linear"], version: 9 };
    toolToggle(1).click();
    await waitFor(() => view.root.textContent?.includes("As regras do bot mudaram em outro lugar") === true);
    await waitFor(() => !view.root.textContent?.includes("Carregando"));
  });
});
