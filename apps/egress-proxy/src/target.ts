/**
 * Conferência do destino de cada conexão do proxy: o nome é resolvido uma vez, todos os endereços que ele devolve
 * precisam ser públicos, e o proxy conecta no endereço conferido, nunca no nome de novo (troca de DNS entre a
 * conferência e a conexão não muda o destino).
 *
 * Porte de `publicHostAddress` do DougBot (dougbot-desktop-v0.8.38, `packages/engine/src/net-guard.ts`), com:
 * resolução com prazo, `verbatim` para receber IPv4 e IPv6, preferência por IPv4 (a rede do proxy pode não ter IPv6)
 * e mais sufixos que nunca saem da rede local.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isBlockedAddress } from "./address.ts";

export interface ResolvedAddress {
  address: string;
  family: number;
}

/** Todos os endereços de um nome (injetado nos testes). */
export type Resolve = (host: string) => Promise<ResolvedAddress[]>;

export const resolveSystem: Resolve = (host) => lookup(host, { all: true, verbatim: true });

/** Nome DNS com pelo menos um ponto. Nomes de um rótulo só (`postgres`, `bots-server`) são da rede do Docker. */
const HOST_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** Sufixos que nunca saem da rede local: loopback, mDNS, uso privado e os de uso especial. */
const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".test", ".example", ".invalid"];

export type TargetCheck =
  | { ok: true; address: string; family: number }
  | { ok: false; reason: "blocked" | "unreachable" };

export interface CheckOptions {
  resolve?: Resolve;
  /** Prazo da resolução de nomes. Padrão: 5 s. */
  resolveTimeoutMs?: number;
}

/** Normaliza o host como veio no pedido: minúsculas, sem colchetes e sem o ponto final. */
export function normalizeHost(host: string): string {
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
 * O endereço em que o proxy pode conectar para este host, ou o motivo da recusa. `blocked`: o host ou algum dos
 * endereços dele é interno (basta um, para que um DNS misto não escape). `unreachable`: o nome não resolve.
 */
export async function checkTarget(rawHost: string, options: CheckOptions = {}): Promise<TargetCheck> {
  const host = normalizeHost(rawHost);
  if (host === "" || host.includes("%")) return { ok: false, reason: "blocked" };
  const literal = isIP(host);
  if (literal) {
    return isBlockedAddress(host) ? { ok: false, reason: "blocked" } : { ok: true, address: host, family: literal };
  }
  if (host === "localhost" || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return { ok: false, reason: "blocked" };
  }
  if (!HOST_NAME.test(host)) return { ok: false, reason: "blocked" };
  const resolve = options.resolve ?? resolveSystem;
  let addresses: ResolvedAddress[];
  try {
    addresses = await withTimeout(resolve(host), options.resolveTimeoutMs ?? 5_000);
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  if (addresses.length === 0) return { ok: false, reason: "unreachable" };
  if (addresses.some((a) => isBlockedAddress(a.address) || isIP(a.address) !== a.family)) {
    return { ok: false, reason: "blocked" };
  }
  const pinned = addresses.find((a) => a.family === 4) ?? addresses[0];
  if (!pinned) return { ok: false, reason: "unreachable" };
  return { ok: true, address: pinned.address, family: pinned.family };
}
