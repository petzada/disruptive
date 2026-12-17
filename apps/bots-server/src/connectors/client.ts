/**
 * Cliente MCP do servidor (spec M4-01 §[4.1.3] e §Regras de segurança 1, 2, 6 e 7; issue #284).
 *
 * Porte reduzido de `packages/engine/src/connectors/mcp.ts` do agentes.chat (desktop-v0.9.12, AGPL-3.0-only): lá o
 * protocolo vem do SDK oficial; aqui é escrito com `fetch` sobre `net/guarded-fetch.ts`, sem dependência nova, e só
 * com o que o disruptive usa. Ver `THIRD_PARTY_NOTICES.md`. Mudanças:
 * - só `initialize`, `notifications/initialized`, `tools/list` (paginado) e `tools/call`: nada de recursos, prompts ou
 *   amostragem;
 * - Streamable HTTP (resposta em JSON ou em SSE), com o transporte SSE legado (2024-11-05) de reserva quando o
 *   servidor recusa o `POST` com 400, 404 ou 405;
 * - toda chamada sai pela saída protegida, com prazo de 30 s por pedido e limite de tamanho de cada resposta;
 * - membros fora do JSON-RPC são ignorados (o "fetch tolerante" do original);
 * - o resultado de `tools/call` vira texto, cortado em 256 KB com aviso; imagens e áudio não passam;
 * - nenhum texto do servidor vira erro: uma falha é só um código curto. Nada aqui registra URL, cabeçalho,
 *   argumento, resultado ou token.
 */
import { type GuardedFetch, GuardedFetchError } from "../net/guarded-fetch.ts";
import { OAUTH_CLIENT_NAME } from "./oauth.ts";
import { type ConnectorCredential, connectorCredential, type TokenDeps } from "./tokens.ts";

/** Prazo de cada pedido ao servidor MCP (spec M4-01 §Regras de segurança 7). */
export const MCP_TIMEOUT_MS = 30_000;
/** Maior resposta lida de um pedido (JSON ou um evento SSE). */
export const MAX_MCP_RESPONSE_BYTES = 4 * 1024 * 1024;
/** Maior texto de resultado entregue ao cérebro (spec M4-01 §Regras de segurança 6). */
export const MAX_MCP_RESULT_BYTES = 256 * 1024;
/** Páginas de `tools/list` lidas no máximo, e ferramentas guardadas por conector. */
export const MAX_TOOL_PAGES = 20;
export const MAX_CONNECTOR_TOOLS = 256;
export const MCP_PROTOCOL_VERSION = "2025-06-18";

export type McpFailureCode =
  /** Destino recusado pela saída protegida. */
  | "blocked"
  /** O servidor recusou a credencial (401 ou 403). */
  | "unauthorized"
  /** Servidor fora, status inesperado ou rede. */
  | "unreachable"
  /** Passou do prazo. */
  | "timeout"
  /** Resposta maior que o limite. */
  | "too_large"
  /** Resposta fora do protocolo. */
  | "protocol"
  /** O servidor respondeu com um erro JSON-RPC. */
  | "rpc_error"
  /** Credencial indisponível: conector sem autorização, expirado, desligado ou Vault fora. */
  | "not_ready"
  | "expired"
  | "unavailable";

/** Falha do cliente MCP. A mensagem é só o código: nunca a URL, o token nem texto do servidor. */
export class McpClientError extends Error {
  constructor(readonly code: McpFailureCode) {
    super(code);
    this.name = "McpClientError";
  }
}

export interface McpClientDeps {
  /** Saída protegida sem seguir redirecionamento. */
  fetch: GuardedFetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export type McpTransport = "streamable_http" | "sse";

export interface McpTarget {
  url: string;
  transport: McpTransport;
  /** Cabeçalho `Authorization` (nunca registrado); `null` sem autenticação. */
  authorization: string | null;
}

/** Dicas do servidor (`annotations`), só exibidas ao dono: nunca decidem permissão. */
export interface McpToolHints {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpListedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  hints: McpToolHints;
}

export interface McpCallResult {
  /** Texto do resultado, já cortado em `MAX_MCP_RESULT_BYTES`. Conteúdo externo, não confiável. */
  text: string;
  isError: boolean;
  truncated: boolean;
}

export interface McpSession {
  /** Transporte que funcionou (pode ser o SSE legado de reserva). */
  readonly transport: McpTransport;
  listTools(): Promise<McpListedTool[]>;
  callTool(name: string, args: Readonly<Record<string, unknown>>): Promise<McpCallResult>;
  close(): Promise<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function failure(error: unknown): McpClientError {
  if (error instanceof McpClientError) return error;
  if (error instanceof GuardedFetchError && (error.code === "blocked" || error.code === "invalid_url"))
    return new McpClientError("blocked");
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))
    return new McpClientError("timeout");
  return new McpClientError("unreachable");
}

const cancel = (response: Response) => response.body?.cancel().catch(() => {});

/** Lê o corpo inteiro com limite de bytes. */
async function readLimited(response: Response, max: number): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > max) {
    await cancel(response);
    throw new McpClientError("too_large");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new McpClientError("too_large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface SseEvent {
  event: string;
  data: string;
}

/**
 * Eventos de um fluxo SSE, linha a linha (`\r\n`, `\r` ou `\n`), com limite por evento e no fluxo inteiro.
 * Cancela o fluxo quando o consumidor para de ler.
 */
export async function* sseEvents(
  body: ReadableStream<Uint8Array>,
  maxEventBytes: number,
  maxTotalBytes = Number.POSITIVE_INFINITY,
): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let total = 0;
  let event = "";
  let data: string[] = [];
  let eventSize = 0;
  const line = (text: string): SseEvent | null => {
    if (text === "") {
      const out = data.length > 0 ? { event: event || "message", data: data.join("\n") } : null;
      event = "";
      data = [];
      eventSize = 0;
      return out;
    }
    if (text.startsWith(":")) return null;
    const colon = text.indexOf(":");
    const field = colon < 0 ? text : text.slice(0, colon);
    let value = colon < 0 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      eventSize += value.length;
      if (eventSize > maxEventBytes) throw new McpClientError("too_large");
      data.push(value);
    } else if (field === "event") event = value;
    return null;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxTotalBytes) throw new McpClientError("too_large");
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > maxEventBytes * 2 && !/[\r\n]/.test(buffer)) throw new McpClientError("too_large");
      for (;;) {
        const match = /\r\n|\r|\n/.exec(buffer);
        // Um `\r` no fim pode ser a metade de `\r\n`: espera o próximo pedaço.
        if (!match || (match[0] === "\r" && match.index === buffer.length - 1)) break;
        const text = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const out = line(text);
        if (out) yield out;
      }
    }
    const last = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
    if (last) line(last);
    const out = line("");
    if (out) yield out;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

type RpcMessage = { id?: unknown; result?: unknown; error?: unknown; method?: unknown };

/** As mensagens JSON-RPC de um texto (objeto ou lote), só com os membros do protocolo. */
function rpcMessages(text: string): RpcMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new McpClientError("protocol");
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.filter(isRecord).map((m) => ({ id: m.id, result: m.result, error: m.error, method: m.method }));
}

/** O resultado da resposta com este `id`; erro JSON-RPC vira `rpc_error` sem o texto. */
function settle(message: RpcMessage): Record<string, unknown> {
  if (message.error !== undefined) throw new McpClientError("rpc_error");
  if (!isRecord(message.result)) throw new McpClientError("protocol");
  return message.result;
}

const TITLE_MAX = 200;

function hintsOf(annotations: unknown): McpToolHints {
  if (!isRecord(annotations)) return {};
  const hints: McpToolHints = {};
  if (typeof annotations.title === "string" && annotations.title.trim() !== "")
    hints.title = annotations.title.trim().slice(0, TITLE_MAX);
  for (const key of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const)
    if (typeof annotations[key] === "boolean") hints[key] = annotations[key];
  return hints;
}

/** Ferramentas de uma página de `tools/list`. Entradas sem nome válido são ignoradas. */
function toolsOf(result: Record<string, unknown>): McpListedTool[] {
  if (!Array.isArray(result.tools)) throw new McpClientError("protocol");
  const out: McpListedTool[] = [];
  for (const raw of result.tools) {
    if (!isRecord(raw) || typeof raw.name !== "string") continue;
    if (raw.name.length < 1 || raw.name.length > 128) continue;
    out.push({
      name: raw.name,
      description: typeof raw.description === "string" ? raw.description : "",
      inputSchema: isRecord(raw.inputSchema) ? raw.inputSchema : { type: "object" },
      hints: hintsOf(raw.annotations),
    });
  }
  return out;
}

/** Corta um texto em `max` bytes UTF-8 sem deixar caractere partido. */
export function cutUtf8(text: string, max: number): { text: string; cut: number } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= max) return { text, cut: 0 };
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, max)).replace(/�+$/, "");
  return { text: head, cut: bytes.byteLength - Buffer.byteLength(head, "utf8") };
}

/** Texto do resultado de `tools/call`: blocos de texto e recursos em texto; o resto vira um marcador curto. */
export function callResultOf(result: Record<string, unknown>, maxBytes = MAX_MCP_RESULT_BYTES): McpCallResult {
  const content = Array.isArray(result.content) ? result.content : [];
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (block.type === "resource" && isRecord(block.resource) && typeof block.resource.text === "string")
      parts.push(block.resource.text);
    else if (block.type === "image") parts.push("[imagem omitida]");
    else if (block.type === "audio") parts.push("[áudio omitido]");
    else parts.push(`[conteúdo ${typeof block.type === "string" ? block.type.slice(0, 32) : "desconhecido"} omitido]`);
  }
  if (parts.length === 0 && result.structuredContent !== undefined) {
    try {
      parts.push(JSON.stringify(result.structuredContent));
    } catch {
      /* Sem texto. */
    }
  }
  const { text, cut } = cutUtf8(parts.join("\n"), maxBytes);
  return {
    text: cut > 0 ? `${text}\n[resultado cortado: ${cut} bytes omitidos]` : text,
    isError: result.isError === true,
    truncated: cut > 0,
  };
}

/** Um transporte: pedidos com resposta e notificações. */
interface Channel {
  request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>>;
  notify(method: string): Promise<void>;
  close(): Promise<void>;
}

const FALLBACK_STATUS = new Set([400, 404, 405]);

class FallbackToSse extends Error {}

/** Streamable HTTP (MCP 2025-03-26 em diante): cada pedido é um `POST`; a resposta vem em JSON ou num fluxo SSE. */
function streamableChannel(deps: McpClientDeps, target: McpTarget): Channel & { started: () => void } {
  const timeout = deps.timeoutMs ?? MCP_TIMEOUT_MS;
  const max = deps.maxResponseBytes ?? MAX_MCP_RESPONSE_BYTES;
  let nextId = 1;
  let sessionId: string | null = null;
  let initialized = false;

  function headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(target.authorization ? { authorization: target.authorization } : {}),
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      ...(initialized ? { "mcp-protocol-version": MCP_PROTOCOL_VERSION } : {}),
    };
  }

  async function post(body: Record<string, unknown>, signal: AbortSignal): Promise<Response> {
    let response: Response;
    try {
      response = await deps.fetch(target.url, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      throw failure(error);
    }
    if (response.status === 401 || response.status === 403) {
      await cancel(response);
      throw new McpClientError("unauthorized");
    }
    return response;
  }

  return {
    started: () => {
      initialized = true;
    },
    async request(method, params) {
      const id = nextId++;
      const signal = AbortSignal.timeout(timeout);
      const response = await post({ jsonrpc: "2.0", id, method, params }, signal);
      if (!response.ok) {
        await cancel(response);
        if (!initialized && method === "initialize" && FALLBACK_STATUS.has(response.status)) throw new FallbackToSse();
        throw new McpClientError("unreachable");
      }
      if (method === "initialize") {
        const header = response.headers.get("mcp-session-id");
        if (header !== null && /^[\x21-\x7e]{1,256}$/.test(header)) sessionId = header;
      }
      const type = (response.headers.get("content-type") ?? "").toLowerCase();
      try {
        if (type.includes("text/event-stream")) {
          if (!response.body) throw new McpClientError("protocol");
          for await (const event of sseEvents(response.body, max, max)) {
            if (event.event !== "message") continue;
            for (const message of rpcMessages(event.data)) if (message.id === id) return settle(message);
          }
          throw new McpClientError("protocol");
        }
        if (!type.includes("application/json")) {
          await cancel(response);
          throw new McpClientError("protocol");
        }
        for (const message of rpcMessages(await readLimited(response, max)))
          if (message.id === id) return settle(message);
        throw new McpClientError("protocol");
      } catch (error) {
        throw failure(error);
      }
    },
    async notify(method) {
      const response = await post({ jsonrpc: "2.0", method }, AbortSignal.timeout(timeout));
      await cancel(response);
      if (!response.ok) throw new McpClientError("unreachable");
    },
    async close() {
      if (!sessionId) return;
      // Encerrar a sessão é cortesia: a falha não importa.
      try {
        const response = await deps.fetch(target.url, {
          method: "DELETE",
          headers: headers(),
          signal: AbortSignal.timeout(5_000),
        });
        await cancel(response);
      } catch {
        /* Ignorada. */
      }
    },
  };
}

/**
 * SSE legado (MCP 2024-11-05): um `GET` abre o fluxo, o primeiro evento `endpoint` diz onde postar, e as respostas
 * chegam pelo fluxo como eventos `message`. O endereço de postagem precisa ser da mesma origem.
 */
async function legacySseChannel(deps: McpClientDeps, target: McpTarget): Promise<Channel> {
  const timeout = deps.timeoutMs ?? MCP_TIMEOUT_MS;
  const max = deps.maxResponseBytes ?? MAX_MCP_RESPONSE_BYTES;
  const controller = new AbortController();
  const base = new URL(target.url);
  const auth: Record<string, string> = target.authorization ? { authorization: target.authorization } : {};
  let response: Response;
  // O prazo vale até os cabeçalhos: o fluxo fica aberto pela sessão e cada pedido tem o próprio prazo.
  const headersTimer = setTimeout(() => controller.abort(), timeout);
  try {
    response = await deps.fetch(target.url, {
      method: "GET",
      headers: { accept: "text/event-stream", ...auth },
      signal: controller.signal,
    });
  } catch (error) {
    throw controller.signal.aborted ? new McpClientError("timeout") : failure(error);
  } finally {
    clearTimeout(headersTimer);
  }
  if (response.status === 401 || response.status === 403) {
    await cancel(response);
    throw new McpClientError("unauthorized");
  }
  const type = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!response.ok || !type.includes("text/event-stream") || !response.body) {
    await cancel(response);
    throw new McpClientError(response.ok ? "protocol" : "unreachable");
  }

  const pending = new Map<number, { resolve: (m: RpcMessage) => void; reject: (e: unknown) => void }>();
  let endpoint: string | null = null;
  let closed: McpClientError | null = null;
  let endpointReady: (value: string) => void = () => {};
  let endpointFailed: (error: unknown) => void = () => {};
  const endpointPromise = new Promise<string>((resolve, reject) => {
    endpointReady = resolve;
    endpointFailed = reject;
  });
  const shutdown = (error: McpClientError) => {
    if (closed) return;
    closed = error;
    endpointFailed(error);
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };

  // Lê o fluxo em segundo plano até ele acabar ou a sessão fechar.
  const events = sseEvents(response.body, max, max * 4);
  void (async () => {
    try {
      for await (const event of events) {
        if (event.event === "endpoint" && endpoint === null) {
          let url: URL;
          try {
            url = new URL(event.data.trim(), base);
          } catch {
            throw new McpClientError("protocol");
          }
          if (url.origin !== base.origin) throw new McpClientError("protocol");
          endpoint = url.href;
          endpointReady(endpoint);
        } else if (event.event === "message") {
          let messages: RpcMessage[];
          try {
            messages = rpcMessages(event.data);
          } catch {
            continue;
          }
          for (const message of messages) {
            if (typeof message.id !== "number") continue;
            const waiter = pending.get(message.id);
            if (!waiter) continue;
            pending.delete(message.id);
            waiter.resolve(message);
          }
        }
      }
      shutdown(new McpClientError("unreachable"));
    } catch (error) {
      shutdown(controller.signal.aborted ? new McpClientError("unreachable") : failure(error));
    }
  })();

  const withTimeout = <T>(promise: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new McpClientError("timeout")), timeout);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });

  const postUrl = await withTimeout(endpointPromise).catch((error: unknown) => {
    controller.abort();
    throw failure(error);
  });
  let nextId = 1;

  async function post(body: Record<string, unknown>) {
    let answer: Response;
    try {
      answer = await deps.fetch(postUrl, {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (error) {
      throw failure(error);
    }
    await cancel(answer);
    if (answer.status === 401 || answer.status === 403) throw new McpClientError("unauthorized");
    if (!answer.ok) throw new McpClientError("unreachable");
  }

  return {
    async request(method, params) {
      if (closed) throw closed;
      const id = nextId++;
      const reply = new Promise<RpcMessage>((resolve, reject) => pending.set(id, { resolve, reject }));
      reply.catch(() => {});
      try {
        await post({ jsonrpc: "2.0", id, method, params });
        return settle(await withTimeout(reply));
      } finally {
        pending.delete(id);
      }
    },
    async notify(method) {
      if (closed) throw closed;
      await post({ jsonrpc: "2.0", method });
    },
    async close() {
      controller.abort();
      await events.return(undefined).catch(() => {});
    },
  };
}

async function initialize(channel: Channel) {
  const result = await channel.request("initialize", {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: OAUTH_CLIENT_NAME, version: "1" },
  });
  if (typeof result.protocolVersion !== "string") throw new McpClientError("protocol");
  await channel.notify("notifications/initialized");
}

/**
 * Abre uma sessão MCP: tenta o transporte do conector e, se o Streamable HTTP for recusado com 400, 404 ou 405 no
 * `initialize`, o SSE legado.
 */
export async function openMcpSession(deps: McpClientDeps, target: McpTarget): Promise<McpSession> {
  let channel: Channel;
  let transport: McpTransport = target.transport;
  if (transport === "streamable_http") {
    const streamable = streamableChannel(deps, target);
    try {
      await initialize(streamable);
      streamable.started();
      channel = streamable;
    } catch (error) {
      if (!(error instanceof FallbackToSse)) throw failure(error);
      transport = "sse";
      channel = await legacySseChannel(deps, target);
      await initialize(channel).catch(async (e: unknown) => {
        await channel.close();
        throw failure(e);
      });
    }
  } else {
    channel = await legacySseChannel(deps, target);
    await initialize(channel).catch(async (e: unknown) => {
      await channel.close();
      throw failure(e);
    });
  }

  return {
    transport,
    async listTools() {
      const tools: McpListedTool[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page++) {
        const result = await channel.request("tools/list", cursor ? { cursor } : {});
        for (const tool of toolsOf(result)) {
          if (seen.has(tool.name) || tools.length >= MAX_CONNECTOR_TOOLS) continue;
          seen.add(tool.name);
          tools.push(tool);
        }
        const next = result.nextCursor;
        if (typeof next !== "string" || next === "" || next === cursor || tools.length >= MAX_CONNECTOR_TOOLS) break;
        cursor = next;
      }
      return tools;
    },
    async callTool(name, args) {
      return callResultOf(await channel.request("tools/call", { name, arguments: args }));
    },
    close: () => channel.close(),
  };
}

export interface ConnectorTarget {
  workspaceId: string;
  connectorId: string;
  url: string;
  transport: McpTransport;
  authKind: "none" | "oauth" | "api_key";
}

const CREDENTIAL_FAILURE: Record<Exclude<ConnectorCredential, { ok: true }>["code"], McpFailureCode> = {
  not_found: "not_ready",
  disabled: "not_ready",
  pending_auth: "not_ready",
  expired: "expired",
  unavailable: "unavailable",
};

/**
 * Abre uma sessão com a credencial do conector (Vault, com renovação por `tokens.ts`) e roda `work`. Se o servidor
 * recusar o token OAuth, renova uma vez e tenta de novo. A sessão sempre é fechada.
 */
export async function withConnectorSession<T>(
  deps: TokenDeps & { maxResponseBytes?: number },
  connector: ConnectorTarget,
  work: (session: McpSession) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const credential = await connectorCredential(
      deps,
      connector.workspaceId,
      connector.connectorId,
      attempt > 0 ? { forceRefresh: true } : {},
    );
    if (!credential.ok) throw new McpClientError(CREDENTIAL_FAILURE[credential.code]);
    let session: McpSession | undefined;
    try {
      session = await openMcpSession(deps, {
        url: connector.url,
        transport: connector.transport,
        authorization: credential.authorization,
      });
      return await work(session);
    } catch (error) {
      const failed = failure(error);
      if (failed.code === "unauthorized" && attempt === 0 && connector.authKind === "oauth") continue;
      throw failed;
    } finally {
      await session?.close().catch(() => {});
    }
  }
}
