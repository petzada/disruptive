/**
 * Rotas HTTP de aprovações sob `/api/v1` (`docs/contracts/bots-rpc.md`, spec M2-07, issue #175).
 *
 * - `GET /api/v1/approvals` (filtros opcionais: `state`, `botId`, `projectId`, `runId`, `after`, `limit`)
 * - `GET /api/v1/approvals/:id`
 * - `POST /api/v1/approvals/:id/decision` (`{ version, decision, reason? }`, com suporte a `Idempotency-Key`)
 *
 * Todas exigem dispositivo autenticado (`Authorization: Bearer <token>`), validam `Origin` quando presente,
 * derivam `workspaceId` da autenticação e recusam chaves desconhecidas antes de qualquer efeito.
 */
import { type Context, Hono } from "hono";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import { hashBody, lookupIdempotency, saveIdempotency } from "../bots/store.ts";
import type { SqlClient } from "../db/client.ts";
import { LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, readBearer } from "../devices/routes.ts";
import { authenticateDevice, type DeviceAuth } from "../devices/store.ts";
import { fail } from "../http.ts";
import type { ApprovalService } from "./service.ts";
import { APPROVAL_REASON_MAX, type ApprovalDecisionKind, type ApprovalState } from "./store.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DECISION_BODY_BYTES = 8 * 1024;
const MAX_PG_INT = 2_147_483_647;

const APPROVAL_STATES = new Set<ApprovalState>(["pending", "approved", "denied", "expired", "cancelled"]);
const APPROVAL_DECISIONS = new Set<ApprovalDecisionKind>(["approve", "deny"]);
const DECISION_KEYS = new Set(["version", "decision", "reason"]);

export interface ApprovalRoutesDeps {
  readonly client: SqlClient;
  readonly approvals: ApprovalService;
  readonly webOrigin: string | undefined;
}

export function encodeApprovalCursor(input: {
  state?: ApprovalState | undefined;
  botId?: string | undefined;
  projectId?: string | undefined;
  runId?: string | undefined;
  createdAt: string;
  id: string;
}): string {
  const payload = [
    "a1",
    input.state ?? "-",
    input.botId ?? "-",
    input.projectId ?? "-",
    input.runId ?? "-",
    input.createdAt,
    input.id,
  ].join("|");
  return Buffer.from(payload, "utf8").toString("base64url");
}

export function decodeApprovalCursor(
  cursor: string,
  expected: {
    state?: ApprovalState | undefined;
    botId?: string | undefined;
    projectId?: string | undefined;
    runId?: string | undefined;
  },
): { createdAt: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]{1,384}$/.test(cursor)) return null;
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  const parts = text.split("|");
  if (parts.length !== 7 || parts[0] !== "a1") return null;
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

async function requireDevice(c: Context<AuthEnv>, deps: ApprovalRoutesDeps): Promise<DeviceAuth | Response> {
  if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
  const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
  return device ?? fail(c, "unauthenticated");
}

export function createApprovalRoutes(deps: ApprovalRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.get("/approvals", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;

    const limit = parseLimit(c.req.query("limit"));
    const rawState = c.req.query("state");
    const rawBotId = c.req.query("botId");
    const rawProjectId = c.req.query("projectId");
    const rawRunId = c.req.query("runId");

    if (rawState !== undefined && !APPROVAL_STATES.has(rawState as ApprovalState)) return fail(c, "invalid_input");
    if (rawBotId !== undefined && !UUID.test(rawBotId)) return fail(c, "invalid_input");
    if (rawProjectId !== undefined && !UUID.test(rawProjectId)) return fail(c, "invalid_input");
    if (rawRunId !== undefined && !UUID.test(rawRunId)) return fail(c, "invalid_input");

    const state = rawState as ApprovalState | undefined;
    const botId = rawBotId?.toLowerCase();
    const projectId = rawProjectId?.toLowerCase();
    const runId = rawRunId?.toLowerCase();

    const rawAfter = c.req.query("after");
    const after =
      rawAfter === undefined ? undefined : decodeApprovalCursor(rawAfter, { state, botId, projectId, runId });
    if (limit === null || after === null) return fail(c, "invalid_input");

    const page = await deps.approvals.list(device.workspaceId, {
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
            ? encodeApprovalCursor({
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

  routes.get("/approvals/:id", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId)) return fail(c, "invalid_input");
    const card = await deps.approvals.get(device.workspaceId, rawId.toLowerCase());
    if (card === undefined) return fail(c, "not_found");
    return c.json(card, 200);
  });

  routes.post("/approvals/:id/decision", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId)) return fail(c, "invalid_input");
    const approvalId = rawId.toLowerCase();

    const idemKey = parseIdempotencyHeader(c);
    if (idemKey === "invalid") return fail(c, "invalid_input");

    const body = await readStrictJson(c, MAX_DECISION_BODY_BYTES, DECISION_KEYS);
    if (body === null) return fail(c, "invalid_input");

    const rawVersion = body.data.version;
    const rawDecision = body.data.decision;
    if (typeof rawVersion !== "number" || !Number.isInteger(rawVersion) || rawVersion < 1 || rawVersion > MAX_PG_INT) {
      return fail(c, "invalid_input");
    }
    if (typeof rawDecision !== "string" || !APPROVAL_DECISIONS.has(rawDecision as ApprovalDecisionKind)) {
      return fail(c, "invalid_input");
    }
    const decision = rawDecision as ApprovalDecisionKind;

    let reason: string | undefined;
    if (body.data.reason !== undefined) {
      if (typeof body.data.reason !== "string" || body.data.reason.length > APPROVAL_REASON_MAX) {
        return fail(c, "invalid_input");
      }
      reason = body.data.reason;
    }

    const bodyHash = hashBody(body.raw);
    const operation = `POST /approvals/${approvalId}/decision`;
    if (idemKey !== undefined) {
      const prior = await lookupIdempotency(deps.client, {
        workspaceId: device.workspaceId,
        actorKey: device.deviceId,
        operation,
        key: idemKey,
        bodyHash,
      });
      if (prior.kind === "conflict") return fail(c, "conflict");
      if (prior.kind === "hit") return c.json(prior.response, prior.status as 200);
    }

    const result = await deps.approvals.decide({
      workspaceId: device.workspaceId,
      approvalId,
      memberId: device.memberId,
      deviceId: device.deviceId,
      version: rawVersion,
      decision,
      ...(reason !== undefined ? { reason } : {}),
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
        case "audit_failed":
          return fail(c, "unavailable");
      }
    }

    if (idemKey !== undefined) {
      await saveIdempotency(deps.client, {
        workspaceId: device.workspaceId,
        actorKey: device.deviceId,
        operation,
        key: idemKey,
        bodyHash,
        status: 200,
        response: result.card as unknown as Record<string, unknown>,
      });
    }
    return c.json(result.card, 200);
  });

  return routes;
}
