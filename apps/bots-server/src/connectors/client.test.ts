// Testes do cliente MCP (spec M4-01 §[4.1.3] e §Testes obrigatórios 4 e 5; issue #284), contra um servidor MCP falso
// atrás da saída protegida (resolvedor e transporte falsos).
import { describe, expect, test } from "bun:test";
import { fakeInternet } from "../testing/mcp.ts";
import { callResultOf, cutUtf8, MAX_MCP_RESULT_BYTES, McpClientError, openMcpSession, sseEvents } from "./client.ts";

const PROVIDER_TEXT = `sentinela-texto-do-provedor-${crypto.randomUUID()}`;
const TOKEN = `sentinela-token-${crypto.randomUUID()}`;

const tools = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    name: `ferramenta_${i}`,
    description: `Faz ${i}`,
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
  }));

const code = (promise: Promise<unknown>) =>
  promise.then(
    () => "ok",
    (error: unknown) => (error instanceof McpClientError ? error.code : `outro:${String(error)}`),
  );

describe("Streamable HTTP", () => {
  test("initialize, tools/list paginado e tools/call com resposta em JSON", async () => {
    const net = fakeInternet();
    const server = net.mcp("json.servico.com", { tools: tools(5), pageSize: 2, accept: new Set([TOKEN]) });
    const session = await openMcpSession(
      { fetch: net.fetch },
      { url: server.url, transport: "streamable_http", authorization: `Bearer ${TOKEN}` },
    );
    expect(session.transport).toBe("streamable_http");
    const listed = await session.listTools();
    expect(listed.map((t) => t.name)).toEqual(tools(5).map((t) => t.name));
    expect(server.methods.filter((m) => m === "tools/list")).toHaveLength(3);
    const result = await session.callTool("ferramenta_1", { q: "x" });
    expect(result).toEqual({ text: "ok:ferramenta_1", isError: false, truncated: false });
    expect(server.calls).toEqual([{ name: "ferramenta_1", args: { q: "x" } }]);
    // `initialize` primeiro, a notificação depois, e a sessão do servidor segue nos pedidos seguintes.
    expect(server.methods.slice(0, 2)).toEqual(["initialize", "notifications/initialized"]);
    expect(server.sessionHeaders[0]).toBeNull();
    expect(server.sessionHeaders.at(-1)).toMatch(/^[0-9a-f-]{36}$/);
    await session.close();
  });

  test("resposta em fluxo SSE (com \\r\\n e notificações no meio)", async () => {
    const net = fakeInternet();
    const server = net.mcp("sse.servico.com", { mode: "sse", tools: tools(3), pageSize: 2 });
    const session = await openMcpSession(
      { fetch: net.fetch },
      { url: server.url, transport: "streamable_http", authorization: null },
    );
    expect((await session.listTools()).length).toBe(3);
    expect((await session.callTool("ferramenta_0", {})).text).toBe("ok:ferramenta_0");
  });

  test("dicas do servidor só como dados, nomes repetidos ou inválidos ignorados", async () => {
    const net = fakeInternet();
    const server = net.mcp("dicas.servico.com", {
      tools: [
        { name: "ler", annotations: { readOnlyHint: true, title: "Ler", destructiveHint: "sim" } },
        { name: "ler" },
        { name: "" },
      ],
    });
    const session = await openMcpSession(
      { fetch: net.fetch },
      { url: server.url, transport: "streamable_http", authorization: null },
    );
    const listed = await session.listTools();
    expect(listed).toEqual([
      {
        name: "ler",
        description: "",
        inputSchema: { type: "object", properties: {} },
        hints: { title: "Ler", readOnlyHint: true },
      },
    ]);
  });

  test("401 vira `unauthorized` sem o texto do servidor", async () => {
    const net = fakeInternet();
    const server = net.mcp("negado.servico.com", { accept: new Set(["outro"]), providerText: PROVIDER_TEXT });
    const failure = await openMcpSession(
      { fetch: net.fetch },
      { url: server.url, transport: "streamable_http", authorization: `Bearer ${TOKEN}` },
    ).catch((e: unknown) => e as Error);
    expect(failure).toBeInstanceOf(McpClientError);
    expect((failure as McpClientError).code).toBe("unauthorized");
    expect(`${(failure as Error).message}${(failure as Error).stack}`).not.toContain(PROVIDER_TEXT);
    expect(`${(failure as Error).message}${(failure as Error).stack}`).not.toContain(TOKEN);
  });

  test("erro JSON-RPC vira `rpc_error` sem o texto do servidor", async () => {
    const net = fakeInternet();
    const server = net.mcp("erro.servico.com", { call: () => "rpc_error", providerText: PROVIDER_TEXT });
    const session = await openMcpSession(
      { fetch: net.fetch },
      { url: server.url, transport: "streamable_http", authorization: null },
    );
    const failure = await session.callTool("x", {}).catch((e: unknown) => e as Error);
    expect((failure as McpClientError).code).toBe("rpc_error");
    expect((failure as Error).message).not.toContain(PROVIDER_TEXT);
  });

  test("servidor que não responde termina em `timeout`", async () => {
    const net = fakeInternet();
    const server = net.mcp("lento.servico.com", { hang: true });
    expect(
      await code(
        openMcpSession(
          { fetch: net.fetch, timeoutMs: 50 },
          { url: server.url, transport: "streamable_http", authorization: null },
        ),
      ),
    ).toBe("timeout");
  });
});

describe("SSE legado de reserva", () => {
  test("POST recusado com 405 cai no SSE legado: initialize, lista paginada e chamada", async () => {
    const net = fakeInternet();
    const server = net.mcp("legado.servico.com", {
      mode: "legacy",
      tools: tools(3),
      pageSize: 2,
      accept: new Set([TOKEN]),
    });
    const session = await openMcpSession(
      { fetch: net.fetch },
      { url: server.url, transport: "streamable_http", authorization: `Bearer ${TOKEN}` },
    );
    expect(session.transport).toBe("sse");
    expect((await session.listTools()).map((t) => t.name)).toEqual(["ferramenta_0", "ferramenta_1", "ferramenta_2"]);
    expect(await session.callTool("ferramenta_2", { q: 1 })).toEqual({
      text: "ok:ferramenta_2",
      isError: false,
      truncated: false,
    });
    await session.close();
    // O token foi em todos os pedidos (GET do fluxo e POSTs de mensagens), e só ao próprio servidor.
    expect(server.authorizations.every((a) => a === `Bearer ${TOKEN}`)).toBe(true);
  });

  test("conector já marcado como `sse` vai direto ao SSE legado", async () => {
    const net = fakeInternet();
    const server = net.mcp("legado2.servico.com", { mode: "legacy", tools: tools(1) });
    const session = await openMcpSession(
      { fetch: net.fetch },
      { url: server.url, transport: "sse", authorization: null },
    );
    expect((await session.listTools()).length).toBe(1);
    expect(net.requests.some((r) => r.method === "POST" && r.url === server.url)).toBe(false);
    await session.close();
  });

  test("endpoint de outra origem é recusado", async () => {
    const net = fakeInternet();
    net.handlers.set("https://fora.servico.com/mcp", (request) =>
      request.method === "POST"
        ? new Response(null, { status: 404 })
        : new Response("event: endpoint\ndata: https://atacante.servico.com/messages\n\n", {
            headers: { "content-type": "text/event-stream" },
          }),
    );
    expect(
      await code(
        openMcpSession(
          { fetch: net.fetch },
          { url: "https://fora.servico.com/mcp", transport: "streamable_http", authorization: null },
        ),
      ),
    ).toBe("protocol");
    expect(net.requests.some((r) => r.url.includes("atacante"))).toBe(false);
  });
});

describe("limites e saída protegida", () => {
  test("resultado acima de 256 KB é cortado com aviso", async () => {
    const net = fakeInternet();
    const big = "á".repeat(200 * 1024); // 400 KB em UTF-8
    const server = net.mcp("grande.servico.com", { call: () => ({ content: [{ type: "text", text: big }] }) });
    const session = await openMcpSession(
      { fetch: net.fetch },
      { url: server.url, transport: "streamable_http", authorization: null },
    );
    const result = await session.callTool("x", {});
    expect(result.truncated).toBe(true);
    const [head] = result.text.split("\n[resultado cortado:");
    expect(Buffer.byteLength(head ?? "", "utf8")).toBeLessThanOrEqual(MAX_MCP_RESULT_BYTES);
    expect(head).not.toContain("�");
    expect(result.text).toMatch(/\[resultado cortado: \d+ bytes omitidos\]$/);
  });

  test("resposta acima do limite de leitura vira `too_large`", async () => {
    const net = fakeInternet();
    const server = net.mcp("enorme.servico.com", {
      call: () => ({ content: [{ type: "text", text: "x".repeat(70_000) }] }),
    });
    const session = await openMcpSession(
      { fetch: net.fetch, maxResponseBytes: 64 * 1024 },
      { url: server.url, transport: "streamable_http", authorization: null },
    );
    expect(await code(session.callTool("x", {}))).toBe("too_large");
  });

  test("destino privado, da tailnet, IP literal interno ou sem https é recusado antes de qualquer conexão", async () => {
    const net = fakeInternet();
    for (const url of [
      "https://privado.servico.com/mcp",
      "https://tailnet.servico.com/mcp",
      "https://10.0.0.1/mcp",
      "https://169.254.169.254/mcp",
      "http://aberto.servico.com/mcp",
    ]) {
      const result = await code(
        openMcpSession({ fetch: net.fetch }, { url, transport: "streamable_http", authorization: `Bearer ${TOKEN}` }),
      );
      expect(result).toBe("blocked");
    }
    expect(net.requests).toEqual([]);
  });

  test("conteúdo não textual vira marcador, e conteúdo estruturado vira JSON", () => {
    expect(
      callResultOf({
        content: [
          { type: "image", data: "AAAA" },
          { type: "resource", resource: { text: "r" } },
        ],
        isError: true,
      }),
    ).toEqual({ text: "[imagem omitida]\nr", isError: true, truncated: false });
    expect(callResultOf({ structuredContent: { a: 1 } }).text).toBe('{"a":1}');
    expect(cutUtf8("abc", 10)).toEqual({ text: "abc", cut: 0 });
  });

  test("parser SSE junta linhas de dados, ignora comentários e respeita o limite por evento", async () => {
    const stream = (text: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          const bytes = new TextEncoder().encode(text);
          // Pedaços pequenos, cortando no meio de `\r\n`.
          for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.subarray(i, i + 3));
          controller.close();
        },
      });
    const events = [];
    for await (const e of sseEvents(stream(": oi\r\nevent: a\r\ndata: 1\r\ndata: 2\r\n\r\ndata: 3\n\n"), 100))
      events.push(e);
    expect(events).toEqual([
      { event: "a", data: "1\n2" },
      { event: "message", data: "3" },
    ]);
    const tooBig = async () => {
      for await (const _ of sseEvents(stream(`data: ${"x".repeat(200)}\n\n`), 100)) {
        /* nada */
      }
    };
    expect(await code(tooBig())).toBe("too_large");
  });
});
