/** Configuração do proxy de saída por variáveis de ambiente. Valor inválido derruba a subida (falha fechada). */

export interface EgressConfig {
  host: string;
  port: number;
  allowedPorts: ReadonlySet<number>;
  maxConnections: number;
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

function port(value: string, name: string): number {
  const n = Number(value.trim());
  if (!/^\d{1,5}$/.test(value.trim()) || n < 1 || n > 65535) throw new ConfigError(`${name}: porta inválida`);
  return n;
}

export function loadConfig(env: Record<string, string | undefined>): EgressConfig {
  const host = env.EGRESS_LISTEN_HOST?.trim() || "0.0.0.0";
  const listen = env.EGRESS_PORT ? port(env.EGRESS_PORT, "EGRESS_PORT") : 3128;
  const allowed = (env.EGRESS_ALLOWED_PORTS ?? "80,443")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => port(p, "EGRESS_ALLOWED_PORTS"));
  if (allowed.length === 0) throw new ConfigError("EGRESS_ALLOWED_PORTS: nenhuma porta");
  const max = Number(env.EGRESS_MAX_CONNECTIONS ?? "512");
  if (!Number.isInteger(max) || max < 1 || max > 65535) throw new ConfigError("EGRESS_MAX_CONNECTIONS inválido");
  return { host, port: listen, allowedPorts: new Set(allowed), maxConnections: max };
}
