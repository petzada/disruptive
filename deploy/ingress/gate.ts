// Destino local do Funnel (spec M2-01, "Separar Serve e Funnel").
//
// O Funnel publica só este processo. O socket de webhooks não serve UI, API, WS nem saúde.
// Cada rota pública é um receptor de webhook registrado aqui, que valida o provedor antes de agir.
// Sem receptor registrado, toda requisição recebe 404.

export const WEBHOOK_PREFIX = "/webhooks/";
export const DEFAULT_GATE_HOST = "127.0.0.1";
export const DEFAULT_GATE_PORT = 3100;
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
/** Cabeçalho das recusas. O ingress.sh só publica o Funnel se o destino se identificar com ele. */
export const GATE_HEADER = "x-disruptive-ingress";
export const GATE_HEADER_VALUE = "gate";
/** O destino só escuta no loopback; o Funnel chega a ele pelo tailscaled do host. */
export const LOOPBACK_HOSTS: readonly string[] = ["127.0.0.1", "::1"];

const MAX_TARGET_LENGTH = 512;
const MAX_REST_SEGMENTS = 4;
const PROVIDER_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const SEGMENT_PATTERN = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]{0,127}$/;

/** Contexto entregue ao receptor depois que o caminho foi aceito. */
export interface WebhookContext {
  /** Segmentos depois de `/webhooks/<provider>/`, por exemplo o token de caminho de quem não assina. */
  readonly rest: readonly string[];
  /** Corpo bruto, já limitado em tamanho. A assinatura HMAC do provedor é calculada sobre ele. */
  readonly body: Uint8Array;
  readonly headers: Headers;
}

/** Um receptor de webhook. Só `handle` produz efeitos, e só depois de `verify` aceitar. */
export interface WebhookReceiver {
  /** Nome do provedor no caminho: `/webhooks/<provider>/...`. Minúsculas, dígitos e hífen. */
  readonly provider: string;
  /** Quantos segmentos depois do provedor a rota aceita. Padrão: 0. */
  readonly restSegments?: number;
  /** Método aceito. Padrão: POST. GET só para documentos públicos sem corpo (o CIMD dos conectores). */
  readonly method?: "GET" | "POST";
  /** Validação do provedor (assinatura ou token de caminho). Sem validação, nada é tratado. */
  verify(context: WebhookContext): boolean | Promise<boolean>;
  handle(context: WebhookContext): Response | Promise<Response>;
}

export interface GateOptions {
  readonly receivers?: readonly WebhookReceiver[];
  readonly maxBodyBytes?: number;
}

export type TargetResult =
  | { readonly kind: "ok"; readonly provider: string; readonly rest: readonly string[] }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "outside" };

/**
 * Lê o alvo bruto da requisição (`/caminho`, sem host) sem normalizar nada.
 * Qualquer forma que dois interpretadores poderiam ler de jeitos diferentes é ambígua: codificação
 * percentual, barra invertida, segmentos `.` ou `..`, barras repetidas, consulta, fragmento, `;` ou
 * caracteres fora do conjunto não reservado.
 */
export function parseTarget(rawTarget: string): TargetResult {
  if (rawTarget.length === 0 || rawTarget.length > MAX_TARGET_LENGTH) return { kind: "ambiguous" };
  if (!rawTarget.startsWith("/")) return { kind: "ambiguous" };
  if (/[^A-Za-z0-9._~\-/]/.test(rawTarget)) return { kind: "ambiguous" };
  if (rawTarget.includes("//")) return { kind: "ambiguous" };

  const segments = rawTarget.slice(1).split("/");
  for (const segment of segments) {
    if (segment === "." || segment === "..") return { kind: "ambiguous" };
  }
  if (segments[0] !== "webhooks") return { kind: "outside" };

  const [, provider, ...rest] = segments;
  if (provider === undefined || !PROVIDER_PATTERN.test(provider)) return { kind: "ambiguous" };
  if (rest.length > MAX_REST_SEGMENTS) return { kind: "ambiguous" };
  for (const segment of rest) {
    if (!SEGMENT_PATTERN.test(segment)) return { kind: "ambiguous" };
  }
  return { kind: "ok", provider, rest };
}

/** Extrai o alvo bruto de `request.url` sem passar por `new URL`, que resolveria `..` e decodificaria. */
export function rawTargetOf(url: string): string {
  const match = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/.exec(url);
  const target = match ? url.slice(match[0].length) : url;
  return target.length === 0 ? "/" : target;
}

function refuse(status: 400 | 401 | 404 | 405 | 413 | 500, allow: "GET" | "POST" = "POST"): Response {
  const text: Record<typeof status, string> = {
    400: "bad request",
    401: "unauthorized",
    404: "not found",
    405: "method not allowed",
    413: "payload too large",
    500: "internal error",
  };
  const headers = new Headers({
    "cache-control": "no-store",
    "content-type": "text/plain; charset=utf-8",
    "x-content-type-options": "nosniff",
    [GATE_HEADER]: GATE_HEADER_VALUE,
  });
  if (status === 405) headers.set("allow", allow);
  return new Response(text[status], { status, headers });
}

async function readLimited(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    if (!/^\d+$/.test(declared) || Number(declared) > maxBytes) return null;
  }
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** Cria o tratador do destino público. Puro: não abre porta nem fala com a aplicação. */
export function createGate(options: GateOptions = {}): (request: Request) => Promise<Response> {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const receivers = new Map<string, WebhookReceiver>();
  for (const receiver of options.receivers ?? []) {
    if (!PROVIDER_PATTERN.test(receiver.provider)) {
      throw new Error(`provedor inválido: ${receiver.provider}`);
    }
    if (receivers.has(receiver.provider)) throw new Error(`provedor repetido: ${receiver.provider}`);
    receivers.set(receiver.provider, receiver);
  }

  return async (request) => {
    // Até haver receptor, o ingresso público não tem rota nenhuma.
    if (receivers.size === 0) return refuse(404);

    // WebSocket e troca de protocolo nunca passam pelo ingresso público.
    if (request.headers.has("upgrade")) return refuse(400);

    const target = parseTarget(rawTargetOf(request.url));
    if (target.kind === "ambiguous") return refuse(400);
    if (target.kind === "outside") return refuse(404);

    const receiver = receivers.get(target.provider);
    if (receiver === undefined || target.rest.length !== (receiver.restSegments ?? 0)) return refuse(404);
    const method = receiver.method ?? "POST";
    if (request.method !== method) return refuse(405, method);

    const body = await readLimited(request, maxBodyBytes);
    if (body === null) return refuse(413);

    const context: WebhookContext = { rest: target.rest, body, headers: request.headers };
    try {
      if ((await receiver.verify(context)) !== true) return refuse(401);
      return await receiver.handle(context);
    } catch {
      // Sem stack, valor rejeitado ou texto do provedor na resposta.
      return refuse(500);
    }
  };
}

export interface StartGateOptions extends GateOptions {
  readonly hostname?: string;
  readonly port?: number;
}

/** Abre o destino, sempre no loopback. O Funnel chega por `tailscale funnel` no host. */
export function startGate(options: StartGateOptions = {}) {
  const hostname = options.hostname ?? DEFAULT_GATE_HOST;
  if (!LOOPBACK_HOSTS.includes(hostname)) throw new Error("o destino do Funnel só escuta no loopback");
  const handler = createGate(options);
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  return Bun.serve({
    hostname,
    port: options.port ?? DEFAULT_GATE_PORT,
    // Folga para o cabeçalho; o limite real do corpo é aplicado no tratador.
    maxRequestBodySize: maxBodyBytes + 1,
    development: false,
    fetch: handler,
    error: () => refuse(500),
  });
}

function portFromEnv(value: string | undefined): number {
  if (value === undefined || value === "") return DEFAULT_GATE_PORT;
  if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error("INGRESS_GATE_PORT inválida");
  }
  return Number(value);
}

// O listener confere a assinatura sobre os bytes originais antes de qualquer disparo.
// O destino e os cabeçalhos são fixos, sem URL, cookies ou credenciais do solicitante.
export function routineReceiver(provider: "github" | "routines"): WebhookReceiver {
  return {
    provider,
    restSegments: 1,
    verify: ({ rest }) => /^[a-f0-9-]{36}$/i.test(rest[0] ?? ""),
    async handle({ headers, rest, body }) {
      const signed = new Headers();
      for (const key of [
        "x-hub-signature-256",
        "x-github-delivery",
        "x-github-event",
        "webhook-id",
        "webhook-timestamp",
        "webhook-signature",
      ]) {
        const value = headers.get(key);
        if (value) signed.set(key, value);
      }
      const ip = headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
      if (ip) signed.set("x-gate-ip", ip);
      const response = await fetch(`http://localhost/webhooks/${provider}/${rest[0]}`, {
        unix: "/run/webhooks/listener.sock",
        method: "POST",
        headers: signed,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      return new Response(null, { status: response.status, headers: { [GATE_HEADER]: GATE_HEADER_VALUE } });
    },
  };
}

/**
 * Documento CIMD dos conectores MCP (#283): `GET /webhooks/oauth/client-metadata.json`. Público por definição (o
 * servidor de autorização busca o `client_id`), sem corpo de pedido, cabeçalho repassado ou dado de workspace.
 */
export function oauthMetadataReceiver(): WebhookReceiver {
  return {
    provider: "oauth",
    restSegments: 1,
    method: "GET",
    verify: ({ rest, body }) => rest[0] === "client-metadata.json" && body.byteLength === 0,
    async handle() {
      const response = await fetch("http://localhost/webhooks/oauth/client-metadata.json", {
        unix: "/run/webhooks/listener.sock",
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      const headers = new Headers({
        "cache-control": response.ok ? "public, max-age=300" : "no-store",
        "x-content-type-options": "nosniff",
        [GATE_HEADER]: GATE_HEADER_VALUE,
      });
      if (!response.ok) return new Response(null, { status: response.status === 429 ? 429 : 404, headers });
      headers.set("content-type", "application/json");
      const text = await response.text();
      if (text.length > 8192) return new Response(null, { status: 500, headers });
      return new Response(text, { status: 200, headers });
    },
  };
}

/** Corpo máximo do webhook do WhatsApp (spec M4-03 §Regras 1). */
export const WHATSAPP_MAX_BODY_BYTES = 256 * 1024;
const WHATSAPP_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Webhook do WhatsMiau (#290): `POST /webhooks/whatsapp/<token>`. O WhatsMiau não assina; o token de 32 bytes no
 * caminho é a credencial, conferido pelo listener (SHA-256 em tempo constante). Aqui só a forma do token: um token
 * malformado recebe o mesmo 404 de um token desconhecido, sem chegar ao listener, para a resposta não distinguir os
 * dois. Só o corpo e o IP de origem seguem; nenhum outro cabeçalho é repassado, e o token nunca é registrado.
 */
export function whatsappReceiver(): WebhookReceiver {
  return {
    provider: "whatsapp",
    restSegments: 1,
    // A forma é conferida em `handle`, para a recusa ser o 404 uniforme (e não o 401 do gate).
    verify: () => true,
    async handle({ headers, rest, body }) {
      const done = (status: number) =>
        new Response(null, { status, headers: { "cache-control": "no-store", [GATE_HEADER]: GATE_HEADER_VALUE } });
      const token = rest[0] ?? "";
      if (!WHATSAPP_TOKEN.test(token)) return done(404);
      if (body.byteLength > WHATSAPP_MAX_BODY_BYTES) return done(413);
      const forward = new Headers({ "content-type": "application/json" });
      const ip = headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
      if (ip) forward.set("x-gate-ip", ip);
      const response = await fetch(`http://localhost/webhooks/whatsapp/${token}`, {
        unix: "/run/webhooks/listener.sock",
        method: "POST",
        headers: forward,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      return done(response.status);
    },
  };
}

if (import.meta.main) {
  // Sem variável de host: o ponto de entrada nunca escuta fora do loopback.
  const server = startGate({
    port: portFromEnv(process.env.INGRESS_GATE_PORT),
    // O maior corpo aceito é o do WhatsApp; o listener aplica o limite de cada rota (64 KB nas rotinas).
    maxBodyBytes: WHATSAPP_MAX_BODY_BYTES,
    receivers: [routineReceiver("github"), routineReceiver("routines"), oauthMetadataReceiver(), whatsappReceiver()],
  });
  console.log(JSON.stringify({ msg: "ingress gate listening", port: server.port, receivers: 4 }));
}
