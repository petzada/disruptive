import type { Server, ServerWebSocket } from "bun";
import type { Hono } from "hono";
import type { AuthEnv } from "./auth/routes.ts";
import type { BrowserViewData, createBrowserViewSocket } from "./browser/view.ts";
import type { createEventSocket, EventSocketData } from "./events/socket.ts";

type SocketData = EventSocketData | BrowserViewData;
const isView = (data: SocketData): data is BrowserViewData => "kind" in data && data.kind === "browser-view";

/**
 * Sobe o servidor Bun: o WebSocket de eventos em `/api/v1/events`, a visão ao vivo do browser do bot em
 * `/api/v1/browser/:sessionId/view` (#295) e o resto no app Hono. O endereço da conexão vem do próprio Bun (para os
 * limites de tentativa), nunca de um cabeçalho.
 */
export function startServer(options: {
  app: Hono<AuthEnv>;
  events: ReturnType<typeof createEventSocket>;
  browserView?: ReturnType<typeof createBrowserViewSocket>;
  port: number;
  hostname: string;
}): Server<SocketData> {
  const events = options.events.websocket;
  const { open: _open, message: _message, close: _close, ...limits } = events;
  const view = options.browserView?.websocket;
  return Bun.serve<SocketData>({
    port: options.port,
    hostname: options.hostname,
    fetch(req, srv) {
      const viewed = options.browserView?.upgrade(req, srv as unknown as Server<BrowserViewData>) ?? null;
      if (viewed !== null) return viewed;
      const handled = options.events.upgrade(req, srv as unknown as Server<EventSocketData>);
      if (handled !== null) return handled;
      return options.app.fetch(req, { remoteAddress: srv.requestIP(req)?.address });
    },
    websocket: {
      // Os limites são os do canal de eventos; os quadros do cliente da visão também cabem neles.
      ...limits,
      open(ws) {
        if (view && isView(ws.data)) view.open?.(ws as ServerWebSocket<BrowserViewData>);
        else events.open?.(ws as ServerWebSocket<EventSocketData>);
      },
      message(ws, message) {
        if (view && isView(ws.data)) view.message?.(ws as ServerWebSocket<BrowserViewData>, message);
        else events.message?.(ws as ServerWebSocket<EventSocketData>, message);
      },
      close(ws, code, reason) {
        if (view && isView(ws.data)) view.close?.(ws as ServerWebSocket<BrowserViewData>, code, reason);
        else events.close?.(ws as ServerWebSocket<EventSocketData>, code, reason);
      },
    },
  });
}
