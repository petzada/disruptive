import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { originAcceptable } from "../auth/origin.ts";
import type { SqlClient } from "../db/client.ts";
import { consumeEventTicket, isDeviceActive } from "../devices/store.ts";
import { errorBody } from "../http.ts";
import { errorCode, log } from "../log.ts";
import type { RealtimeHub, Subscriber } from "./hub.ts";
import { eventStreamState, readEventsAfter, startPoint } from "./log.ts";

export const EVENTS_PATH = "/api/v1/events";
/** Tempo para o primeiro quadro `{type:"auth"}`. */
export const AUTH_TIMEOUT_MS = 5_000;
/** Ticket inválido, tempo esgotado ou dispositivo revogado. */
export const CLOSE_UNAUTHORIZED = 4401;
/** O cliente parou de ler e o Bun descartou a mensagem: melhor reconectar e repetir pelo cursor. */
const CLOSE_TOO_FAR_BEHIND = 1013;
const CLOSE_UNAVAILABLE = 1011;
const MAX_FRAME_BYTES = 4096;
const PAGE = 200;

export interface EventSocketDeps {
  client: SqlClient;
  hub: RealtimeHub;
  /** Origem da web do dono. Upgrade de navegador de outra origem é recusado; sem `Origin` (nativo) passa. */
  webOrigin: string | undefined;
  authTimeoutMs?: number;
}

export interface EventSocketData {
  state: "pending" | "authenticating" | "live" | "closed";
  timer?: ReturnType<typeof setTimeout>;
  workspaceId?: string;
  deviceId?: string;
  cursor: number;
  pumping: boolean;
  again: boolean;
  detach?: () => void;
}

type Socket = ServerWebSocket<EventSocketData>;

/** Lê `{type:"auth", ticket, afterSeq?}` e nada além disso. */
export function parseAuthFrame(message: string | Buffer): { ticket: string; afterSeq?: number } | null {
  if (typeof message !== "string" || message.length > MAX_FRAME_BYTES) return null;
  let frame: unknown;
  try {
    frame = JSON.parse(message);
  } catch {
    return null;
  }
  if (typeof frame !== "object" || frame === null || Array.isArray(frame)) return null;
  const keys = Object.keys(frame);
  const record = frame as Record<string, unknown>;
  if (!keys.every((key) => key === "type" || key === "ticket" || key === "afterSeq")) return null;
  if (record.type !== "auth" || typeof record.ticket !== "string") return null;
  if (record.afterSeq === undefined) return { ticket: record.ticket };
  const afterSeq = record.afterSeq;
  if (typeof afterSeq !== "number" || !Number.isSafeInteger(afterSeq) || afterSeq < 0) return null;
  return { ticket: record.ticket, afterSeq };
}

/**
 * WebSocket de eventos `WSS /api/v1/events`. A autenticação é o primeiro quadro, com um ticket de uso único;
 * nenhum evento sai antes. Depois, cada aviso do hub faz o canal buscar no banco os eventos seguintes ao seu
 * cursor, em ordem, sem lacunas nem repetições.
 */
export function createEventSocket(deps: EventSocketDeps) {
  const authTimeoutMs = deps.authTimeoutMs ?? AUTH_TIMEOUT_MS;

  const close = (ws: Socket, code: number, reason: string) => {
    if (ws.data.state === "closed") return;
    ws.data.state = "closed";
    clearTimeout(ws.data.timer);
    ws.data.detach?.();
    ws.close(code, reason);
  };

  const send = (ws: Socket, frame: unknown): boolean => {
    if (ws.data.state === "closed") return false;
    if (ws.send(JSON.stringify(frame)) === 0) {
      close(ws, CLOSE_TOO_FAR_BEHIND, "too far behind");
      return false;
    }
    return true;
  };

  /** Entrega tudo depois do cursor. Um aviso durante a entrega faz mais uma volta, nunca duas em paralelo. */
  const pump = async (ws: Socket): Promise<void> => {
    if (ws.data.state !== "live" || ws.data.workspaceId === undefined) return;
    if (ws.data.pumping) {
      ws.data.again = true;
      return;
    }
    ws.data.pumping = true;
    try {
      do {
        ws.data.again = false;
        for (;;) {
          const events = await readEventsAfter(deps.client, ws.data.workspaceId, ws.data.cursor, PAGE);
          for (const event of events) {
            if (ws.data.state !== "live") return;
            if (event.type === "device.revoked" && event.data.deviceId === ws.data.deviceId) {
              close(ws, CLOSE_UNAUTHORIZED, "revoked");
              return;
            }
            const extra = deps.hub.overlay(event.eventId);
            if (!send(ws, extra ? { ...event, data: { ...event.data, ...extra } } : event)) return;
            ws.data.cursor = event.seq;
          }
          if (events.length < PAGE) break;
        }
      } while (ws.data.again && ws.data.state === "live");
    } catch (err) {
      log("warn", "canal de eventos falhou", { code: errorCode(err) });
      close(ws, CLOSE_UNAVAILABLE, "unavailable");
    } finally {
      ws.data.pumping = false;
    }
  };

  const authenticate = async (ws: Socket, frame: { ticket: string; afterSeq?: number }) => {
    const device = await consumeEventTicket(deps.client, frame.ticket);
    if (ws.data.state !== "authenticating") return;
    if (device === undefined) {
      log("warn", "canal de eventos recusado", { reason: "ticket" });
      close(ws, CLOSE_UNAUTHORIZED, "unauthorized");
      return;
    }
    ws.data.workspaceId = device.workspaceId;
    ws.data.deviceId = device.deviceId;
    // Registra antes de conferir de novo: uma revogação depois daqui fecha pelo hub, uma antes, pela conferência.
    const subscriber: Subscriber = {
      workspaceId: device.workspaceId,
      deviceId: device.deviceId,
      wake: () => void pump(ws),
      close: (code, reason) => close(ws, code, reason),
    };
    ws.data.detach = deps.hub.attach(subscriber);
    if (!(await isDeviceActive(deps.client, device.deviceId))) {
      log("warn", "canal de eventos recusado", { reason: "revoked" });
      close(ws, CLOSE_UNAUTHORIZED, "revoked");
      return;
    }
    const start = startPoint(await eventStreamState(deps.client, device.workspaceId), frame.afterSeq);
    if (ws.data.state !== "authenticating") return;
    ws.data.state = "live";
    if (start.kind === "resync") {
      ws.data.cursor = start.throughSeq;
      if (!send(ws, { v: 1, type: "resync.required", data: { throughSeq: start.throughSeq } })) return;
    } else {
      ws.data.cursor = start.afterSeq;
    }
    log("info", "canal de eventos aberto", { resync: start.kind === "resync" ? 1 : 0 });
    await pump(ws);
  };

  const websocket: WebSocketHandler<EventSocketData> = {
    maxPayloadLength: MAX_FRAME_BYTES,
    // Bun manda ping a um canal quieto e fecha o que não responde: um portátil que dormiu não segura o canal.
    idleTimeout: 60,
    sendPings: true,
    backpressureLimit: 1024 * 1024,
    closeOnBackpressureLimit: true,
    open(ws) {
      ws.data.timer = setTimeout(() => {
        if (ws.data.state === "pending") {
          log("warn", "canal de eventos recusado", { reason: "timeout" });
          close(ws, CLOSE_UNAUTHORIZED, "auth timeout");
        }
      }, authTimeoutMs);
    },
    message(ws, message) {
      // Depois de autenticado, o cliente não tem o que mandar; quadros extras são ignorados.
      if (ws.data.state !== "pending") return;
      clearTimeout(ws.data.timer);
      const frame = parseAuthFrame(message);
      if (frame === null) {
        log("warn", "canal de eventos recusado", { reason: "frame" });
        close(ws, CLOSE_UNAUTHORIZED, "unauthorized");
        return;
      }
      ws.data.state = "authenticating";
      authenticate(ws, frame).catch((err) => {
        log("warn", "canal de eventos falhou", { code: errorCode(err) });
        close(ws, CLOSE_UNAVAILABLE, "unavailable");
      });
    },
    close(ws) {
      ws.data.state = "closed";
      clearTimeout(ws.data.timer);
      ws.data.detach?.();
    },
  };

  /**
   * Trata o pedido se for para `/api/v1/events`. Retorna `undefined` quando o upgrade aconteceu, uma resposta de
   * erro quando foi recusado e `null` quando o caminho é outro (segue para o app HTTP).
   */
  const upgrade = (req: Request, server: Server<EventSocketData>): Response | undefined | null => {
    if (new URL(req.url).pathname !== EVENTS_PATH) return null;
    if (req.method !== "GET" || req.headers.get("upgrade")?.toLowerCase() !== "websocket") return null;
    if (!originAcceptable(req.headers, deps.webOrigin)) {
      log("warn", "canal de eventos recusado", { reason: "origin" });
      return Response.json(errorBody("forbidden"), { status: 403, headers: { "Cache-Control": "no-store" } });
    }
    const data: EventSocketData = { state: "pending", cursor: 0, pumping: false, again: false };
    if (server.upgrade(req, { data })) return undefined;
    return Response.json(errorBody("invalid_input"), { status: 400, headers: { "Cache-Control": "no-store" } });
  };

  return { websocket, upgrade };
}
