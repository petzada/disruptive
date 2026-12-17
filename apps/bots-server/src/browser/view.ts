/**
 * Visão ao vivo autenticada: tickets e `WSS /api/v1/browser/:sessionId/view` (spec M4-05 §Regras de segurança 8;
 * contrato §M4 · Browser do bot; issue #295).
 *
 * - O ticket é de uso único, vale {@link BROWSER_LIMITS.viewTicketTtlMs} e fica preso ao workspace, ao dispositivo e à
 *   sessão que o pediram. Só o resumo (SHA-256) fica guardado, em memória: a visão roda neste mesmo processo.
 * - O primeiro quadro do cliente é `{type:"auth", ticket}` em até 5 s; nada sai antes. Ticket inválido, vencido,
 *   repetido, de outra sessão, de outro workspace ou de dispositivo revogado fecha com 4401.
 * - Depois, o servidor manda `state` e `frame`; o cliente só manda `input`, aceito apenas de quem controla
 *   (`live.ts`). A entrada nunca é registrada.
 * - A cada {@link RECHECK_MS} o acesso é conferido de novo (dispositivo ativo, sessão aberta, vínculo ativo); revogar
 *   o dispositivo fecha na hora, pelo hub.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import {
  BROWSER_LIMITS,
  BROWSER_VIEW_CLOSE,
  BROWSER_VIEW_PATH_RE,
  decodeBrowserViewClientFrame,
} from "../../../../packages/contracts/src/bots/browser.ts";
import { originAcceptable } from "../auth/origin.ts";
import type { SqlClient } from "../db/client.ts";
import { isDeviceActive } from "../devices/store.ts";
import type { RealtimeHub } from "../events/hub.ts";
import { errorBody } from "../http.ts";
import { errorCode, log } from "../log.ts";
import type { BrowserLive, LiveViewer } from "./live.ts";
import { getSession, linkActive } from "./sessions.ts";

/** Tickets ainda não usados que um dispositivo pode ter ao mesmo tempo. */
export const MAX_PENDING_VIEW_TICKETS = 5;
/** Intervalo da nova conferência de acesso de um socket aberto. */
export const RECHECK_MS = 30_000;
/** Bytes na fila de envio a partir dos quais um quadro é pulado. */
const BUSY_BYTES = 512 * 1024;
const MAX_CLIENT_FRAME_CHARS = 4096;

interface TicketEntry {
  readonly workspaceId: string;
  readonly deviceId: string;
  readonly sessionId: string;
  readonly expiresAt: number;
}

const digest = (ticket: string) => createHash("sha256").update(ticket, "utf8").digest("hex");

/** Tickets da visão, em memória e só por resumo. */
export class ViewTickets {
  private readonly entries = new Map<string, TicketEntry>();

  constructor(
    private readonly ttlMs: number = BROWSER_LIMITS.viewTicketTtlMs,
    private readonly now: () => number = Date.now,
  ) {}

  issue(input: {
    workspaceId: string;
    deviceId: string;
    sessionId: string;
  }): { ticket: string; expiresAt: string } | "limit" {
    this.purge();
    let pending = 0;
    for (const entry of this.entries.values()) if (entry.deviceId === input.deviceId) pending++;
    if (pending >= MAX_PENDING_VIEW_TICKETS) return "limit";
    const ticket = randomBytes(32).toString("base64url");
    const expiresAt = this.now() + this.ttlMs;
    this.entries.set(digest(ticket), { ...input, expiresAt });
    return { ticket, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** Consome o ticket (uso único). `undefined` se não existe, venceu ou é de outra sessão. */
  consume(ticket: string, sessionId: string): { workspaceId: string; deviceId: string } | undefined {
    if (typeof ticket !== "string" || ticket.length < 16 || ticket.length > 128) return undefined;
    const key = digest(ticket);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Gasto mesmo quando recusado: um ticket nunca vale duas tentativas.
    this.entries.delete(key);
    if (entry.expiresAt <= this.now() || entry.sessionId !== sessionId.toLowerCase()) return undefined;
    return { workspaceId: entry.workspaceId, deviceId: entry.deviceId };
  }

  /** Invalida os tickets de um dispositivo (revogação). */
  revokeDevice(deviceId: string): void {
    for (const [key, entry] of this.entries) if (entry.deviceId === deviceId) this.entries.delete(key);
  }

  private purge(): void {
    const at = this.now();
    for (const [key, entry] of this.entries) if (entry.expiresAt <= at) this.entries.delete(key);
  }
}

export interface BrowserViewData {
  readonly kind: "browser-view";
  readonly sessionId: string;
  state: "pending" | "authenticating" | "live" | "closed";
  timer?: ReturnType<typeof setTimeout>;
  recheck?: ReturnType<typeof setInterval>;
  workspaceId?: string;
  deviceId?: string;
  viewer?: LiveViewer;
  leave?: () => void;
  detachHub?: () => void;
}

type Socket = ServerWebSocket<BrowserViewData>;

export interface BrowserViewSocketDeps {
  readonly client: SqlClient;
  readonly hub: RealtimeHub;
  readonly webOrigin: string | undefined;
  readonly tickets: ViewTickets;
  readonly live: BrowserLive;
  readonly authTimeoutMs?: number;
  readonly recheckMs?: number;
}

/** Acesso de um dispositivo à sessão: do workspace, aberta e com vínculo ativo. */
export async function viewAllowed(client: SqlClient, workspaceId: string, deviceId: string, sessionId: string) {
  if (!(await isDeviceActive(client, deviceId))) return undefined;
  const row = await getSession(client, workspaceId, sessionId);
  if (!row || row.state === "closed" || row.state === "failed") return undefined;
  if (!(await linkActive(client, workspaceId, row.bot_id, row.project_id))) return undefined;
  return row;
}

export function createBrowserViewSocket(deps: BrowserViewSocketDeps) {
  const close = (ws: Socket, code: number, reason: string) => {
    if (ws.data.state === "closed") return;
    ws.data.state = "closed";
    clearTimeout(ws.data.timer);
    clearInterval(ws.data.recheck);
    ws.data.leave?.();
    ws.data.detachHub?.();
    try {
      ws.close(code, reason);
    } catch {
      // já fechado
    }
  };

  const authenticate = async (ws: Socket, ticket: string) => {
    const owner = deps.tickets.consume(ticket, ws.data.sessionId);
    if (!owner) {
      log("warn", "visão do browser recusada", { reason: "ticket" });
      close(ws, BROWSER_VIEW_CLOSE.unauthorized, "unauthorized");
      return;
    }
    const row = await viewAllowed(deps.client, owner.workspaceId, owner.deviceId, ws.data.sessionId);
    if (ws.data.state !== "authenticating") return;
    if (!row) {
      log("warn", "visão do browser recusada", { reason: "access" });
      close(ws, BROWSER_VIEW_CLOSE.unauthorized, "unauthorized");
      return;
    }
    ws.data.workspaceId = owner.workspaceId;
    ws.data.deviceId = owner.deviceId;
    ws.data.detachHub = deps.hub.attach({
      workspaceId: owner.workspaceId,
      deviceId: owner.deviceId,
      wake: () => {},
      close: (code, reason) => close(ws, code, reason),
    });
    const viewer: LiveViewer = {
      deviceId: owner.deviceId,
      send: (text) => {
        if (ws.data.state === "live") ws.send(text);
      },
      busy: () => ws.getBufferedAmount() > BUSY_BYTES,
      close: (code, reason) => close(ws, code, reason),
    };
    ws.data.viewer = viewer;
    ws.data.state = "live";
    ws.data.leave = deps.live.join(row, viewer);
    ws.data.recheck = setInterval(() => {
      const { workspaceId, deviceId } = ws.data;
      if (workspaceId === undefined || deviceId === undefined) return;
      viewAllowed(deps.client, workspaceId, deviceId, ws.data.sessionId).then(
        (still) => {
          if (!still) close(ws, BROWSER_VIEW_CLOSE.gone, "gone");
        },
        () => close(ws, 1011, "unavailable"),
      );
    }, deps.recheckMs ?? RECHECK_MS);
  };

  const websocket: WebSocketHandler<BrowserViewData> = {
    maxPayloadLength: MAX_CLIENT_FRAME_CHARS,
    idleTimeout: 60,
    sendPings: true,
    backpressureLimit: 1024 * 1024,
    closeOnBackpressureLimit: true,
    open(ws) {
      ws.data.timer = setTimeout(() => {
        if (ws.data.state === "pending") close(ws, BROWSER_VIEW_CLOSE.unauthorized, "auth timeout");
      }, deps.authTimeoutMs ?? BROWSER_LIMITS.viewAuthTimeoutMs);
    },
    message(ws, message) {
      if (ws.data.state === "closed" || ws.data.state === "authenticating") return;
      let frame: ReturnType<typeof decodeBrowserViewClientFrame>;
      try {
        if (typeof message !== "string" || message.length > MAX_CLIENT_FRAME_CHARS) throw new Error("frame");
        frame = decodeBrowserViewClientFrame(JSON.parse(message));
      } catch {
        // Nunca registra o quadro recusado: pode ser texto digitado pelo dono.
        close(
          ws,
          ws.data.state === "pending" ? BROWSER_VIEW_CLOSE.unauthorized : BROWSER_VIEW_CLOSE.invalid,
          "invalid",
        );
        return;
      }
      if (ws.data.state === "pending") {
        clearTimeout(ws.data.timer);
        if (frame.type !== "auth") {
          close(ws, BROWSER_VIEW_CLOSE.unauthorized, "unauthorized");
          return;
        }
        ws.data.state = "authenticating";
        authenticate(ws, frame.ticket).catch((err) => {
          log("warn", "visão do browser falhou", { code: errorCode(err) });
          close(ws, 1011, "unavailable");
        });
        return;
      }
      // Já autenticado: só entrada; um segundo `auth` é ignorado. Entrada de quem não controla é descartada.
      if (frame.type === "input" && ws.data.viewer) deps.live.input(ws.data.sessionId, ws.data.viewer, frame.event);
    },
    close(ws) {
      ws.data.state = "closed";
      clearTimeout(ws.data.timer);
      clearInterval(ws.data.recheck);
      ws.data.leave?.();
      ws.data.detachHub?.();
    },
  };

  /** `undefined`: upgrade feito; `Response`: recusado; `null`: outro caminho. */
  const upgrade = (req: Request, server: Server<BrowserViewData>): Response | undefined | null => {
    const match = BROWSER_VIEW_PATH_RE.exec(new URL(req.url).pathname);
    if (!match?.[1]) return null;
    if (req.method !== "GET" || req.headers.get("upgrade")?.toLowerCase() !== "websocket") return null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(match[1]))
      return Response.json(errorBody("invalid_input"), { status: 400, headers: { "Cache-Control": "no-store" } });
    if (!originAcceptable(req.headers, deps.webOrigin)) {
      log("warn", "visão do browser recusada", { reason: "origin" });
      return Response.json(errorBody("forbidden"), { status: 403, headers: { "Cache-Control": "no-store" } });
    }
    const data: BrowserViewData = { kind: "browser-view", sessionId: match[1].toLowerCase(), state: "pending" };
    if (server.upgrade(req, { data })) return undefined;
    return Response.json(errorBody("invalid_input"), { status: 400, headers: { "Cache-Control": "no-store" } });
  };

  return { websocket, upgrade };
}
