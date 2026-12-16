/**
 * Validação de destino de Web Push pelo controle de saída (spec M2-10, issue #184).
 *
 * Desde a issue #282 a checagem mora em `net/guarded-fetch.ts`, a saída protegida de todo o servidor: este módulo só
 * mantém os nomes usados pelo push (só `https://` na porta 443, sem credenciais, sem nome interno e sem endereço
 * privado, loopback, CGNAT/tailnet, link-local, metadata, multicast, documentação ou reservado).
 */
import {
  checkTarget,
  type DnsResolve,
  isBlockedAddress,
  parsePublicUrl,
  type ResolvedAddress,
  resolveSystem,
  type TargetCheck,
} from "../net/guarded-fetch.ts";

export type { ResolvedAddress };
export type PushDnsResolve = DnsResolve;
export type PushEndpointCheck = TargetCheck;

export interface ValidatePushEndpointOptions {
  resolve?: PushDnsResolve;
  resolveTimeoutMs?: number;
}

export const resolvePushSystem: PushDnsResolve = resolveSystem;

export function isBlockedPushAddress(address: string): boolean {
  return isBlockedAddress(address);
}

/** Validação síncrona da forma da URL e do host (sem DNS): HTTPS, porta 443, sem credenciais, não local. */
export function parsePublicPushUrl(rawEndpoint: string) {
  return parsePublicUrl(rawEndpoint);
}

/**
 * Valida o endpoint de push antes do envio (e no cadastro): confere esquema/host e resolve todos os IPs do nome,
 * recusando se qualquer endereço for privado/interno.
 */
export function validatePushEndpoint(
  rawEndpoint: string,
  options: ValidatePushEndpointOptions = {},
): Promise<PushEndpointCheck> {
  return checkTarget(rawEndpoint, options);
}
