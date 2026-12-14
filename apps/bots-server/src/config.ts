import { readFileSync } from "node:fs";

export interface Config {
  databaseUrl: string;
  port: number;
  hostname: string;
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
  if (!/^postgres(?:ql)?:\/\//.test(databaseUrl)) throw new ConfigError("DATABASE_URL precisa usar postgres://");

  const port = Number(env.PORT ?? "3000");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError("PORT inválida");
  const hostname = env.HOST?.trim() || "0.0.0.0";
  return { databaseUrl, port, hostname };
}
