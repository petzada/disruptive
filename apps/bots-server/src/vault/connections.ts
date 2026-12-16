import { Hono } from "hono";
import {
  type ConnectionState,
  decodeCheck,
  isProvider,
  type RemoteProvider,
} from "../../../../packages/contracts/src/connections.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import { readBearer } from "../devices/routes.ts";
import { authenticateDevice } from "../devices/store.ts";
import { fail } from "../http.ts";
import { CredentialStore } from "../machine/credentials.ts";
import { probe } from "./providers.ts";
import { checkPurposes, vaultResolver } from "./resolve.ts";
import type { VaultDeps } from "./routes.ts";

export function connectionRoutes(deps: VaultDeps) {
  const { client, socket } = deps;
  const resolver = vaultResolver(client, socket, new CredentialStore());
  const app = new Hono<AuthEnv>();
  app.on(["GET", "POST"], ["/connections", "/connections/:provider/check"], async (c) => {
    if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
    const token = readBearer(c.req.header("authorization"));
    const device = token && (await authenticateDevice(client, token));
    if (!token || !device) return fail(c, "unauthenticated");
    const provider = c.req.param("provider");
    const list = c.req.method === "GET";
    if (Object.keys(c.req.query()).length || (list ? provider !== undefined : !isProvider(provider)))
      return fail(c, "invalid_input");
    const raw = list ? "{}" : await readBodyLimited(c.req.raw, 4096);
    let input: unknown;
    try {
      input = raw === null ? null : JSON.parse(raw);
    } catch {
      return fail(c, "invalid_input");
    }
    const parsed = decodeCheck(input);
    if (parsed._tag === "None") return fail(c, "invalid_input");
    const { secretId, botId } = parsed.value;
    if (provider === "claude" && secretId) return fail(c, "invalid_input");
    const workspace = device.workspaceId;
    if (botId) {
      const [bot] = await client.query("SELECT id FROM bot WHERE workspace_id=$1 AND id=$2", [workspace, botId]);
      if (!bot) return fail(c, "not_found");
    }
    const check = async (p: RemoteProvider): Promise<ConnectionState> => {
      if (p === "claude") {
        const id =
          botId ??
          (
            await client.query<{ id: string }>(
              "SELECT id FROM bot WHERE workspace_id=$1 ORDER BY created_at,id LIMIT 1",
              [workspace],
            )
          )[0]?.id;
        return id ? (deps.claudeStatus?.(id) ?? "unavailable") : "absent";
      }
      const purpose = checkPurposes[p];
      const [row] = await client.query<{ id: string }>(
        `SELECT s.id FROM vault_secret s
 WHERE workspace_id=$1 AND revoked_at IS NULL AND purpose=$2 AND ($3::uuid IS NULL OR id=$3)
 AND ($2<>'environment' OR (type='api_key' AND lower(name)='anthropic_api_key'))
 ORDER BY EXISTS(SELECT 1 FROM vault_grant g WHERE g.secret_id=s.id AND g.purpose=s.purpose AND
 (($4::uuid IS NULL AND ade) OR ($4 IS NOT NULL AND (bot_id=$4 OR all_bots)))) DESC,created_at,id LIMIT 1`,
        [workspace, purpose, secretId ?? null, botId ?? null],
      );
      if (!row) return "absent";
      const result = await resolver.resolveForProxy(
        { kind: "check", provider: p, token, ...(botId ? { botId } : {}) },
        row.id,
      );
      if (typeof result === "string")
        return result === "not_found"
          ? "absent"
          : result === "forbidden"
            ? "missing_scope"
            : result === "unauthenticated"
              ? "invalid"
              : "unavailable";
      return probe(p, result.value, deps.requestProvider);
    };
    const result = async (provider: RemoteProvider) => ({
      provider,
      state: await check(provider).catch(() => "unavailable" as const),
      checkedAt: new Date().toISOString(),
    });
    c.header("Cache-Control", "no-store");
    if (isProvider(provider)) return c.json(await result(provider));
    return c.json({
      items: await Promise.all((["github", "cloudflare", "anthropic", "claude"] as const).map(result)),
      nextCursor: null,
    });
  });
  return app;
}
