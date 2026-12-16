import { type Context, Hono } from "hono";
import type { ConnectionState } from "../../../../packages/contracts/src/connections.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import { hashBody, lookupIdempotency, saveIdempotency } from "../bots/store.ts";
import type { SqlClient } from "../db/client.ts";
import { LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, readBearer } from "../devices/routes.ts";
import { authenticateDevice, type DeviceAuth } from "../devices/store.ts";
import { fail } from "../http.ts";
import { createAdeVaultRoutes } from "./ade.ts";
import { type Access, listSecretMetadata, type Secret, type VaultSocket } from "./client.ts";
import { connectionRoutes } from "./connections.ts";
import type { RequestProvider } from "./providers.ts";
import { type Change, changeSecret, VaultError } from "./store.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const types: Secret["type"][] = ["github_token", "api_key", "oauth", "env_bundle", "custom"];
function invalid(): never {
  throw new VaultError("invalid_input");
}
function fields(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((k) => !keys.includes(k)))
    invalid();
  return value as Record<string, unknown>;
}
function ids(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string" && UUID.test(id))) invalid();
  return value;
}
function accessOf(value: unknown): Access {
  const a = fields(value, ["botIds", "projectIds", "allBots", "ade"]);
  if (
    (a.allBots !== undefined && typeof a.allBots !== "boolean") ||
    (a.ade !== undefined && typeof a.ade !== "boolean")
  )
    invalid();
  return { botIds: ids(a.botIds), projectIds: ids(a.projectIds), allBots: a.allBots ?? false, ade: a.ade ?? false };
}
function parse(method: string, id: string, raw: string): Change {
  if (method === "DELETE") return raw === "" ? { kind: "revoke", id } : invalid();
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    invalid();
  }
  const create = method === "POST";
  const { name, type, value, access, version, purpose } = fields(
    data,
    create ? ["name", "value", "access", "type", "purpose"] : ["name", "value", "access", "version"],
  );
  // Finalidade `connector` (#283): segredo de integração lido só pelo servidor (chave de API ou cliente OAuth de um
  // conector MCP). Só concessão a projeto; nunca a bot, a todos os bots nem à ADE.
  if (purpose !== undefined && (purpose !== "connector" || type === "github_token")) invalid();
  if (name !== undefined && (typeof name !== "string" || !name.trim() || name.includes("\0"))) invalid();
  if (value !== undefined && (typeof value !== "string" || !value || Buffer.byteLength(value) > 512 * 1024)) invalid();
  if (create) {
    if (!name || !value || !types.includes(type as Secret["type"])) invalid();
    const granted = accessOf(access === undefined ? {} : access);
    if (purpose === "connector" && (granted.botIds.length > 0 || granted.allBots || granted.ade)) invalid();
    return {
      kind: "create",
      name: name.trim(),
      type: type as Secret["type"],
      value,
      access: granted,
      ...(purpose === "connector" ? { purpose: "connector" as const } : {}),
    };
  }
  if (
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    (!name && !value && access === undefined)
  )
    invalid();
  return {
    kind: "update",
    id,
    version,
    ...(name ? { name: name.trim() } : {}),
    ...(value ? { value } : {}),
    ...(access !== undefined ? { access: accessOf(access) } : {}),
  };
}

export interface VaultDeps {
  client: SqlClient;
  webOrigin: string | undefined;
  socket: VaultSocket;
  now?: () => number;
  requestProvider?: RequestProvider;
  claudeStatus?: (botId: string) => Promise<ConnectionState>;
}

type VaultEnv = AuthEnv & { Variables: { vaultDevice: DeviceAuth } };

export function createVaultRoutes(deps: VaultDeps) {
  const { client, webOrigin, socket, now } = deps;
  const app = new Hono<VaultEnv>();
  app.route("/", connectionRoutes(deps));
  app.route("/", createAdeVaultRoutes({ client, socket, ...(now ? { now } : {}) }));
  app.use("/secrets/*", async (c, next) => {
    if (!originAcceptable(c.req.raw.headers, webOrigin)) return fail(c, "forbidden");
    const device = await authenticateDevice(client, readBearer(c.req.header("authorization")) ?? undefined);
    if (!device) return fail(c, "unauthenticated");
    c.set("vaultDevice", device);
    return next();
  });
  app.get("/secrets", async (c) => {
    const { workspaceId } = c.get("vaultDevice");
    const query = c.req.queries();
    if (Object.entries(query).some(([k, v]) => !["after", "limit"].includes(k) || v?.length !== 1))
      return fail(c, "invalid_input");
    const limit = c.req.query("limit") ?? String(LIST_DEFAULT_LIMIT);
    if (!/^[1-9]\d*$/.test(limit) || Number(limit) > LIST_MAX_LIMIT) return fail(c, "invalid_input");
    const cursor = c.req.query("after");
    const prefix = `vault:${workspaceId}:`;
    const decoded = cursor ? Buffer.from(cursor, "base64url").toString() : "";
    const after = decoded.slice(prefix.length);
    if (cursor !== undefined && (!/^[\w-]{1,128}$/.test(cursor) || !decoded.startsWith(prefix) || !UUID.test(after)))
      return fail(c, "invalid_input");
    const items = await listSecretMetadata(client, workspaceId, {
      limit: Number(limit) + 1,
      ...(after ? { after } : {}),
    });
    let nextCursor: string | null = null;
    if (items.length > Number(limit)) {
      items.pop();
      nextCursor = Buffer.from(prefix + items.at(-1)?.id).toString("base64url");
    }
    return c.json({ items, nextCursor });
  });
  const mutate = async (c: Context<VaultEnv>) => {
    const device = c.get("vaultDevice");
    const method = c.req.method;
    const id = c.req.param("id")?.toLowerCase() ?? "";
    const key = c.req.header("Idempotency-Key")?.toLowerCase();
    if (!key || !UUID.test(key) || (method !== "POST" && !UUID.test(id)) || Object.keys(c.req.query()).length)
      return fail(c, "invalid_input");
    if (method !== "DELETE" && !/^application\/json\s*(;|$)/i.test(c.req.header("content-type") ?? ""))
      return fail(c, "invalid_input");
    const raw = await readBodyLimited(c.req.raw, 1024 * 1024);
    if (raw === null) return fail(c, "invalid_input");
    try {
      const change = parse(method, id, raw);
      const idem = {
        workspaceId: device.workspaceId,
        actorKey: device.deviceId,
        operation: `${method} /secrets/${id}`,
        key,
        bodyHash: hashBody(raw),
      };
      const result = await client.transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [device.deviceId + key]);
        const prior = await lookupIdempotency(tx, idem);
        if (prior.kind === "conflict") throw new VaultError("conflict");
        if (prior.kind === "hit") return prior;
        const response = await changeSecret(tx, socket, device, change);
        const status = method === "DELETE" ? 204 : method === "POST" ? 201 : 200;
        await saveIdempotency(tx, { ...idem, status, response });
        return { response, status };
      });
      return result.status === 204 ? c.body(null, 204) : c.json(result.response, result.status === 201 ? 201 : 200);
    } catch (error) {
      return fail(c, error instanceof VaultError ? error.code : "unavailable");
    }
  };
  app.post("/secrets", mutate);
  app.patch("/secrets/:id", mutate);
  app.delete("/secrets/:id", mutate);
  return app;
}
