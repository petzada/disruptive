import type { Server } from "bun";
import type { Hono } from "hono";
import type { AuthEnv } from "./auth/routes.ts";
import type { createEventSocket, EventSocketData } from "./events/socket.ts";

/**
 * Sobe o servidor Bun: o WebSocket de eventos em `/api/v1/events` e o resto no app Hono. O endereço da conexão vem
 * do próprio Bun (para os limites de tentativa), nunca de um cabeçalho.
 */
export function startServer(options: {
  app: Hono<AuthEnv>;
  events: ReturnType<typeof createEventSocket>;
  port: number;
  hostname: string;
}): Server<EventSocketData> {
  return Bun.serve<EventSocketData>({
    port: options.port,
    hostname: options.hostname,
    fetch(req, srv) {
      const handled = options.events.upgrade(req, srv);
      if (handled !== null) return handled;
      return options.app.fetch(req, { remoteAddress: srv.requestIP(req)?.address });
    },
    websocket: options.events.websocket,
  });
}
