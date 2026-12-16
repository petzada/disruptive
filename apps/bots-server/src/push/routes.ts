import { type Context, Hono } from "hono";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import type { SqlClient } from "../db/client.ts";
import { readBearer } from "../devices/routes.ts";
import { authenticateDevice, type DeviceAuth } from "../devices/store.ts";
import { fail } from "../http.ts";
import { log } from "../log.ts";
import { parseAuthSecret, parseP256dh } from "./crypto.ts";
import { type PushDnsResolve, validatePushEndpoint } from "./egress.ts";
import type { PushService } from "./service.ts";
import { deletePushSubscription, upsertPushSubscription } from "./store.ts";

const MAX_BODY_BYTES = 4096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PushRoutesDeps {
  client: SqlClient;
  webOrigin: string | undefined;
  push: PushService;
  resolve?: PushDnsResolve;
}

async function requireDevice(c: Context<AuthEnv>, deps: PushRoutesDeps): Promise<DeviceAuth | Response> {
  if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
  const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
  return device ?? fail(c, "unauthenticated");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(obj: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(obj);
  return actual.length === keys.length && keys.every((k) => actual.includes(k));
}

async function readSubscriptionBody(c: Context): Promise<{ endpoint: string; p256dh: string; auth: string } | null> {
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
  if (!isPlainObject(body) || !hasExactKeys(body, ["endpoint", "keys"])) return null;
  if (typeof body.endpoint !== "string" || !isPlainObject(body.keys)) return null;
  if (!hasExactKeys(body.keys, ["p256dh", "auth"])) return null;
  if (typeof body.keys.p256dh !== "string" || typeof body.keys.auth !== "string") return null;
  return {
    endpoint: body.endpoint,
    p256dh: body.keys.p256dh,
    auth: body.keys.auth,
  };
}

/**
 * Rotas de Web Push sob `/api/v1`:
 * - `GET /push/key`
 * - `POST /push/subscriptions`
 * - `DELETE /push/subscriptions/:id`
 */
export function createPushRoutes(deps: PushRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.get("/push/key", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    if (deps.push.publicKey === undefined) return fail(c, "unavailable");
    return c.json({ publicKey: deps.push.publicKey }, 200);
  });

  routes.post("/push/subscriptions", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;

    const body = await readSubscriptionBody(c);
    if (body === null) return fail(c, "invalid_input");
    if (parseP256dh(body.p256dh) === null || parseAuthSecret(body.auth) === null) {
      return fail(c, "invalid_input");
    }

    const target = await validatePushEndpoint(body.endpoint, deps.resolve ? { resolve: deps.resolve } : undefined);
    if (!target.ok) {
      log("warn", "assinatura push recusada pelo controle de saída", { reason: target.reason });
      return fail(c, "invalid_input");
    }

    const created = await upsertPushSubscription(deps.client, {
      workspaceId: device.workspaceId,
      deviceId: device.deviceId,
      endpoint: body.endpoint,
      p256dh: body.p256dh,
      auth: body.auth,
    });
    log("info", "assinatura push registrada");
    return c.json({ id: created.id }, 201);
  });

  routes.delete("/push/subscriptions/:id", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;

    const id = c.req.param("id");
    if (!UUID.test(id)) return fail(c, "invalid_input");
    const removed = await deletePushSubscription(deps.client, device.workspaceId, device.deviceId, id.toLowerCase());
    if (!removed) return fail(c, "not_found");
    return c.body(null, 204);
  });

  return routes;
}
