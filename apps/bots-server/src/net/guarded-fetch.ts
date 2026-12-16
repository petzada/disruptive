/**
 * Saída protegida do servidor para a internet (spec M4-01 §Regras de segurança 2; issue #282).
 *
 * Toda chamada do `bots-server` a terceiros (Web Push, sondagem e OAuth de MCP, `tools/list` e `tools/call`, e-mail)
 * passa por aqui. Mesmas regras de bloqueio de `apps/egress-proxy/src/{address,target}.ts`:
 * - só `https://`, sem credenciais na URL, porta 443 por padrão (outras só se o chamador permitir);
 * - recusa nomes internos (`localhost`, `*.local`, `*.internal`, `*.lan`, `*.home.arpa`, `*.test`, `*.example`,
 *   `*.invalid` e nomes de um rótulo só, como os serviços do compose);
 * - resolve o nome e recusa se QUALQUER endereço for privado, loopback, CGNAT/tailnet (100.64.0.0/10), link-local,
 *   metadata (169.254.169.254), multicast, documentação ou reservado, em IPv4, IPv6 (só unicast global: ULA, inclusive
 *   a da tailnet, fica fora) e IPv4 mapeado em IPv6;
 * - redirecionamento nunca é seguido sozinho: cada `Location` passa pela mesma checagem, até um limite;
 * - com `proxy` configurado (`EGRESS_SERVER_PROXY`, serviço `egress-server`), a conexão sai pelo proxy de saída, que
 *   confere o destino de novo depois de resolver (fecha a janela de DNS rebinding entre a checagem e a conexão).
 *
 * Nunca registra a URL, cabeçalhos, corpo nem texto do provedor: uma recusa é um código curto.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const MAX_URL_LENGTH = 2048;
export const DEFAULT_MAX_REDIRECTS = 5;
export const DEFAULT_RESOLVE_TIMEOUT_MS = 5_000;

/** Faixas IPv4 nunca alcançáveis: [rede, tamanho do prefixo]. */
const BLOCKED_V4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "esta rede"
  ["10.0.0.0", 8], // privada
  ["100.64.0.0", 10], // CGNAT, inclusive a tailnet
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, inclusive o metadata da nuvem
  ["172.16.0.0", 12], // privada (redes do Docker)
  ["192.0.0.0", 24], // atribuições do IETF
  ["192.0.2.0", 24], // documentação
  ["192.88.99.0", 24], // relay 6to4
  ["192.168.0.0", 16], // privada
  ["198.18.0.0", 15], // benchmark
  ["198.51.100.0", 24], // documentação
  ["203.0.113.0", 24], // documentação
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reservada e broadcast
];

function v4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value;
}

const BLOCKED_V4_INT = BLOCKED_V4.map(([network, bits]) => {
  const base = v4ToInt(network) ?? 0;
  return [base, base + 2 ** (32 - bits)] as const;
});

function isBlockedV4(ip: string): boolean {
  const value = v4ToInt(ip);
  if (value === null) return true;
  return BLOCKED_V4_INT.some(([start, end]) => value >= start && value < end);
}

type Ipv6Groups = [number, number, number, number, number, number, number, number];

function ipv6Groups(ip: string): Ipv6Groups | null {
  let s = ip;
  const dotted = /:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (dotted) {
    const [b0 = 0, b1 = 0, b2 = 0, b3 = 0] = dotted.slice(1, 5).map(Number);
    if ([b0, b1, b2, b3].some((n) => n > 255)) return null;
    s = `${s.slice(0, dotted.index + 1)}${((b0 << 8) | b1).toString(16)}:${((b2 << 8) | b3).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) =>
    part === "" ? [] : part.split(":").map((x) => (/^[0-9a-f]{1,4}$/.test(x) ? Number.parseInt(x, 16) : Number.NaN));
  const head = parse(halves[0] ?? "");
  const tail = halves.length === 2 ? parse(halves[1] ?? "") : [];
  if (halves.length === 2 && head.length + tail.length > 7) return null;
  const groups =
    halves.length === 2 ? [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail] : head;
  if (groups.length !== 8 || groups.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
  return groups as Ipv6Groups;
}

function isBlockedV6(ip: string): boolean {
  const g = ipv6Groups(ip);
  if (!g) return true;
  const zero80 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  if (zero80 && g[5] === 0xffff) return isBlockedV4(`${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`);
  // Só unicast global (2000::/3): ULA (fc00::/7, inclusive a tailnet), link-local, loopback e multicast ficam fora.
  if ((g[0] & 0xe000) !== 0x2000) return true;
  if (g[0] === 0x2001 && g[1] < 0x0200) return true; // Teredo, ORCHID e afins
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentação
  if (g[0] === 0x2002) return true; // 6to4
  if (g[0] === 0x3fff && g[1] < 0x1000) return true; // documentação (RFC 9637)
  return false;
}

/** Verdadeiro quando o endereço IP literal não pode ser alcançado (ou não é um IP válido). */
export function isBlockedAddress(address: string): boolean {
  let ip = address.trim().toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  if (ip.includes("%")) return true;
  const family = isIP(ip);
  if (family === 4) return isBlockedV4(ip);
  if (family === 6) return isBlockedV6(ip);
  return true;
}

const HOST_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".test", ".example", ".invalid"];

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type DnsResolve = (host: string) => Promise<ResolvedAddress[]>;

export const resolveSystem: DnsResolve = (host) => lookup(host, { all: true, verbatim: true });

export type TargetRefusal = "invalid_url" | "blocked" | "unreachable";

export type TargetCheck =
  | { ok: true; url: URL; address: string; family: number }
  | { ok: false; reason: TargetRefusal };

export interface TargetOptions {
  resolve?: DnsResolve;
  resolveTimeoutMs?: number;
  /** Portas aceitas além da padrão do HTTPS. Padrão: só 443. */
  allowedPorts?: ReadonlySet<number>;
  /** Esquemas aceitos. Padrão: só `https:` (o Firecrawl, spec M4-04, aceita também `http:` na porta 80). */
  allowedProtocols?: ReadonlySet<string>;
}

const HTTPS_ONLY: ReadonlySet<string> = new Set(["https:"]);

function normalizeHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("resolve_timeout")), ms);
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
}

/**
 * Checagem síncrona da forma da URL e do host (sem DNS): esquema permitido (padrão só HTTPS), porta permitida, sem
 * credenciais, não local.
 */
export function parsePublicUrl(
  raw: string,
  allowedPorts: ReadonlySet<number> = new Set([443]),
  allowedProtocols: ReadonlySet<string> = HTTPS_ONLY,
): { ok: true; url: URL; host: string } | { ok: false; reason: "invalid_url" | "blocked" } {
  if (raw.length === 0 || raw.length > MAX_URL_LENGTH) return { ok: false, reason: "invalid_url" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (!allowedProtocols.has(url.protocol)) return { ok: false, reason: "invalid_url" };
  if (url.username !== "" || url.password !== "") return { ok: false, reason: "invalid_url" };
  if (url.port !== "" && !allowedPorts.has(Number(url.port))) return { ok: false, reason: "blocked" };
  // `http:` sem porta é a 80, que precisa estar na lista (a 443 do HTTPS continua implícita).
  if (url.protocol === "http:" && url.port === "" && !allowedPorts.has(80)) return { ok: false, reason: "blocked" };
  const host = normalizeHost(url.hostname);
  if (host === "" || host.includes("%")) return { ok: false, reason: "blocked" };
  if (isIP(host)) return isBlockedAddress(host) ? { ok: false, reason: "blocked" } : { ok: true, url, host };
  if (host === "localhost" || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix)))
    return { ok: false, reason: "blocked" };
  if (!HOST_NAME.test(host)) return { ok: false, reason: "blocked" };
  return { ok: true, url, host };
}

/** Confere a URL e resolve o nome: recusa se qualquer endereço for interno. */
export async function checkTarget(raw: string, options: TargetOptions = {}): Promise<TargetCheck> {
  const parsed = parsePublicUrl(raw, options.allowedPorts, options.allowedProtocols);
  if (!parsed.ok) return parsed;
  const { url, host } = parsed;
  const literal = isIP(host);
  if (literal) return { ok: true, url, address: host, family: literal };
  let addresses: ResolvedAddress[];
  try {
    addresses = await withTimeout(
      (options.resolve ?? resolveSystem)(host),
      options.resolveTimeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS,
    );
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  if (addresses.length === 0) return { ok: false, reason: "unreachable" };
  if (addresses.some((a) => isBlockedAddress(a.address) || isIP(a.address) !== a.family))
    return { ok: false, reason: "blocked" };
  const pinned = addresses.find((a) => a.family === 4) ?? addresses[0];
  if (!pinned) return { ok: false, reason: "unreachable" };
  return { ok: true, url, address: pinned.address, family: pinned.family };
}

/** Recusa da saída protegida. A mensagem é só o código: nunca a URL nem texto do provedor. */
export class GuardedFetchError extends Error {
  constructor(readonly code: TargetRefusal | "too_many_redirects" | "invalid_redirect") {
    super(code);
    this.name = "GuardedFetchError";
  }
}

/** Chamada efetiva: `fetch` do Bun, que aceita `proxy`. Injetável nos testes. */
export type RawFetch = (url: string, init: RequestInit & { proxy?: string }) => Promise<Response>;

export interface GuardedFetchOptions extends TargetOptions {
  /** URL do proxy de saída (`http://egress-server:3128`). Ausente: conexão direta depois da checagem. */
  proxy?: string;
  maxRedirects?: number;
  fetch?: RawFetch;
}

export type GuardedFetch = (url: string, init?: RequestInit) => Promise<Response>;

const PROXY_URL = /^http:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?:\d{1,5}\/?$/;

/** Valida a URL do proxy de saída vinda da configuração. Vazia: sem proxy. */
export function egressProxyFromEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") return undefined;
  if (!PROXY_URL.test(trimmed)) throw new Error("EGRESS_SERVER_PROXY inválido: use http://host:porta");
  return trimmed;
}

const REDIRECT = new Set([301, 302, 303, 307, 308]);

/**
 * Cria o `fetch` protegido. Cada salto (pedido inicial e cada redirecionamento) passa pela checagem de destino antes
 * de qualquer conexão; `303` (e `301`/`302` de um POST) seguem como GET sem corpo, como o navegador.
 */
export function createGuardedFetch(options: GuardedFetchOptions = {}): GuardedFetch {
  const raw: RawFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  return async (input, init = {}) => {
    let url = input;
    let request: RequestInit = { ...init };
    for (let hop = 0; ; hop++) {
      const target = await checkTarget(url, options);
      if (!target.ok) throw new GuardedFetchError(target.reason);
      const response = await raw(target.url.href, {
        ...request,
        redirect: "manual",
        ...(options.proxy !== undefined ? { proxy: options.proxy } : {}),
      });
      if (!REDIRECT.has(response.status)) return response;
      const location = response.headers.get("location");
      // O corpo do redirecionamento nunca é lido.
      await response.body?.cancel().catch(() => {});
      if (!location) throw new GuardedFetchError("invalid_redirect");
      if (hop >= maxRedirects) throw new GuardedFetchError("too_many_redirects");
      let next: URL;
      try {
        next = new URL(location, target.url);
      } catch {
        throw new GuardedFetchError("invalid_redirect");
      }
      const method = (request.method ?? "GET").toUpperCase();
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
        const { body: _body, ...rest } = request;
        request = { ...rest, method: "GET" };
      }
      // Credenciais nunca seguem para outra origem.
      if (next.origin !== target.url.origin && request.headers !== undefined) {
        const headers = new Headers(request.headers);
        headers.delete("authorization");
        headers.delete("cookie");
        request = { ...request, headers };
      }
      url = next.href;
    }
  };
}
