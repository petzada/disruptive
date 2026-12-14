// Casos de borda derivados dos prefixos reservados, para os testes não carregarem endereços de nós da tailnet (nem
// sintéticos). Só os prefixos da política aparecem como texto; os endereços saem da primeira e da última posição.
import { ipv6Groups } from "../address.ts";

/** CGNAT, faixa de onde a tailnet tira os endereços IPv4. */
export const CGNAT_V4 = "100.64.0.0/10";
/** Faixa ULA da tailnet em IPv6. */
export const TAILNET_V6 = "fd7a:115c:a1e0::/48";

function split(cidr: string): [string, number] {
  const [network = "", bits = ""] = cidr.split("/");
  return [network, Number(bits)];
}

/** Primeiro e último endereço de um prefixo IPv4. */
export function v4Borders(cidr: string): { first: string; last: string } {
  const [network, bits] = split(cidr);
  const base = network.split(".").reduce((acc, part) => acc * 256 + Number(part), 0);
  const size = 2 ** (32 - bits);
  const text = (n: number) => [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join(".");
  return { first: text(base), last: text(base + size - 1) };
}

/** Primeiro e último endereço de um prefixo IPv6, na grafia completa. */
export function v6Borders(cidr: string): { first: string; last: string } {
  const [network, bits] = split(cidr);
  const groups = ipv6Groups(network);
  if (!groups) throw new Error("prefixo IPv6 inválido");
  const base = groups.reduce((acc, g) => (acc << 16n) | BigInt(g), 0n);
  const hostMask = (1n << BigInt(128 - bits)) - 1n;
  const text = (n: bigint) =>
    Array.from({ length: 8 }, (_, i) => ((n >> BigInt((7 - i) * 16)) & 0xffffn).toString(16)).join(":");
  return { first: text(base & ~hostMask), last: text(base | hostMask) };
}
