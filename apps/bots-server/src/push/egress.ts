/**
 * Validação de destino de Web Push pelo controle de saída (spec M2-10, issue #184).
 *
 * Aplica as mesmas regras de bloqueio de `apps/egress-proxy/src/{address,target}.ts`:
 * - apenas `https://` na porta padrão (443), sem credenciais na URL;
 * - recusa nomes internos (`localhost`, `*.local`, `*.internal`, `*.lan`, `*.home.arpa`, `*.test`, `*.example`,
 *   `*.invalid` e nomes de um rótulo só);
 * - resolve todos os endereços do host e recusa se qualquer um for privado, loopback, CGNAT/tailnet, link-local,
 *   metadata, multicast, documentação ou reservado (IPv4, IPv6 e IPv4 mapeado em IPv6).
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const MAX_ENDPOINT_LENGTH = 2048;

const BLOCKED_V4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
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
  const size = 2 ** (32 - bits);
  return [base, base + size] as const;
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
  if (zero80 && g[5] === 0xffff) {
    return isBlockedV4(`${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`);
  }
  if ((g[0] & 0xe000) !== 0x2000) return true;
  if (g[0] === 0x2001 && g[1] < 0x0200) return true;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  if (g[0] === 0x2002) return true;
  if (g[0] === 0x3fff && g[1] < 0x1000) return true;
  return false;
}

export function isBlockedPushAddress(address: string): boolean {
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

export type PushDnsResolve = (host: string) => Promise<ResolvedAddress[]>;

export const resolvePushSystem: PushDnsResolve = (host) => lookup(host, { all: true, verbatim: true });

export type PushEndpointCheck =
  | { ok: true; url: URL; address: string; family: number }
  | { ok: false; reason: "invalid_url" | "blocked" | "unreachable" };

export interface ValidatePushEndpointOptions {
  resolve?: PushDnsResolve;
  resolveTimeoutMs?: number;
}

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

/** Validação síncrona da forma da URL e do host (sem DNS): HTTPS, porta 443, sem credenciais, não local. */
export function parsePublicPushUrl(
  rawEndpoint: string,
): { ok: true; url: URL; host: string } | { ok: false; reason: "invalid_url" | "blocked" } {
  if (rawEndpoint.length === 0 || rawEndpoint.length > MAX_ENDPOINT_LENGTH) {
    return { ok: false, reason: "invalid_url" };
  }
  let url: URL;
  try {
    url = new URL(rawEndpoint);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "invalid_url" };
  if (url.username !== "" || url.password !== "") return { ok: false, reason: "invalid_url" };
  if (url.port !== "" && url.port !== "443") return { ok: false, reason: "blocked" };

  const host = normalizeHost(url.hostname);
  if (host === "" || host.includes("%")) return { ok: false, reason: "blocked" };
  const literal = isIP(host);
  if (literal) {
    return isBlockedPushAddress(host) ? { ok: false, reason: "blocked" } : { ok: true, url, host };
  }
  if (host === "localhost" || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return { ok: false, reason: "blocked" };
  }
  if (!HOST_NAME.test(host)) return { ok: false, reason: "blocked" };
  return { ok: true, url, host };
}

/**
 * Valida o endpoint de push antes do envio (e no cadastro): confere esquema/host e resolve todos os IPs do nome,
 * recusando se qualquer endereço for privado/interno.
 */
export async function validatePushEndpoint(
  rawEndpoint: string,
  options: ValidatePushEndpointOptions = {},
): Promise<PushEndpointCheck> {
  const parsed = parsePublicPushUrl(rawEndpoint);
  if (!parsed.ok) return parsed;
  const { url, host } = parsed;

  const literal = isIP(host);
  if (literal) {
    return { ok: true, url, address: host, family: literal };
  }

  const resolve = options.resolve ?? resolvePushSystem;
  let addresses: ResolvedAddress[];
  try {
    addresses = await withTimeout(resolve(host), options.resolveTimeoutMs ?? 5_000);
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  if (addresses.length === 0) return { ok: false, reason: "unreachable" };
  if (addresses.some((a) => isBlockedPushAddress(a.address) || isIP(a.address) !== a.family)) {
    return { ok: false, reason: "blocked" };
  }
  const pinned = addresses.find((a) => a.family === 4) ?? addresses[0];
  if (!pinned) return { ok: false, reason: "unreachable" };
  return { ok: true, url, address: pinned.address, family: pinned.family };
}
