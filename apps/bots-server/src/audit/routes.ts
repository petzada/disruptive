/**
 * Rotas HTTP somente leitura de auditoria sob `/api/v1` (`docs/contracts/bots-rpc.md`, spec M2-12, issue #188).
 *
 * - `GET /api/v1/audit` (filtros opcionais: `from`, `to`, `botId`, `actorId`, `action`, `result`, `after`, `limit`)
 * - `GET /api/v1/audit/integrity` (estado da cadeia via `verifyAuditChain`)
 *
 * Exigem dispositivo autenticado (`Authorization: Bearer <token>`), validam `Origin` quando presente,
 * derivam `workspaceId` da autenticação e nunca expõem comandos que alterem o histórico.
 */
import { type Context, Hono } from "hono";
import { originAcceptable } from "../auth/origin.ts";
import type { AuthEnv } from "../auth/routes.ts";
import type { SqlClient } from "../db/client.ts";
import { LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, readBearer } from "../devices/routes.ts";
import { authenticateDevice, type DeviceAuth } from "../devices/store.ts";
import { fail } from "../http.ts";
import { type AuditResult, uuidCase, verifyAuditChain } from "./chain.ts";
import { type AuditCursor, queryAuditLog } from "./query.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const ACTOR_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ACTION_RE = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/;
const RESULTS = new Set<AuditResult>(["allowed", "denied", "succeeded", "failed", "blocked"]);
const ALLOWED_AUDIT_QUERY_KEYS = new Set(["from", "to", "botId", "actorId", "action", "result", "after", "limit"]);
const ALLOWED_INTEGRITY_QUERY_KEYS = new Set<string>();

export interface AuditRoutesDeps {
  readonly client: SqlClient;
  readonly webOrigin: string | undefined;
}

interface AuditCursorFilters {
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly botId?: string | undefined;
  readonly actorId?: string | undefined;
  readonly action?: string | undefined;
  readonly result?: AuditResult | undefined;
}

export function encodeAuditCursor(filters: AuditCursorFilters, key: AuditCursor): string {
  const payload = JSON.stringify({
    v: "au1",
    f: {
      from: filters.from ?? null,
      to: filters.to ?? null,
      botId: filters.botId ?? null,
      actorId: filters.actorId ?? null,
      action: filters.action ?? null,
      result: filters.result ?? null,
    },
    k: {
      createdAt: key.createdAt,
      seq: key.seq,
    },
  });
  return Buffer.from(payload, "utf8").toString("base64url");
}

export function decodeAuditCursor(cursor: string, expected: AuditCursorFilters): AuditCursor | null {
  if (!/^[A-Za-z0-9_-]{1,1024}$/.test(cursor)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== "au1") return null;
  const f = obj.f as Record<string, unknown> | undefined;
  const k = obj.k as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || !k || typeof k !== "object") return null;
  if (
    f.from !== (expected.from ?? null) ||
    f.to !== (expected.to ?? null) ||
    f.botId !== (expected.botId ?? null) ||
    f.actorId !== (expected.actorId ?? null) ||
    f.action !== (expected.action ?? null) ||
    f.result !== (expected.result ?? null)
  ) {
    return null;
  }
  if (typeof k.createdAt !== "string" || !ISO_TS_RE.test(k.createdAt) || Number.isNaN(Date.parse(k.createdAt))) {
    return null;
  }
  if (typeof k.seq !== "number" || !Number.isSafeInteger(k.seq) || k.seq < 1) return null;
  return { createdAt: k.createdAt, seq: k.seq };
}

function parseLimit(value: string | undefined): number | null {
  if (value === undefined) return LIST_DEFAULT_LIMIT;
  if (!/^\d{1,3}$/.test(value)) return null;
  const limit = Number(value);
  return limit >= 1 && limit <= LIST_MAX_LIMIT ? limit : null;
}

function parseIsoTimestamp(value: string | undefined): string | undefined | null {
  if (value === undefined) return undefined;
  if (!ISO_TS_RE.test(value)) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString();
}

function hasUnknownQueryParam(c: Context, allowed: ReadonlySet<string>): boolean {
  const url = new URL(c.req.url);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key)) return true;
  }
  return false;
}

async function requireDevice(c: Context<AuthEnv>, deps: AuditRoutesDeps): Promise<DeviceAuth | Response> {
  if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
  const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
  return device ?? fail(c, "unauthenticated");
}

export function createAuditRoutes(deps: AuditRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.get("/audit", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    if (hasUnknownQueryParam(c, ALLOWED_AUDIT_QUERY_KEYS)) return fail(c, "invalid_input");

    const limit = parseLimit(c.req.query("limit"));
    const from = parseIsoTimestamp(c.req.query("from"));
    const to = parseIsoTimestamp(c.req.query("to"));
    const rawBotId = c.req.query("botId");
    const rawActorId = c.req.query("actorId");
    const rawAction = c.req.query("action");
    const rawResult = c.req.query("result");

    if (limit === null || from === null || to === null) return fail(c, "invalid_input");
    if (from !== undefined && to !== undefined && Date.parse(from) > Date.parse(to)) return fail(c, "invalid_input");
    if (rawBotId !== undefined && !UUID_RE.test(rawBotId)) return fail(c, "invalid_input");
    if (rawActorId !== undefined && !ACTOR_ID_RE.test(rawActorId)) return fail(c, "invalid_input");
    if (rawAction !== undefined && (rawAction.length > 64 || !ACTION_RE.test(rawAction))) {
      return fail(c, "invalid_input");
    }
    if (rawResult !== undefined && !RESULTS.has(rawResult as AuditResult)) return fail(c, "invalid_input");

    const botId = rawBotId !== undefined ? uuidCase(rawBotId) : undefined;
    const actorId =
      rawActorId !== undefined ? (UUID_RE.test(rawActorId) ? uuidCase(rawActorId) : rawActorId) : undefined;
    const action = rawAction;
    const result = rawResult as AuditResult | undefined;
    const filters: AuditCursorFilters = { from, to, botId, actorId, action, result };

    const rawAfter = c.req.query("after");
    const after = rawAfter === undefined ? undefined : decodeAuditCursor(rawAfter, filters);
    if (after === null) return fail(c, "invalid_input");

    const page = await queryAuditLog(deps.client, device.workspaceId, {
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(botId !== undefined ? { botId } : {}),
      ...(actorId !== undefined ? { actorId } : {}),
      ...(action !== undefined ? { action } : {}),
      ...(result !== undefined ? { result } : {}),
      ...(after !== undefined ? { after } : {}),
      limit,
    });

    const last = page.items.at(-1);
    return c.json(
      {
        items: page.items,
        nextCursor:
          page.hasMore && last !== undefined
            ? encodeAuditCursor(filters, { createdAt: last.createdAt, seq: last.seq })
            : null,
      },
      200,
    );
  });

  routes.get("/audit/integrity", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    if (hasUnknownQueryParam(c, ALLOWED_INTEGRITY_QUERY_KEYS)) return fail(c, "invalid_input");

    const verification = await verifyAuditChain(deps.client, device.workspaceId);
    return c.json(
      {
        ok: verification.ok,
        checked: verification.checked,
        verifiedThrough: verification.verifiedThrough,
        headSeq: verification.headSeq,
        ...(verification.firstInvalidSeq !== undefined ? { firstInvalidSeq: verification.firstInvalidSeq } : {}),
        ...(verification.firstBreak !== undefined ? { reason: verification.firstBreak.reason } : {}),
      },
      200,
    );
  });

  return routes;
}
