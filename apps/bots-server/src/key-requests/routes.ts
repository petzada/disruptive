/**
 * Rotas HTTP de pedidos de chave sob `/api/v1` (`docs/contracts/bots-rpc.md`, spec M2-08, issue #224):
 * - `GET /api/v1/key-requests`
 * - `GET /api/v1/key-requests/:id`
 * - `POST /api/v1/key-requests/:id/resolve` (`{ secretId, access, version }`, com suporte a `Idempotency-Key`)
 * - `POST /api/v1/key-requests/:id/deny` (`{ version }`, com suporte a `Idempotency-Key`)
 *
 * Todas exigem dispositivo autenticado do dono (`Authorization: Bearer <token>`), validam `Origin`
 * quando presente, derivam `workspaceId` da autenticação e nunca expõem valores de segredos.
 */
import { type Context, Hono } from "hono";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import { hashBody } from "../bots/store.ts";
import type { SqlClient } from "../db/client.ts";
import { LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, readBearer } from "../devices/routes.ts";
import { authenticateDevice, type DeviceAuth } from "../devices/store.ts";
import { fail } from "../http.ts";
import type { Access } from "../vault/client.ts";
import type { KeyRequestService } from "./service.ts";
import type { KeyRequestState } from "./store.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_PG_INT = 2_147_483_647;

const KEY_REQUEST_STATES = new Set<KeyRequestState>(["pending", "resolved", "denied", "expired", "cancelled"]);
const RESOLVE_KEYS = new Set(["secretId", "access", "version"]);
const ACCESS_KEYS = new Set(["botIds", "projectIds", "allBots", "ade"]);
const DENY_KEYS = new Set(["version"]);

export interface KeyRequestRoutesDeps {
  readonly client: SqlClient;
  readonly keyRequests: KeyRequestService;
  readonly webOrigin: string | undefined;
}

function encodeKeyRequestCursor(input: {
  state?: KeyRequestState | undefined;
  botId?: string | undefined;
  projectId?: string | undefined;
  runId?: string | undefined;
  createdAt: string;
  id: string;
}): string {
  const payload = [
    "k1",
    input.state ?? "-",
    input.botId ?? "-",
    input.projectId ?? "-",
    input.runId ?? "-",
    input.createdAt,
    input.id,
  ].join("|");
  return Buffer.from(payload, "utf8").toString("base64url");
}

function decodeKeyRequestCursor(
  cursor: string,
  expected: {
    state?: KeyRequestState | undefined;
    botId?: string | undefined;
    projectId?: string | undefined;
    runId?: string | undefined;
  },
): { createdAt: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]{1,384}$/.test(cursor)) return null;
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  const parts = text.split("|");
  if (parts.length !== 7 || parts[0] !== "k1") return null;
  const [, stateToken, botToken, projectToken, runToken, createdAt, id] = parts;
  if (
    stateToken !== (expected.state ?? "-") ||
    botToken !== (expected.botId ?? "-") ||
    projectToken !== (expected.projectId ?? "-") ||
    runToken !== (expected.runId ?? "-") ||
    !createdAt ||
    !id ||
    !UUID.test(id) ||
    Number.isNaN(Date.parse(createdAt))
  ) {
    return null;
  }
  return { createdAt, id: id.toLowerCase() };
}

function parseLimit(value: string | undefined): number | null {
  if (value === undefined) return LIST_DEFAULT_LIMIT;
  if (!/^\d{1,3}$/.test(value)) return null;
  const limit = Number(value);
  return limit >= 1 && limit <= LIST_MAX_LIMIT ? limit : null;
}

function parseIdempotencyHeader(c: Context): string | undefined | "invalid" {
  const raw = c.req.header("idempotency-key");
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return UUID.test(trimmed) ? trimmed.toLowerCase() : "invalid";
}

function parseAccess(value: unknown): Access | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!ACCESS_KEYS.has(key)) return null;
  }
  const parseIds = (raw: unknown): string[] | null => {
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string" && UUID.test(item))) return null;
    return raw.map((item) => item.toLowerCase());
  };
  const botIds = parseIds(rec.botIds);
  const projectIds = parseIds(rec.projectIds);
  if (botIds === null || projectIds === null) return null;
  if (rec.allBots !== undefined && typeof rec.allBots !== "boolean") return null;
  if (rec.ade !== undefined && typeof rec.ade !== "boolean") return null;
  return {
    botIds,
    projectIds,
    allBots: rec.allBots ?? false,
    ade: rec.ade ?? false,
  };
}

async function readStrictJson(
  c: Context,
  maxBytes: number,
  allowedKeys: ReadonlySet<string>,
): Promise<{ raw: string; data: Record<string, unknown> } | null> {
  const contentType = c.req.header("content-type");
  if (!contentType || !/^application\/json\s*(;|$)/i.test(contentType)) return null;
  const declared = c.req.header("content-length");
  if (declared !== undefined && !(/^\d+$/.test(declared) && Number(declared) <= maxBytes)) return null;
  const text = await readBodyLimited(c.req.raw, maxBytes);
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) return null;
  }
  return { raw: text, data: record };
}

async function requireDevice(c: Context<AuthEnv>, deps: KeyRequestRoutesDeps): Promise<DeviceAuth | Response> {
  if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
  const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
  return device ?? fail(c, "unauthenticated");
}

export function createKeyRequestRoutes(deps: KeyRequestRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.get("/key-requests", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;

    const limit = parseLimit(c.req.query("limit"));
    const rawState = c.req.query("state");
    const rawBotId = c.req.query("botId");
    const rawProjectId = c.req.query("projectId");
    const rawRunId = c.req.query("runId");

    if (rawState !== undefined && !KEY_REQUEST_STATES.has(rawState as KeyRequestState)) return fail(c, "invalid_input");
    if (rawBotId !== undefined && !UUID.test(rawBotId)) return fail(c, "invalid_input");
    if (rawProjectId !== undefined && !UUID.test(rawProjectId)) return fail(c, "invalid_input");
    if (rawRunId !== undefined && !UUID.test(rawRunId)) return fail(c, "invalid_input");

    const state = rawState as KeyRequestState | undefined;
    const botId = rawBotId?.toLowerCase();
    const projectId = rawProjectId?.toLowerCase();
    const runId = rawRunId?.toLowerCase();

    const rawAfter = c.req.query("after");
    const after =
      rawAfter === undefined ? undefined : decodeKeyRequestCursor(rawAfter, { state, botId, projectId, runId });
    if (limit === null || after === null) return fail(c, "invalid_input");

    const page = await deps.keyRequests.list(device.workspaceId, {
      ...(state !== undefined ? { state } : {}),
      ...(botId !== undefined ? { botId } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(runId !== undefined ? { runId } : {}),
      ...(after !== undefined ? { after } : {}),
      limit,
    });
    const last = page.items.at(-1);
    return c.json(
      {
        items: page.items,
        nextCursor:
          page.hasMore && last && page.lastCreatedAt !== undefined
            ? encodeKeyRequestCursor({
                state,
                botId,
                projectId,
                runId,
                createdAt: page.lastCreatedAt,
                id: last.id,
              })
            : null,
      },
      200,
    );
  });

  routes.get("/key-requests/:id", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId)) return fail(c, "invalid_input");
    const card = await deps.keyRequests.get(device.workspaceId, rawId.toLowerCase());
    if (card === undefined) return fail(c, "not_found");
    return c.json(card, 200);
  });

  routes.post("/key-requests/:id/resolve", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId) || Object.keys(c.req.query()).length > 0) return fail(c, "invalid_input");
    const keyRequestId = rawId.toLowerCase();

    const idemKey = parseIdempotencyHeader(c);
    if (idemKey === "invalid") return fail(c, "invalid_input");

    const body = await readStrictJson(c, MAX_BODY_BYTES, RESOLVE_KEYS);
    if (body === null) return fail(c, "invalid_input");

    const rawSecretId = body.data.secretId;
    const rawVersion = body.data.version;
    const access = parseAccess(body.data.access);
    if (typeof rawSecretId !== "string" || !UUID.test(rawSecretId)) return fail(c, "invalid_input");
    if (typeof rawVersion !== "number" || !Number.isInteger(rawVersion) || rawVersion < 1 || rawVersion > MAX_PG_INT) {
      return fail(c, "invalid_input");
    }
    if (access === null) return fail(c, "invalid_input");

    const result = await deps.keyRequests.resolve({
      workspaceId: device.workspaceId,
      keyRequestId,
      memberId: device.memberId,
      deviceId: device.deviceId,
      secretId: rawSecretId.toLowerCase(),
      access,
      version: rawVersion,
      ...(idemKey !== undefined
        ? {
            idempotency: {
              operation: `POST /key-requests/${keyRequestId}/resolve`,
              key: idemKey,
              bodyHash: hashBody(body.raw),
            },
          }
        : {}),
    });

    if (!result.ok) {
      switch (result.reason) {
        case "not_found":
        case "secret_not_found":
          return fail(c, "not_found");
        case "conflict":
          return fail(c, "conflict");
        case "expired":
          return fail(c, "expired");
        case "device_revoked":
          return fail(c, "unauthenticated");
        case "forbidden":
        case "scope_expansion":
          return fail(c, "forbidden");
        case "purpose_mismatch":
        case "insufficient_scope":
          return fail(c, "invalid_input");
        case "audit_failed":
          return fail(c, "unavailable");
      }
    }

    return c.json(result.card, 200);
  });

  routes.post("/key-requests/:id/deny", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId) || Object.keys(c.req.query()).length > 0) return fail(c, "invalid_input");
    const keyRequestId = rawId.toLowerCase();

    const idemKey = parseIdempotencyHeader(c);
    if (idemKey === "invalid") return fail(c, "invalid_input");

    const body = await readStrictJson(c, MAX_BODY_BYTES, DENY_KEYS);
    if (body === null) return fail(c, "invalid_input");

    const rawVersion = body.data.version;
    if (typeof rawVersion !== "number" || !Number.isInteger(rawVersion) || rawVersion < 1 || rawVersion > MAX_PG_INT) {
      return fail(c, "invalid_input");
    }

    const result = await deps.keyRequests.deny({
      workspaceId: device.workspaceId,
      keyRequestId,
      memberId: device.memberId,
      deviceId: device.deviceId,
      version: rawVersion,
      ...(idemKey !== undefined
        ? {
            idempotency: {
              operation: `POST /key-requests/${keyRequestId}/deny`,
              key: idemKey,
              bodyHash: hashBody(body.raw),
            },
          }
        : {}),
    });

    if (!result.ok) {
      switch (result.reason) {
        case "not_found":
          return fail(c, "not_found");
        case "conflict":
          return fail(c, "conflict");
        case "expired":
          return fail(c, "expired");
        case "device_revoked":
          return fail(c, "unauthenticated");
        case "forbidden":
          return fail(c, "forbidden");
        case "audit_failed":
          return fail(c, "unavailable");
      }
    }

    return c.json(result.card, 200);
  });

  return routes;
}
