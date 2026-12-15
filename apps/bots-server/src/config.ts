import { readFileSync } from "node:fs";
import { parseWebOrigin } from "./auth/origin.ts";

export interface Config {
  databaseUrl: string;
  port: number;
  hostname: string;
  /**
   * Origem HTTPS exata da web do dono (por exemplo, o endereço do Tailscale Serve). Sem ela, login e logout
   * recusam toda requisição: o servidor nunca deduz a origem de `Host`.
   */
  webOrigin?: string;
  /** Socket Unix local do controle de máquina (`/v1/control`), quando disponível. */
  machineControlSocket?: string;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

type Env = Record<string, string | undefined>;

/**
 * Lê a configuração do ambiente. A URL do banco vem de `DATABASE_URL` ou de um arquivo em
 * `DATABASE_URL_FILE` (segredo do compose), nunca de argumento de linha de comando.
 * As mensagens de erro nunca incluem o valor recebido.
 */
export function loadConfig(env: Env, readFile: (path: string) => string = (p) => readFileSync(p, "utf8")): Config {
  const direct = env.DATABASE_URL?.trim();
  const file = env.DATABASE_URL_FILE?.trim();
  if (direct && file) throw new ConfigError("use DATABASE_URL ou DATABASE_URL_FILE, não os dois");
  let databaseUrl: string;
  if (file) {
    try {
      databaseUrl = readFile(file).trim();
    } catch {
      throw new ConfigError("não foi possível ler DATABASE_URL_FILE");
    }
  } else if (direct) {
    databaseUrl = direct;
  } else {
    throw new ConfigError("DATABASE_URL ausente");
  }
  validateDatabaseUrl(databaseUrl);

  const port = Number(env.PORT ?? "3000");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError("PORT inválida");
  const hostname = env.HOST?.trim() || "0.0.0.0";
  const rawControlSocket = env.MACHINE_CONTROL_SOCKET?.trim();
  const machineControlSocket = rawControlSocket && rawControlSocket.length > 0 ? rawControlSocket : undefined;
  const rawOrigin = env.BOTS_WEB_ORIGIN?.trim();
  if (!rawOrigin) {
    return { databaseUrl, port, hostname, ...(machineControlSocket ? { machineControlSocket } : {}) };
  }
  const webOrigin = parseWebOrigin(rawOrigin);
  if (webOrigin === null) throw new ConfigError("BOTS_WEB_ORIGIN precisa ser https://host[:porta], sem caminho");
  return { databaseUrl, port, hostname, webOrigin, ...(machineControlSocket ? { machineControlSocket } : {}) };
}

/** Confere a forma da URL sem nunca repetir o valor (que contém a senha) numa mensagem. */
function validateDatabaseUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError("DATABASE_URL inválida");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new ConfigError("DATABASE_URL precisa usar postgres://");
  }
  if (url.hostname === "") throw new ConfigError("DATABASE_URL sem host");
}
