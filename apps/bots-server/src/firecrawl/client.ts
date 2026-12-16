/**
 * Cliente do Firecrawl self-host (spec M4-04 §[4.4.1], issue #293).
 *
 * O Firecrawl roda no compose (`firecrawl-api`, rede interna `crawl`) e sai para a internet só pelo proxy de saída
 * (rede `crawl-proxy`, alias `egress`). Este cliente é a primeira das duas barreiras: antes de qualquer pedido ao
 * Firecrawl, a URL alvo passa pela mesma regra de destino da `net/guarded-fetch.ts` (só `http`/`https`, portas 80 e
 * 443, sem usuário e senha, host público depois de resolver). URL recusada nunca chega ao Firecrawl (comportamento do
 * guard de URL pública do DougBot, ADR doug-0068).
 *
 * Falha fechada e sem texto de terceiros: toda falha é um `FirecrawlError` com um código curto (`blocked_target`,
 * `firecrawl_unavailable`, `timeout`, `rate_limited`). Nunca registra a URL, o caminho nem o conteúdo.
 */
import {
  type FirecrawlFailureCode,
  WEB_CALL_MAX_BYTES,
  WEB_CRAWL_MAX_PAGES,
  WEB_CRAWL_TIMEOUT_MS,
  WEB_PAGE_MAX_BYTES,
  WEB_READ_TIMEOUT_MS,
  type WebCrawlResult,
  type WebPage,
} from "../../../../packages/contracts/src/bots/firecrawl.ts";
import { checkTarget, type DnsResolve, parsePublicUrl } from "../net/guarded-fetch.ts";

export const WEB_ALLOWED_PORTS: ReadonlySet<number> = new Set([80, 443]);
export const WEB_ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);

/** Resposta do Firecrawl acima disso não é lida (proteção de memória); a chamada falha fechada. */
export const FIRECRAWL_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;
/** Intervalo entre consultas ao job de crawl. */
export const CRAWL_POLL_MS = 2_000;
/** `includePaths`: no máximo 20 padrões de até 200 caracteres. */
export const INCLUDE_PATHS_MAX = 20;
export const INCLUDE_PATH_MAX_LENGTH = 200;
/** Folga entre o prazo dado ao Firecrawl e o nosso, para ele responder o próprio prazo antes de cortarmos. */
const FIRECRAWL_TIMEOUT_MARGIN_MS = 5_000;

export class FirecrawlError extends Error {
  constructor(readonly code: FirecrawlFailureCode) {
    super(code);
    this.name = "FirecrawlError";
  }
}

export type FirecrawlFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface FirecrawlLimits {
  pageMaxBytes: number;
  callMaxBytes: number;
  crawlMaxPages: number;
  readTimeoutMs: number;
  crawlTimeoutMs: number;
  responseMaxBytes: number;
}

export const DEFAULT_FIRECRAWL_LIMITS: FirecrawlLimits = {
  pageMaxBytes: WEB_PAGE_MAX_BYTES,
  callMaxBytes: WEB_CALL_MAX_BYTES,
  crawlMaxPages: WEB_CRAWL_MAX_PAGES,
  readTimeoutMs: WEB_READ_TIMEOUT_MS,
  crawlTimeoutMs: WEB_CRAWL_TIMEOUT_MS,
  responseMaxBytes: FIRECRAWL_RESPONSE_MAX_BYTES,
};

export interface FirecrawlClientOptions {
  /** Endereço interno do Firecrawl (`FIRECRAWL_URL`, `http://firecrawl-api:3002`). */
  baseUrl: string;
  /** Pedido ao Firecrawl (rede interna, nunca pela saída protegida). Injetável nos testes. */
  fetch?: FirecrawlFetch;
  /** Resolvedor de DNS da checagem de destino. Injetável nos testes. */
  resolve?: DnsResolve;
  limits?: Partial<FirecrawlLimits>;
  pollIntervalMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface ScrapeOptions {
  signal?: AbortSignal;
}

export interface CrawlOptions {
  /** 1 a 20 (padrão 20). */
  limit?: number;
  /** Padrões de caminho do Firecrawl (expressões regulares sobre o caminho). */
  includePaths?: readonly string[];
  signal?: AbortSignal;
}

export interface FirecrawlClient {
  scrape(url: string, options?: ScrapeOptions): Promise<WebPage>;
  crawl(url: string, options?: CrawlOptions): Promise<WebCrawlResult>;
}

const BASE_URL = /^https?:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?\/?$/;

/** Valida `FIRECRAWL_URL` (serviço interno, sem credenciais nem caminho). Vazia: sem Firecrawl. */
export function firecrawlUrlFromEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") return undefined;
  if (!BASE_URL.test(trimmed)) throw new Error("FIRECRAWL_URL inválida: use http://host:porta");
  return trimmed.replace(/\/$/, "");
}

/** Corta o texto em até `maxBytes` bytes de UTF-8, sem partir um caractere. */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return { text, truncated: false };
  let end = Math.max(0, maxBytes);
  // Recua até o início de um caractere (byte que não é de continuação, 10xxxxxx).
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return { text: new TextDecoder().decode(bytes.subarray(0, end)), truncated: true };
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Host normalizado (minúsculas, sem colchetes nem ponto final) para comparar páginas do mesmo site. */
function hostOf(url: URL): string {
  return url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

const sleepWithSignal = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

interface FirecrawlDocument {
  markdown?: unknown;
  metadata?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Lê o corpo como JSON com limite de bytes. Corpo grande demais ou inválido: falha fechada. */
async function readJson(response: Response, maxBytes: number): Promise<Record<string, unknown>> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new FirecrawlError("firecrawl_unavailable");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new FirecrawlError("firecrawl_unavailable");
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new FirecrawlError("firecrawl_unavailable");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new FirecrawlError("firecrawl_unavailable");
  }
  if (!isRecord(parsed)) throw new FirecrawlError("firecrawl_unavailable");
  return parsed;
}

/** Código curto para uma resposta de erro do Firecrawl. O texto dela nunca é repassado. */
function failureForStatus(status: number): FirecrawlError {
  if (status === 429) return new FirecrawlError("rate_limited");
  if (status === 408 || status === 504) return new FirecrawlError("timeout");
  return new FirecrawlError("firecrawl_unavailable");
}

export function createFirecrawlClient(options: FirecrawlClientOptions): FirecrawlClient {
  const base = firecrawlUrlFromEnv(options.baseUrl);
  if (base === undefined) throw new Error("FIRECRAWL_URL ausente");
  const baseOrigin = new URL(base).origin;
  const rawFetch: FirecrawlFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const limits: FirecrawlLimits = { ...DEFAULT_FIRECRAWL_LIMITS, ...options.limits };
  const pollMs = options.pollIntervalMs ?? CRAWL_POLL_MS;
  const sleep = options.sleep ?? sleepWithSignal;

  /** A primeira barreira: forma da URL e destino público depois de resolver. Recusa vira `blocked_target`. */
  async function guard(raw: string): Promise<URL> {
    if (typeof raw !== "string") throw new FirecrawlError("blocked_target");
    const target = await checkTarget(raw, {
      allowedPorts: WEB_ALLOWED_PORTS,
      allowedProtocols: WEB_ALLOWED_PROTOCOLS,
      ...(options.resolve !== undefined ? { resolve: options.resolve } : {}),
    });
    // Nome que não resolve também não chega ao Firecrawl: sem endereço conferido, não há destino público.
    if (!target.ok) throw new FirecrawlError("blocked_target");
    return target.url;
  }

  /** Página devolvida pelo Firecrawl: a URL final precisa continuar pública (sem DNS: o proxy confere de novo). */
  function pageUrl(doc: FirecrawlDocument, fallback: URL): URL | null {
    const meta: Record<string, unknown> = isRecord(doc.metadata) ? doc.metadata : {};
    const candidate =
      typeof meta.url === "string" ? meta.url : typeof meta.sourceURL === "string" ? meta.sourceURL : fallback.href;
    const parsed = parsePublicUrl(candidate, WEB_ALLOWED_PORTS, WEB_ALLOWED_PROTOCOLS);
    return parsed.ok ? parsed.url : null;
  }

  function toPage(doc: FirecrawlDocument, url: URL, maxBytes: number): WebPage {
    const markdown = typeof doc.markdown === "string" ? doc.markdown : "";
    const cut = truncateUtf8(markdown, maxBytes);
    const meta: Record<string, unknown> = isRecord(doc.metadata) ? doc.metadata : {};
    const title =
      typeof meta.title === "string" && meta.title.trim() !== "" ? meta.title.trim().slice(0, 500) : undefined;
    return { url: url.href, ...(title !== undefined ? { title } : {}), markdown: cut.text, truncated: cut.truncated };
  }

  /** Um pedido ao Firecrawl com prazo. Erro de rede vira `firecrawl_unavailable`; prazo esgotado, `timeout`. */
  async function call(
    path: string,
    init: RequestInit,
    signal: AbortSignal,
    deadline: AbortSignal,
  ): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await rawFetch(path.startsWith("http") ? path : `${base}${path}`, {
        ...init,
        redirect: "manual",
        signal,
      });
    } catch {
      if (deadline.aborted) throw new FirecrawlError("timeout");
      throw new FirecrawlError("firecrawl_unavailable");
    }
    if (response.status < 200 || response.status >= 300) {
      await response.body?.cancel().catch(() => {});
      throw failureForStatus(response.status);
    }
    try {
      return await readJson(response, limits.responseMaxBytes);
    } catch (error) {
      if (deadline.aborted) throw new FirecrawlError("timeout");
      throw error;
    }
  }

  function signals(timeoutMs: number, outer: AbortSignal | undefined) {
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = outer ? AbortSignal.any([deadline, outer]) : deadline;
    return { deadline, signal };
  }

  function json(body: unknown): RequestInit {
    return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  }

  async function scrape(raw: string, scrapeOptions: ScrapeOptions = {}): Promise<WebPage> {
    const target = await guard(raw);
    const { deadline, signal } = signals(limits.readTimeoutMs, scrapeOptions.signal);
    const body = await call(
      "/v2/scrape",
      json({
        url: target.href,
        formats: ["markdown"],
        onlyMainContent: true,
        removeBase64Images: true,
        timeout: Math.max(1_000, limits.readTimeoutMs - FIRECRAWL_TIMEOUT_MARGIN_MS),
      }),
      signal,
      deadline,
    );
    if (body.success !== true || !isRecord(body.data)) throw new FirecrawlError("firecrawl_unavailable");
    const doc = body.data as FirecrawlDocument;
    const url = pageUrl(doc, target);
    // A página final (depois de redirecionamentos) saiu do que é público: nada do conteúdo é entregue.
    if (url === null) throw new FirecrawlError("blocked_target");
    return toPage(doc, url, Math.min(limits.pageMaxBytes, limits.callMaxBytes));
  }

  async function crawl(raw: string, crawlOptions: CrawlOptions = {}): Promise<WebCrawlResult> {
    const limit = crawlOptions.limit ?? limits.crawlMaxPages;
    if (!Number.isInteger(limit) || limit < 1 || limit > limits.crawlMaxPages) throw new RangeError("invalid_input");
    const includePaths = crawlOptions.includePaths ?? [];
    if (
      includePaths.length > INCLUDE_PATHS_MAX ||
      includePaths.some(
        (p) => typeof p !== "string" || p.length === 0 || p.length > INCLUDE_PATH_MAX_LENGTH || /[\p{Cc}]/u.test(p),
      )
    )
      throw new RangeError("invalid_input");
    const target = await guard(raw);
    const startHost = hostOf(target);
    const { deadline, signal } = signals(limits.crawlTimeoutMs, crawlOptions.signal);

    const started = await call(
      "/v2/crawl",
      json({
        url: target.href,
        limit,
        ...(includePaths.length > 0 ? { includePaths: [...includePaths] } : {}),
        // Só o host inicial: sem subdomínios, sem links externos e sem subir para o domínio todo.
        crawlEntireDomain: false,
        allowSubdomains: false,
        allowExternalLinks: false,
        scrapeOptions: { formats: ["markdown"], onlyMainContent: true, removeBase64Images: true },
      }),
      signal,
      deadline,
    );
    const id = started.id;
    if (started.success !== true || typeof id !== "string" || !/^[0-9a-f-]{8,64}$/i.test(id))
      throw new FirecrawlError("firecrawl_unavailable");
    const statusPath = `/v2/crawl/${id}`;

    const cancel = () => {
      // Melhor esforço: o job não segue ocupando o Firecrawl depois do nosso prazo.
      void rawFetch(`${base}${statusPath}`, { method: "DELETE", signal: AbortSignal.timeout(5_000) })
        .then((r) => r.body?.cancel())
        .catch(() => {});
    };

    try {
      let status: Record<string, unknown>;
      for (;;) {
        status = await call(statusPath, { method: "GET" }, signal, deadline);
        const state = status.status;
        if (state === "completed") break;
        if (state === "failed" || state === "cancelled" || status.success === false)
          throw new FirecrawlError("firecrawl_unavailable");
        try {
          await sleep(pollMs, signal);
        } catch {
          throw new FirecrawlError(deadline.aborted ? "timeout" : "firecrawl_unavailable");
        }
      }

      const pages: WebPage[] = [];
      let truncated = false;
      let used = 0;
      let current: Record<string, unknown> | null = status;
      collect: while (current !== null) {
        const docs = Array.isArray(current.data) ? (current.data as unknown[]) : [];
        for (const raw of docs) {
          if (!isRecord(raw)) continue;
          const doc = raw as FirecrawlDocument;
          const url = pageUrl(doc, target);
          // Defesa em profundidade: nunca entrega página de outro host, mesmo que o Firecrawl tenha saído dele.
          if (url === null || hostOf(url) !== startHost) continue;
          if (pages.length >= limit) {
            truncated = true;
            break collect;
          }
          const remaining = limits.callMaxBytes - used;
          if (remaining <= 0) {
            truncated = true;
            break collect;
          }
          const page = toPage(doc, url, Math.min(limits.pageMaxBytes, remaining));
          pages.push(page);
          used += byteLength(page.markdown);
          if (page.truncated) truncated = true;
        }
        // Páginas seguintes do resultado: só no próprio Firecrawl e no mesmo job.
        const next = current.next;
        if (typeof next !== "string" || next === "") break;
        let nextUrl: URL;
        try {
          nextUrl = new URL(next, base);
        } catch {
          truncated = true;
          break;
        }
        if (nextUrl.origin !== baseOrigin || !nextUrl.pathname.startsWith(statusPath)) {
          truncated = true;
          break;
        }
        current = await call(`${base}${nextUrl.pathname}${nextUrl.search}`, { method: "GET" }, signal, deadline);
      }
      return { pages, truncated };
    } catch (error) {
      if (error instanceof FirecrawlError && error.code === "timeout") cancel();
      throw error;
    }
  }

  return { scrape, crawl };
}
