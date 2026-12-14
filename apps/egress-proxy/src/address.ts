/**
 * Quais endereços IP um bot pode alcançar pelo proxy de saída (ADR 0004, spec M2-03).
 *
 * Porte de `isBlockedAddress` do DougBot (dougbot-desktop-v0.8.38, `packages/engine/src/net-guard.ts`), endurecido:
 * - IPv4 por tabela de faixas (RFC 6890 e afins), incluindo as de documentação e benchmark que o original deixava
 *   passar;
 * - IPv6 por lista de permissão: só unicast global (2000::/3), menos as faixas especiais dentro dele. Assim NAT64,
 *   6to4, Teredo, ULA (inclusive a da tailnet, fd7a:115c:a1e0::/48), link-local e multicast caem fora sem regra
 *   própria;
 * - IPv4 mapeado em IPv6 (`::ffff:a.b.c.d`, em qualquer grafia) é julgado pelas regras do IPv4.
 *
 * Tudo que não for um IP literal válido é bloqueado: quem chama resolve nomes antes e julga cada endereço.
 */
import { isIP } from "node:net";

/** Faixas IPv4 nunca alcançáveis por um bot: [rede, tamanho do prefixo]. */
const BLOCKED_V4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "esta rede"
  ["10.0.0.0", 8], // privada
  ["100.64.0.0", 10], // CGNAT, inclusive a tailnet (Tailscale usa 100.64.0.0/10)
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, inclusive o metadata da nuvem (169.254.169.254)
  ["172.16.0.0", 12], // privada (redes do Docker)
  ["192.0.0.0", 24], // atribuições do IETF
  ["192.0.2.0", 24], // documentação (TEST-NET-1)
  ["192.88.99.0", 24], // relay 6to4 (obsoleto)
  ["192.168.0.0", 16], // privada
  ["198.18.0.0", 15], // benchmark
  ["198.51.100.0", 24], // documentação (TEST-NET-2)
  ["203.0.113.0", 24], // documentação (TEST-NET-3)
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reservada, inclusive o broadcast 255.255.255.255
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

/**
 * Os oito grupos de 16 bits de um IPv6 literal, em qualquer grafia (com `::`, completa ou com IPv4 no fim). Julgar os
 * grupos, e não um prefixo de texto, impede que outra grafia do mesmo endereço escape das regras. Do original.
 */
export function ipv6Groups(ip: string): Ipv6Groups | null {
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
  // IPv4 mapeado (::ffff:0:0/96): o socket conecta no IPv4 de dentro, que segue as regras do IPv4.
  if (zero80 && g[5] === 0xffff) {
    return isBlockedV4(`${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`);
  }
  // Só unicast global (2000::/3). Fora dele: ::, ::1, IPv4 compatível, NAT64 (64:ff9b::/96), ULA (fc00::/7, inclusive
  // a tailnet), link-local (fe80::/10) e multicast (ff00::/8).
  if ((g[0] & 0xe000) !== 0x2000) return true;
  if (g[0] === 0x2001 && g[1] < 0x0200) return true; // 2001::/23: protocolos do IETF, inclusive Teredo (2001::/32)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32: documentação
  if (g[0] === 0x2002) return true; // 2002::/16: 6to4, que embute um IPv4 qualquer
  if (g[0] === 0x3fff && g[1] < 0x1000) return true; // 3fff::/20: documentação (3fff:0000:: a 3fff:0fff:ffff:…)
  return false;
}

/**
 * Se o bot não pode alcançar este endereço: loopback, privado, CGNAT e tailnet, link-local e metadata, multicast,
 * documentação e reservado, em IPv4 e IPv6 (inclusive IPv4 mapeado). Também bloqueia o que não for IP literal válido
 * e endereços IPv6 com zona (`%eth0`).
 */
export function isBlockedAddress(address: string): boolean {
  let ip = address.trim().toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  if (ip.includes("%")) return true;
  const family = isIP(ip);
  if (family === 4) return isBlockedV4(ip);
  if (family === 6) return isBlockedV6(ip);
  return true;
}
