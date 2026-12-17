import { type Context, Hono } from "hono";
import { AttemptLimiter, type LimitRule } from "../auth/limiter.ts";
import { isAllowedOrigin, originAcceptable, pairingClaimOriginAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited, requireOwnerSession } from "../auth/routes.ts";
import { authenticateSession, readSessionCookie } from "../auth/session.ts";
import type { SqlClient } from "../db/client.ts";
import type { RealtimeHub } from "../events/hub.ts";
import { CLOSE_UNAUTHORIZED } from "../events/socket.ts";
import { fail } from "../http.ts";
import { log } from "../log.ts";
import {
  claimPairing,
  createPairing,
  DEFAULT_PAIRING,
  type DeviceKind,
  normalizeDeviceLabel,
  PAIRING_CODE_PATTERN,
  PairingCodeHasher,
  type PairingOptions,
} from "./pairing.ts";
import {
  authenticateDevice,
  type DeviceAuth,
  EVENT_TICKET_TTL_MS,
  issueEventTicket,
  listDevices,
  revokeDevice,
} from "./store.ts";

/** Limites em memória, em janela deslizante. */
export const DEFAULT_DEVICE_LIMITS = {
  /** Códigos tentados por endereço da conexão (o desafio tem o próprio limite de erros no banco). */
  claimSource: { max: 20, windowMs: 15 * 60 * 1000 },
  /** Desafios emitidos por sessão do dono. */
  pairingSession: { max: 10, windowMs: 15 * 60 * 1000 },
  /** Tickets de eventos por dispositivo. */
  ticketDevice: { max: 30, windowMs: 60 * 1000 },
} as const satisfies Record<string, LimitRule>;

export const LIST_DEFAULT_LIMIT = 50;
export const LIST_MAX_LIMIT = 100;
const MAX_BODY_BYTES = 4096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DeviceDeps {
  client: SqlClient;
  /** Origem HTTPS exata da web do dono. Requisições de navegador de outra origem são recusadas. */
  webOrigin: string | undefined;
  hub: RealtimeHub;
  codeHasher?: PairingCodeHasher;
  limiter?: AttemptLimiter;
  limits?: Record<keyof typeof DEFAULT_DEVICE_LIMITS, LimitRule>;
  pairing?: PairingOptions;
  ticketTtlMs?: number;
}

/** Quem chama uma rota de dispositivos: o dono pela sessão web ou um dispositivo pelo token. */
type Caller = { workspaceId: string; memberId: string; deviceId?: string };

/** `Authorization: Bearer <token>`. `null` se o cabeçalho existe mas está fora da forma. */
export function readBearer(header: string | undefined): string | undefined | null {
  if (header === undefined) return undefined;
  const match = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

async function authenticateCaller(c: Context<AuthEnv>, deps: DeviceDeps): Promise<Caller | Response> {
  const authorization = c.req.header("authorization");
  if (authorization !== undefined) {
    if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
    const device = await authenticateDevice(deps.client, readBearer(authorization) ?? undefined);
    if (device === undefined) return fail(c, "unauthenticated");
    return { workspaceId: device.workspaceId, memberId: device.memberId, deviceId: device.deviceId };
  }
  if (!SAFE_METHODS.has(c.req.method) && !isAllowedOrigin(c.req.raw.headers, deps.webOrigin)) {
    return fail(c, "forbidden");
  }
  const session = await authenticateSession(deps.client, readSessionCookie(c.req.header("cookie")));
  if (session === undefined) return fail(c, "unauthenticated");
  return { workspaceId: session.workspaceId, memberId: session.memberId };
}

async function requireDevice(c: Context<AuthEnv>, deps: DeviceDeps): Promise<DeviceAuth | Response> {
  if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
  const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
  return device ?? fail(c, "unauthenticated");
}

/** Lê um objeto JSON com exatamente estas chaves. Qualquer outra forma vira `null`. */
async function readExactJson(c: Context, keys: readonly string[]): Promise<Record<string, unknown> | null> {
  const type = c.req.header("content-type") ?? "";
  if (!/^application\/json\s*(;|$)/i.test(type)) return null;
  const declared = c.req.header("content-length");
  if (declared !== undefined && !(/^\d+$/.test(declared) && Number(declared) <= MAX_BODY_BYTES)) return null;
  const text = await readBodyLimited(c.req.raw, MAX_BODY_BYTES);
  if (text === null) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const actual = Object.keys(body);
  if (actual.length !== keys.length || !keys.every((key) => actual.includes(key))) return null;
  return body as Record<string, unknown>;
}

/** Cursor opaco da lista de dispositivos: o id do último item, com versão. */
export function encodeDeviceCursor(id: string): string {
  return Buffer.from(`d1:${id}`, "utf8").toString("base64url");
}

export function decodeDeviceCursor(cursor: string): string | null {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(cursor)) return null;
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  if (!text.startsWith("d1:")) return null;
  const id = text.slice(3);
  return UUID.test(id) ? id.toLowerCase() : null;
}

function parseLimit(value: string | undefined): number | null {
  if (value === undefined) return LIST_DEFAULT_LIMIT;
  if (!/^\d{1,3}$/.test(value)) return null;
  const limit = Number(value);
  return limit >= 1 && limit <= LIST_MAX_LIMIT ? limit : null;
}

/**
 * Pareamento, dispositivos e tickets de eventos, sob `/api/v1`:
 * `POST /pairings`, `POST /devices`, `GET /devices`, `DELETE /devices/:id` e `POST /events/tickets`.
 */
export function createDeviceRoutes(deps: DeviceDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  const limiter = deps.limiter ?? new AttemptLimiter();
  const limits = deps.limits ?? DEFAULT_DEVICE_LIMITS;
  const codeHasher = deps.codeHasher ?? new PairingCodeHasher();
  const pairing = deps.pairing ?? DEFAULT_PAIRING;
  const ticketTtlMs = deps.ticketTtlMs ?? EVENT_TICKET_TTL_MS;

  routes.post("/pairings", requireOwnerSession(deps), async (c) => {
    const session = c.var.ownerSession;
    const reservation = limiter.take([[`pairing:${session.sessionId}`, limits.pairingSession]]);
    if (!reservation.ok) return fail(c, "rate_limited", reservation.retryAfterMs);
    const created = await createPairing(deps.client, session, codeHasher, pairing);
    if (created === undefined) return fail(c, "unauthenticated");
    log("info", "pareamento emitido");
    return c.json(created, 201);
  });

  routes.post("/devices", async (c) => {
    if (!pairingClaimOriginAcceptable(c.req.raw.headers, deps.webOrigin)) {
      log("warn", "pareamento recusado", { reason: "origin" });
      return fail(c, "forbidden");
    }
    const body = await readExactJson(c, ["code", "label", "kind"]);
    if (body === null) return fail(c, "invalid_input");
    const code = body.code;
    const label = normalizeDeviceLabel(body.label);
    const kind = body.kind;
    if (typeof code !== "string" || !PAIRING_CODE_PATTERN.test(code) || label === null) {
      return fail(c, "invalid_input");
    }
    if (kind !== "desktop" && kind !== "pwa") return fail(c, "invalid_input");

    const reservation = limiter.take([[`claim:${c.env?.remoteAddress ?? "unknown"}`, limits.claimSource]]);
    if (!reservation.ok) {
      log("warn", "pareamento recusado", { reason: "rate_limited" });
      return fail(c, "rate_limited", reservation.retryAfterMs);
    }
    const result = await claimPairing(deps.client, codeHasher, { code, label, kind: kind as DeviceKind }, pairing);
    if (!result.ok) {
      log("warn", "pareamento recusado", { reason: "code" });
      return fail(c, "unauthenticated");
    }
    reservation.release();
    log("info", "dispositivo pareado", { kind });
    return c.json({ deviceId: result.deviceId, token: result.token }, 201);
  });

  routes.get("/devices", async (c) => {
    const caller = await authenticateCaller(c, deps);
    if (caller instanceof Response) return caller;
    const limit = parseLimit(c.req.query("limit"));
    const rawAfter = c.req.query("after");
    const after = rawAfter === undefined ? undefined : decodeDeviceCursor(rawAfter);
    if (limit === null || after === null) return fail(c, "invalid_input");
    const page = await listDevices(deps.client, caller.workspaceId, after, limit);
    if (page === null) return fail(c, "invalid_input");
    const last = page.items.at(-1);
    return c.json({ items: page.items, nextCursor: page.hasMore && last ? encodeDeviceCursor(last.id) : null });
  });

  routes.delete("/devices/:id", async (c) => {
    const caller = await authenticateCaller(c, deps);
    if (caller instanceof Response) return caller;
    const id = c.req.param("id");
    if (!UUID.test(id)) return fail(c, "invalid_input");
    const deviceId = id.toLowerCase();
    const actor =
      caller.deviceId !== undefined
        ? ({ type: "device", id: caller.deviceId } as const)
        : ({ type: "owner", id: caller.memberId } as const);
    const result = await revokeDevice(deps.client, caller.workspaceId, deviceId, { actor });
    if (result === undefined) return fail(c, "not_found");
    // Depois do commit: fecha os canais abertos do dispositivo e avisa os demais.
    const closed = deps.hub.closeDevice(deviceId, CLOSE_UNAUTHORIZED, "revoked");
    if (result.event !== undefined) deps.hub.notify(caller.workspaceId);
    if (result.revoked) {
      log("info", "dispositivo revogado", { by: caller.deviceId === undefined ? "owner" : "device", closed });
    }
    return c.body(null, 204);
  });

  routes.post("/events/tickets", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const reservation = limiter.take([[`ticket:${device.deviceId}`, limits.ticketDevice]]);
    if (!reservation.ok) return fail(c, "rate_limited", reservation.retryAfterMs);
    const issued = await issueEventTicket(deps.client, device, ticketTtlMs);
    if (issued === "revoked") return fail(c, "unauthenticated");
    if (issued === "limit") return fail(c, "rate_limited", ticketTtlMs);
    return c.json(issued, 201);
  });

  return routes;
}
