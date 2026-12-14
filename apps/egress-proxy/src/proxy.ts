/**
 * Proxy de saída dos bots (ADR 0004, spec M2-03): HTTP com URL absoluta e CONNECT. É a única saída da rede interna de
 * cada bot. Cada conexão nomeia o seu destino; o proxy confere a porta, resolve o nome uma vez, recusa se qualquer
 * endereço for interno (`checkTarget`) e conecta no endereço conferido, nunca no nome de novo. Redirecionamentos não
 * são seguidos aqui: a resposta 3xx volta ao bot, e o próximo pedido passa pela mesma conferência.
 *
 * Porte de `startBrowserProxy` do DougBot (dougbot-desktop-v0.8.38, `apps/server/src/server-browser/proxy.ts`), sem a
 * senha por processo (a rede de cada bot só tem o bot e o proxy), sem IP fixo por workspace e sem upstream encadeado.
 * Acrescenta: limite de conexões, prazo de conexão, portas configuráveis e eventos de recusa sem o host.
 */
import type { EventEmitter } from "node:events";
import { connect, createServer, type Server, type Socket } from "node:net";
import { checkTarget, type Resolve } from "./target.ts";

/** O maior cabeçalho de pedido aceito, sem o `\r\n\r\n` final (só o cabeçalho, nunca o corpo). */
export const HEAD_MAX = 64 * 1024;

export interface ProxyTarget {
  host: string;
  port: number;
  /** Caminho de origem (`/a?b`) de um pedido HTTP; ausente no CONNECT. */
  path?: string;
}

/** O que o proxy registra. Nunca leva o host nem o caminho, só o necessário para operar. */
export type ProxyEvent =
  | { kind: "refused"; reason: "bad_request" | "port" | "blocked" | "unreachable" | "busy" | "head_too_large" }
  | { kind: "upstream_failed"; reason: "connect" | "timeout" };

export interface EgressProxyOptions {
  /** Interface de escuta. Padrão: 0.0.0.0 (o proxy fica em várias redes internas, uma por bot). */
  host?: string;
  /** Porta de escuta. 0 escolhe uma livre (testes). Padrão: 3128. */
  port?: number;
  /** Portas de destino aceitas. Padrão: 80 e 443. */
  allowedPorts?: ReadonlySet<number>;
  /** Conexões simultâneas de clientes. Padrão: 512. */
  maxConnections?: number;
  /** Conexão parada por este tempo é fechada. Padrão: 60 s. */
  idleMs?: number;
  /** Prazo para conectar no destino. Padrão: 10 s. */
  connectTimeoutMs?: number;
  /** Prazo da resolução de nomes. Padrão: 5 s. */
  resolveTimeoutMs?: number;
  resolve?: Resolve;
  /** Testes: onde um endereço conferido é conectado (padrão: o próprio endereço e porta). */
  connectTo?: (address: string, port: number) => Socket;
  onEvent?: (event: ProxyEvent) => void;
}

export interface EgressProxy {
  /** Porta em que o proxy escuta. */
  port: number;
  close(): Promise<void>;
}

export const DEFAULT_ALLOWED_PORTS: ReadonlySet<number> = new Set([80, 443]);

const METHOD = /^[A-Z]{1,16}$/;

/** `host:porta` de um CONNECT, ou de um pedido `http://` absoluto; null quando não é nenhum dos dois. */
export function targetOf(method: string, target: string): ProxyTarget | null {
  if (method === "CONNECT") {
    const m = /^(?:\[([0-9a-fA-F:.]+)\]|([^\s:/[\]@]+)):(\d{1,5})$/.exec(target);
    const host = m?.[1] ?? m?.[2];
    const port = Number(m?.[3]);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: host.toLowerCase(), port };
  }
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || url.username || url.password || !url.hostname) return null;
  return {
    host: url.hostname.replace(/^\[|\]$/g, "").toLowerCase(),
    port: url.port ? Number(url.port) : 80,
    path: `${url.pathname || "/"}${url.search}`,
  };
}

/**
 * As linhas do cabeçalho, a do pedido primeiro, e o tamanho dele sem o `\r\n\r\n` final; null até o cabeçalho
 * terminar.
 */
export function splitHead(buffer: Buffer): { lines: string[]; rest: Buffer; headLength: number } | null {
  const end = buffer.indexOf("\r\n\r\n");
  if (end < 0) return null;
  return {
    lines: buffer.subarray(0, end).toString("latin1").split("\r\n"),
    rest: buffer.subarray(end + 4),
    headLength: end,
  };
}

/** O cabeçalho que segue para o destino: forma de origem, sem credenciais do proxy e um pedido por conexão. */
export function forwardedHead(lines: string[], path: string): string {
  const [requestLine = "", ...rest] = lines;
  const [method, , version = "HTTP/1.1"] = requestLine.split(" ");
  const kept = rest.filter((l) => !/^(proxy-authorization|proxy-connection|connection|keep-alive)\s*:/i.test(l));
  return [`${method} ${path || "/"} ${version}`, ...kept, "Connection: close", "", ""].join("\r\n");
}

function answer(socket: Socket, status: string): void {
  if (socket.destroyed) return;
  socket.end([`HTTP/1.1 ${status}`, "Content-Length: 0", "Connection: close", "", ""].join("\r\n"));
}

export async function startEgressProxy(options: EgressProxyOptions = {}): Promise<EgressProxy> {
  const allowedPorts = options.allowedPorts ?? DEFAULT_ALLOWED_PORTS;
  const maxConnections = options.maxConnections ?? 512;
  const idleMs = options.idleMs ?? 60_000;
  const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
  const emit = (event: ProxyEvent) => options.onEvent?.(event);
  const sockets = new Set<Socket>();

  const refuse = (client: Socket, status: string, reason: Extract<ProxyEvent, { kind: "refused" }>["reason"]) => {
    emit({ kind: "refused", reason });
    answer(client, status);
  };

  const server: Server = createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
    client.setTimeout(idleMs, () => client.destroy());
    if (sockets.size > maxConnections) {
      refuse(client, "503 Service Unavailable", "busy");
      return;
    }
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const head = splitHead(buffer);
      // O limite vale para o cabeçalho completo (até o \r\n\r\n), nunca para o corpo que vem junto. Sem o fim ainda,
      // o que já chegou passa do limite quando nem o delimitador caberia mais.
      const tooLarge = head ? head.headLength > HEAD_MAX : buffer.length > HEAD_MAX + 3;
      if (tooLarge) {
        client.off("data", onData);
        refuse(client, "431 Request Header Fields Too Large", "head_too_large");
        return;
      }
      if (!head) return;
      client.off("data", onData);
      client.pause();
      void handle(client, head.lines, head.rest);
    };
    client.on("data", onData);
  });

  async function handle(client: Socket, lines: string[], rest: Buffer): Promise<void> {
    const parts = (lines[0] ?? "").split(" ");
    const [method = "", target = "", version = ""] = parts;
    if (parts.length !== 3 || !METHOD.test(method) || !/^HTTP\/1\.[01]$/.test(version)) {
      return refuse(client, "400 Bad Request", "bad_request");
    }
    const to = targetOf(method, target);
    if (!to) return refuse(client, "400 Bad Request", "bad_request");
    if (!allowedPorts.has(to.port)) return refuse(client, "403 Forbidden", "port");
    const checked = await checkTarget(to.host, {
      ...(options.resolve ? { resolve: options.resolve } : {}),
      ...(options.resolveTimeoutMs ? { resolveTimeoutMs: options.resolveTimeoutMs } : {}),
    });
    if (client.destroyed) return;
    if (!checked.ok) {
      return checked.reason === "blocked"
        ? refuse(client, "403 Forbidden", "blocked")
        : refuse(client, "502 Bad Gateway", "unreachable");
    }

    const upstream = options.connectTo
      ? options.connectTo(checked.address, to.port)
      : connect({ host: checked.address, port: to.port, family: checked.family });
    sockets.add(upstream);
    upstream.on("close", () => sockets.delete(upstream));
    let established = false;
    const connectTimer = setTimeout(() => {
      if (established) return;
      emit({ kind: "upstream_failed", reason: "timeout" });
      upstream.destroy();
      answer(client, "504 Gateway Timeout");
    }, connectTimeoutMs);
    const closeBoth = () => {
      clearTimeout(connectTimer);
      client.destroy();
      upstream.destroy();
    };
    upstream.on("error", () => {
      clearTimeout(connectTimer);
      if (!established) {
        emit({ kind: "upstream_failed", reason: "connect" });
        upstream.destroy();
        answer(client, "502 Bad Gateway");
      } else closeBoth();
    });
    client.on("close", () => {
      if (!upstream.destroyed) upstream.destroy();
    });
    upstream.once("connect", () => {
      clearTimeout(connectTimer);
      if (client.destroyed) {
        upstream.destroy();
        return;
      }
      established = true;
      upstream.setTimeout(idleMs, closeBoth);
      if (method === "CONNECT") {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      } else {
        upstream.write(forwardedHead(lines, to.path ?? "/"));
      }
      if (rest.length > 0) upstream.write(rest);
      client.pipe(upstream);
      upstream.pipe(client);
      client.resume();
    });
  }

  await new Promise<void>((ok, fail) => {
    // Os tipos do Bun deixam os eventos do servidor de fora.
    (server as unknown as EventEmitter).once("error", fail);
    server.listen(options.port ?? 3128, options.host ?? "0.0.0.0", () => ok());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("o proxy de saída ficou sem porta");
  return {
    port: address.port,
    close: () =>
      new Promise<void>((ok) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => ok());
      }),
  };
}
