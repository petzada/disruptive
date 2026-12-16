/**
 * Rotas HTTP somente leitura de uso de modelos sob `/api/v1` (`docs/contracts/bots-rpc.md`, spec M2-12, issue #188).
 *
 * - `GET /api/v1/usage` (filtros opcionais: `from`, `to`, `botId`, `after`, `limit`)
 *
 * Exige dispositivo autenticado (`Authorization: Bearer <token>`), valida `Origin` quando presente,
 * deriva `workspaceId` da autenticação e recusa parâmetros desconhecidos ou inválidos.
 * Não expõe nenhum comando de escrita nem teto de gastos.
 */
import { type Context, Hono } from "hono";
import { originAcceptable } from "../auth/origin.ts";
import type { AuthEnv } from "../auth/routes.ts";
import type { SqlClient } from "../db/client.ts";
import { LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, readBearer } from "../devices/routes.ts";
import { authenticateDevice, type DeviceAuth } from "../devices/store.ts";
import { fail } from "../http.ts";
import { queryUsage, type UsageCursor } from "./store.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const ALLOWED_QUERY_KEYS = new Set(["from", "to", "botId", "after", "limit"]);

export interface UsageRoutesDeps {
  readonly client: SqlClient;
  readonly webOrigin: string | undefined;
}

interface UsageCursorFilters {
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly botId?: string | undefined;
}

export function encodeUsageCursor(filters: UsageCursorFilters, key: UsageCursor): string {
  const payload = JSON.stringify({
    v: "u1",
    f: {
      from: filters.from ?? null,
      to: filters.to ?? null,
      botId: filters.botId ?? null,
    },
    k: {
      botId: key.botId,
      model: key.model,
      currency: key.currency,
    },
  });
  return Buffer.from(payload, "utf8").toString("base64url");
}

export function decodeUsageCursor(cursor: string, expected: UsageCursorFilters): UsageCursor | null {
  if (!/^[A-Za-z0-9_-]{1,1024}$/.test(cursor)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== "u1") return null;
  const f = obj.f as Record<string, unknown> | undefined;
  const k = obj.k as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || !k || typeof k !== "object") return null;
  if (f.from !== (expected.from ?? null) || f.to !== (expected.to ?? null) || f.botId !== (expected.botId ?? null)) {
    return null;
  }
  if (typeof k.botId !== "string" || !UUID_RE.test(k.botId)) return null;
  if (typeof k.model !== "string" || k.model.trim().length < 1 || k.model.length > 200) return null;
  if (k.currency !== null && (typeof k.currency !== "string" || !CURRENCY_RE.test(k.currency))) return null;
  return {
    botId: k.botId.toLowerCase(),
    model: k.model,
    currency: k.currency as string | null,
  };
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

async function requireDevice(c: Context<AuthEnv>, deps: UsageRoutesDeps): Promise<DeviceAuth | Response> {
  if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
  const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
  return device ?? fail(c, "unauthenticated");
}

export function createUsageRoutes(deps: UsageRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.get("/usage", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    if (hasUnknownQueryParam(c, ALLOWED_QUERY_KEYS)) return fail(c, "invalid_input");

    const limit = parseLimit(c.req.query("limit"));
    const from = parseIsoTimestamp(c.req.query("from"));
    const to = parseIsoTimestamp(c.req.query("to"));
    const rawBotId = c.req.query("botId");

    if (limit === null || from === null || to === null) return fail(c, "invalid_input");
    if (from !== undefined && to !== undefined && Date.parse(from) > Date.parse(to)) return fail(c, "invalid_input");
    if (rawBotId !== undefined && !UUID_RE.test(rawBotId)) return fail(c, "invalid_input");

    const botId = rawBotId?.toLowerCase();
    const filters: UsageCursorFilters = { from, to, botId };

    const rawAfter = c.req.query("after");
    const after = rawAfter === undefined ? undefined : decodeUsageCursor(rawAfter, filters);
    if (after === null) return fail(c, "invalid_input");

    const page = await queryUsage(deps.client, device.workspaceId, {
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(botId !== undefined ? { botId } : {}),
      ...(after !== undefined ? { after } : {}),
      limit,
    });

    const last = page.items.at(-1);
    return c.json(
      {
        items: page.items,
        totals: page.totals,
        nextCursor:
          page.hasMore && last !== undefined
            ? encodeUsageCursor(filters, {
                botId: last.botId,
                model: last.model,
                currency: last.currency,
              })
            : null,
      },
      200,
    );
  });

  return routes;
}
