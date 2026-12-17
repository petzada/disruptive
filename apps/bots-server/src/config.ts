import { readFileSync } from "node:fs";
import { parseWebOrigin } from "./auth/origin.ts";
import { firecrawlUrlFromEnv } from "./firecrawl/client.ts";
import { egressProxyFromEnv } from "./net/guarded-fetch.ts";
import { whatsmiauUrlFromEnv } from "./whatsapp/gateway/whatsmiau.ts";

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
  /** Chave privada VAPID (P-256 em hex 64 chars ou base64url 43 chars), lida de VAPID_PRIVATE_KEY(_FILE). */
  vapidPrivateKey?: string;
  /** Assunto VAPID (`https://...` ou `mailto:...`). */
  vapidSubject?: string;
  /** Diretório de logs JSON rotacionados no volume (`LOG_DIR`). */
  logDir?: string;
  /** Proxy de saída do servidor (`EGRESS_SERVER_PROXY`, serviço `egress-server`). Ausente: saída direta já checada. */
  egressServerProxy?: string;
  /** Endereço interno do Firecrawl self-host (`FIRECRAWL_URL`). Ausente: Firecrawl indisponível. */
  firecrawlUrl?: string;
  /** Origem pública (Funnel) do documento CIMD dos conectores (`BOTS_PUBLIC_ORIGIN`). Ausente: porta 8443 do Serve. */
  publicOrigin?: string;
  /** Origem HTTPS pública da API do WhatsMiau (`WHATSMIAU_URL`). Ausente: sem WhatsApp. */
  whatsmiauUrl?: string;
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
  const directVapid = env.VAPID_PRIVATE_KEY?.trim();
  const fileVapid = env.VAPID_PRIVATE_KEY_FILE?.trim();
  if (directVapid && fileVapid) throw new ConfigError("use VAPID_PRIVATE_KEY ou VAPID_PRIVATE_KEY_FILE, não os dois");
  let vapidPrivateKey: string | undefined;
  if (fileVapid) {
    try {
      vapidPrivateKey = readFile(fileVapid).trim();
    } catch {
      throw new ConfigError("não foi possível ler VAPID_PRIVATE_KEY_FILE");
    }
  } else if (directVapid) {
    vapidPrivateKey = directVapid;
  }
  if (vapidPrivateKey !== undefined && !isValidVapidPrivateKeyFormat(vapidPrivateKey)) {
    throw new ConfigError("VAPID_PRIVATE_KEY inválida");
  }

  const rawVapidSubject = env.VAPID_SUBJECT?.trim();
  let vapidSubject: string | undefined;
  if (rawVapidSubject) {
    if (!isValidVapidSubject(rawVapidSubject)) {
      throw new ConfigError("VAPID_SUBJECT precisa ser https://... ou mailto:...");
    }
    vapidSubject = rawVapidSubject;
  }

  const rawLogDir = env.LOG_DIR?.trim();
  const logDir = rawLogDir && rawLogDir.length > 0 ? rawLogDir : undefined;

  let egressServerProxy: string | undefined;
  try {
    egressServerProxy = egressProxyFromEnv(env.EGRESS_SERVER_PROXY);
  } catch {
    throw new ConfigError("EGRESS_SERVER_PROXY precisa ser http://host:porta");
  }

  let firecrawlUrl: string | undefined;
  try {
    firecrawlUrl = firecrawlUrlFromEnv(env.FIRECRAWL_URL);
  } catch {
    throw new ConfigError("FIRECRAWL_URL precisa ser http://host:porta");
  }

  let whatsmiauUrl: string | undefined;
  try {
    whatsmiauUrl = whatsmiauUrlFromEnv(env.WHATSMIAU_URL);
  } catch {
    throw new ConfigError("WHATSMIAU_URL precisa ser https://host público, sem caminho");
  }

  const rawPublic = env.BOTS_PUBLIC_ORIGIN?.trim();
  let publicOrigin: string | undefined;
  if (rawPublic) {
    publicOrigin = parseWebOrigin(rawPublic) ?? undefined;
    if (publicOrigin === undefined)
      throw new ConfigError("BOTS_PUBLIC_ORIGIN precisa ser https://host[:porta], sem caminho");
  }

  const rawOrigin = env.BOTS_WEB_ORIGIN?.trim();
  const extras = {
    ...(firecrawlUrl ? { firecrawlUrl } : {}),
    ...(whatsmiauUrl ? { whatsmiauUrl } : {}),
    ...(publicOrigin ? { publicOrigin } : {}),
    ...(egressServerProxy ? { egressServerProxy } : {}),
    ...(machineControlSocket ? { machineControlSocket } : {}),
    ...(vapidPrivateKey ? { vapidPrivateKey } : {}),
    ...(vapidSubject ? { vapidSubject } : {}),
    ...(logDir ? { logDir } : {}),
  };
  if (!rawOrigin) {
    return { databaseUrl, port, hostname, ...extras };
  }
  const webOrigin = parseWebOrigin(rawOrigin);
  if (webOrigin === null) throw new ConfigError("BOTS_WEB_ORIGIN precisa ser https://host[:porta], sem caminho");
  return { databaseUrl, port, hostname, webOrigin, ...extras };
}

function isValidVapidPrivateKeyFormat(value: string): boolean {
  return /^[0-9a-f]{64}$/i.test(value) || /^[A-Za-z0-9_-]{43}$/.test(value);
}

function isValidVapidSubject(value: string): boolean {
  if (value.startsWith("mailto:")) return value.length > "mailto:".length && !/\s/.test(value);
  return parseWebOrigin(value) !== null;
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
