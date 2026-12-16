// Servidor MCP falso (Streamable HTTP em JSON ou SSE, e o SSE legado) atrás da saída protegida, para os testes do
// cliente MCP e das ferramentas `mcp.*` (spec M4-01 §Testes obrigatórios; issue #284).
import { createGuardedFetch, type DnsResolve, type GuardedFetch, type RawFetch } from "../net/guarded-fetch.ts";

export interface FakeTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface FakeMcpOptions {
  /** `json` (padrão), `sse` (resposta do POST em fluxo SSE) ou `legacy` (só o transporte SSE de 2024-11-05). */
  mode?: "json" | "sse" | "legacy";
  tools?: FakeTool[];
  pageSize?: number;
  /** Tokens aceitos no `Authorization: Bearer`. Vazio: sem autenticação. */
  accept?: Set<string>;
  /** Resposta de `tools/call`. */
  call?: (name: string, args: Record<string, unknown>) => unknown;
  /** Texto do servidor que nunca pode vazar. */
  providerText?: string;
  /** Nunca responde (prazo). */
  hang?: boolean;
}

export interface FakeMcp {
  url: string;
  options: FakeMcpOptions;
  /** `Authorization` recebido em cada pedido. */
  authorizations: (string | null)[];
  calls: { name: string; args: Record<string, unknown> }[];
  methods: string[];
  sessionHeaders: (string | null)[];
}

type Handler = (request: {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
  signal?: AbortSignal | null;
}) => Response | Promise<Response>;

export interface FakeInternet {
  fetch: GuardedFetch;
  handlers: Map<string, Handler>;
  /** Cada pedido que de fato saiu (depois da checagem de destino). */
  requests: { method: string; url: string }[];
  mcp(host: string, options?: FakeMcpOptions): FakeMcp;
}

/** `*.servico.com` é público; `privado*` e `tailnet*` resolvem para endereço interno. */
export const fakeResolve: DnsResolve = async (host) => {
  if (host.startsWith("privado")) return [{ address: "10.0.0.7", family: 4 }];
  if (host.startsWith("tailnet")) return [{ address: "100.101.102.103", family: 4 }];
  if (host.endsWith(".servico.com")) return [{ address: "142.250.79.42", family: 4 }];
  return [];
};

const sseFrame = (event: string, data: string) => `event: ${event}\ndata: ${data}\n\n`;

export function fakeInternet(): FakeInternet {
  const handlers = new Map<string, Handler>();
  const requests: { method: string; url: string }[] = [];
  const raw: RawFetch = async (url, init) => {
    const method = (init.method ?? "GET").toUpperCase();
    requests.push({ method, url });
    const parsed = new URL(url);
    const handler = handlers.get(`${parsed.origin}${parsed.pathname}`);
    if (!handler) return new Response(null, { status: 404 });
    return handler({
      method,
      url: parsed,
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? init.body : "",
      signal: init.signal ?? null,
    });
  };
  const fetch = createGuardedFetch({ fetch: raw, resolve: fakeResolve, maxRedirects: 0 });

  function mcp(host: string, options: FakeMcpOptions = {}): FakeMcp {
    const url = `https://${host}/mcp`;
    const server: FakeMcp = { url, options, authorizations: [], calls: [], methods: [], sessionHeaders: [] };
    const sessionId = crypto.randomUUID();

    const unauthorized = (headers: Headers) => {
      const auth = headers.get("authorization");
      server.authorizations.push(auth);
      const accept = server.options.accept;
      if (!accept || accept.size === 0) return false;
      return !auth?.startsWith("Bearer ") || !accept.has(auth.slice(7));
    };

    /** A resposta JSON-RPC de uma mensagem (ou `null` para notificação). */
    const answer = (message: Record<string, unknown>): Record<string, unknown> | null => {
      const method = String(message.method);
      server.methods.push(method);
      const params = (message.params ?? {}) as Record<string, unknown>;
      if (message.id === undefined) return null;
      const reply = (result: unknown) => ({
        jsonrpc: "2.0",
        id: message.id,
        result,
        extra: "membro fora do protocolo",
      });
      if (method === "initialize")
        return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "falso" } });
      if (method === "tools/list") {
        const tools = server.options.tools ?? [];
        const size = server.options.pageSize ?? 100;
        const start = typeof params.cursor === "string" ? Number(params.cursor) : 0;
        const page = tools.slice(start, start + size).map((t) => ({
          name: t.name,
          description: t.description ?? "",
          inputSchema: t.inputSchema ?? { type: "object", properties: {} },
          ...(t.annotations ? { annotations: t.annotations } : {}),
        }));
        return reply({ tools: page, ...(start + size < tools.length ? { nextCursor: String(start + size) } : {}) });
      }
      if (method === "tools/call") {
        const name = String(params.name);
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        server.calls.push({ name, args });
        const result = server.options.call?.(name, args);
        if (result === "rpc_error")
          return {
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32000, message: server.options.providerText ?? "x" },
          };
        return reply(result ?? { content: [{ type: "text", text: `ok:${name}` }] });
      }
      return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "não existe" } };
    };

    const hang = (signal?: AbortSignal | null) =>
      new Promise<Response>((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("abort")));
      });

    if (options.mode === "legacy") {
      const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
      const encoder = new TextEncoder();
      handlers.set(url.replace(/\/mcp$/, "/mcp"), (request) => {
        if (request.method === "POST") return new Response("method not allowed", { status: 405 });
        if (unauthorized(request.headers)) return new Response(server.options.providerText ?? null, { status: 401 });
        const sid = crypto.randomUUID();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streams.set(sid, controller);
            controller.enqueue(encoder.encode(`: comentário\n${sseFrame("endpoint", `/messages?sid=${sid}`)}`));
            request.signal?.addEventListener("abort", () => {
              streams.delete(sid);
              try {
                controller.error(new Error("abort"));
              } catch {
                /* já fechado */
              }
            });
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      });
      handlers.set(`https://${host}/messages`, (request) => {
        if (unauthorized(request.headers)) return new Response(null, { status: 401 });
        const controller = streams.get(request.url.searchParams.get("sid") ?? "");
        if (!controller) return new Response(null, { status: 404 });
        const reply = answer(JSON.parse(request.body) as Record<string, unknown>);
        if (reply) setTimeout(() => controller.enqueue(encoder.encode(sseFrame("message", JSON.stringify(reply)))), 1);
        return new Response("Accepted", { status: 202 });
      });
      return server;
    }

    handlers.set(url, (request) => {
      if (request.method === "DELETE") return new Response(null, { status: 200 });
      if (request.method !== "POST") return new Response(null, { status: 405 });
      if (unauthorized(request.headers))
        return new Response(server.options.providerText ?? null, {
          status: 401,
          headers: { "www-authenticate": "Bearer" },
        });
      if (server.options.hang) return hang(request.signal);
      const message = JSON.parse(request.body) as Record<string, unknown>;
      server.sessionHeaders.push(request.headers.get("mcp-session-id"));
      const reply = answer(message);
      if (!reply) return new Response(null, { status: 202 });
      const headers: Record<string, string> = message.method === "initialize" ? { "mcp-session-id": sessionId } : {};
      if (server.options.mode === "sse") {
        const text = `${sseFrame("message", JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress" }))}${sseFrame("message", JSON.stringify(reply))}`;
        return new Response(text.replaceAll("\n", "\r\n"), {
          headers: { ...headers, "content-type": "text/event-stream" },
        });
      }
      return Response.json(reply, { headers });
    });
    return server;
  }

  return { fetch, handlers, requests, mcp };
}
