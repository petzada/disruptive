import { type Context, Hono } from "hono";
import type { AdeSuggestion } from "../../../../packages/contracts/src/bots/ade-suggestions.ts";
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import { hashBody, lookupIdempotency, saveIdempotency } from "../bots/store.ts";
import type { SqlClient } from "../db/client.ts";
import { LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, readBearer } from "../devices/routes.ts";
import { authenticateDevice } from "../devices/store.ts";
import { fail } from "../http.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const activeCards = `FROM ade_suggestion s JOIN bot_project bp USING (workspace_id, bot_id, project_id)
 WHERE bp.removed_at IS NULL AND workspace_id=$1`;

export function createSuggestionRoutes(deps: { client: SqlClient; webOrigin: string | undefined }) {
  const routes = new Hono<AuthEnv>();
  async function deviceFor(c: Context) {
    if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
    const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
    if (!device) return fail(c, "unauthenticated");
    if (!UUID.test(c.req.param("id") ?? "")) return fail(c, "invalid_input");
    return device;
  }

  routes.get("/conversations/:id/suggestions", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const id = c.req.param("id").toLowerCase();
    const query = c.req.query();
    const limit = query.limit ?? String(LIST_DEFAULT_LIMIT);
    if (
      Object.keys(query).some((k) => k !== "limit" && k !== "after") ||
      !/^\d{1,3}$/.test(limit) ||
      Number(limit) < 1 ||
      Number(limit) > LIST_MAX_LIMIT
    )
      return fail(c, "invalid_input");
    const scope = [device.workspaceId, id];
    const [conversation] = await deps.client.query(
      `SELECT id FROM conversation JOIN bot_project USING (workspace_id, bot_id, project_id)
       WHERE workspace_id=$1 AND id=$2 AND removed_at IS NULL`,
      scope,
    );
    if (!conversation) return fail(c, "not_found");
    let after: string | null = null;
    if (query.after !== undefined) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(query.after)) return fail(c, "invalid_input");
      const [tag, conversationId, cursor, ...rest] = Buffer.from(query.after, "base64url").toString().split(":");
      if (tag !== "s1" || conversationId !== id || !cursor || !UUID.test(cursor) || rest.length)
        return fail(c, "invalid_input");
      const [found] = await deps.client.query(`SELECT id ${activeCards} AND conversation_id=$2 AND id=$3`, [
        ...scope,
        cursor,
      ]);
      if (!found) return fail(c, "invalid_input");
      after = cursor;
    }
    const rows = await deps.client.query<{ card: AdeSuggestion }>(
      `SELECT jsonb_strip_nulls(jsonb_build_object(
 'id',id,'botId',bot_id,'projectId',project_id,'conversationId',conversation_id,'messageId',message_id,
 'kind',kind,'repo',repo,'prNumber',pr_number,'branch',branch,'baseBranch',base_branch,
 'title',title,'summary',summary,'url',url,'openedAt',opened_at,'createdAt',s.created_at)) AS card
 ${activeCards} AND conversation_id=$2 AND ($3::uuid IS NULL OR (s.created_at,id)>
 (SELECT s.created_at,id ${activeCards} AND conversation_id=$2 AND id=$3))
 ORDER BY s.created_at,id LIMIT $4`,
      [...scope, after, Number(limit) + 1],
    );
    const items = rows.slice(0, Number(limit)).map((r) => r.card);
    const last = items.at(-1);
    return c.json({
      items,
      nextCursor:
        rows.length > items.length && last ? Buffer.from(["s1", id, last.id].join(":")).toString("base64url") : null,
    });
  });

  routes.post("/ade-suggestions/:id/opened", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const key = c.req.header("idempotency-key");
    const raw = await readBodyLimited(c.req.raw, 4096);
    if (!key || !UUID.test(key) || raw === null || Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const { workspaceId, deviceId } = device;
    const id = c.req.param("id").toLowerCase();
    const idem = {
      workspaceId,
      actorKey: deviceId,
      operation: `POST ${c.req.path.toLowerCase()}`,
      key,
      bodyHash: hashBody(raw),
    };
    return deps.client.transaction(async (tx) => {
      await lockAuditChain(tx, workspaceId);
      const [row] = await tx.query<{ bot_id: string; opened_at: Date | null }>(
        `SELECT bot_id,opened_at ${activeCards} AND id=$2 FOR UPDATE OF s FOR SHARE OF bp`,
        [workspaceId, id],
      );
      if (!row) return fail(c, "not_found");
      const prior = await lookupIdempotency(tx, idem);
      if (prior.kind === "conflict") return fail(c, "conflict");
      if (prior.kind === "hit") return c.json(prior.response);
      if (raw !== "" && !/^\s*\{\s*\}\s*$/.test(raw)) return fail(c, "invalid_input");
      const openedAt = row.opened_at ?? new Date();
      if (!row.opened_at) {
        await tx.query("UPDATE ade_suggestion SET opened_at=$3 WHERE workspace_id=$1 AND id=$2", [
          workspaceId,
          id,
          openedAt,
        ]);
        await appendAudit(tx, {
          workspaceId,
          actor: { type: "device", id: deviceId },
          botId: row.bot_id,
          action: "ade_suggestion.opened",
          target: `ade_suggestion:${id}`,
          purpose: "ade_open",
          result: "succeeded",
        });
      }
      const response = { id, openedAt: openedAt.toISOString() };
      await saveIdempotency(tx, { ...idem, status: 200, response });
      return c.json(response);
    });
  });
  return routes;
}
