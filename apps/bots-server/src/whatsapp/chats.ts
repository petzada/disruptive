/**
 * Leitura de conversas e mensagens do WhatsApp pelo dono (docs/contracts/bots-rpc.md §M4 · WhatsApp; issue #290).
 *
 * - `GET /whatsapp/chats?query=&after=&limit=50` → `{items:[{id, kind, name, ownerOnly, lastMessageAt}], nextCursor}`.
 * - `GET /whatsapp/chats/:id/messages?after=&limit=50` → `{items:[{id, fromMe, senderName?, kind, text, sentAt,
 *   untrusted:true, source:"whatsapp"}], nextCursor}`.
 *
 * Só da conta ativa do workspace do dispositivo. Nome, texto e remetente são conteúdo externo: saem marcados como
 * não confiáveis e a UI os mostra como texto. Cursor opaco base64url, ligado aos filtros (conversa ou busca).
 * Nenhuma leitura marca nada como lido no celular.
 */
import { createHash } from "node:crypto";
import { type Context, Hono } from "hono";
import { originAcceptable } from "../auth/origin.ts";
import type { AuthEnv } from "../auth/routes.ts";
import type { SqlClient } from "../db/client.ts";
import { readBearer } from "../devices/routes.ts";
import { authenticateDevice } from "../devices/store.ts";
import { fail } from "../http.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/;
const ISO_US = `to_char(%s AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const iso = (column: string) => ISO_US.replace("%s", column);

/** `{at}|{id}|{filtro}` em base64url. `filter` amarra o cursor à busca ou à conversa. */
function encodeCursor(at: string, id: string, filter: string): string {
  return Buffer.from(`${at}|${id}|${filter}`).toString("base64url");
}

function decodeCursor(raw: string | undefined, filter: string): [string, string] | null | "invalid" {
  if (raw === undefined) return null;
  if (!/^[\w-]{1,200}$/.test(raw)) return "invalid";
  const [at, id, bound, ...extra] = Buffer.from(raw, "base64url").toString().split("|");
  if (!at || !STAMP.test(at) || !Number.isFinite(Date.parse(at)) || !id || !UUID.test(id) || bound !== filter)
    return "invalid";
  if (extra.length) return "invalid";
  return [at, id];
}

function parseLimit(raw: string | undefined): number | null {
  if (raw === undefined) return 50;
  return /^([1-9]|[1-4]\d|50)$/.test(raw) ? Number(raw) : null;
}

const queryKey = (query: string) => createHash("sha256").update(query).digest("hex").slice(0, 16);

export function createChatReadRoutes(deps: { client: SqlClient; webOrigin: string | undefined }) {
  const routes = new Hono<AuthEnv>();

  async function deviceFor(c: Context) {
    if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
    const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
    if (!device) return fail(c, "unauthenticated");
    return device;
  }

  /** Só os parâmetros conhecidos, sem repetição. */
  function params(c: Context, allowed: readonly string[]): Record<string, string> | null {
    const all = c.req.queries();
    const out: Record<string, string> = {};
    for (const [key, values] of Object.entries(all)) {
      if (!allowed.includes(key) || values?.length !== 1) return null;
      out[key] = values[0] ?? "";
    }
    return out;
  }

  routes.get("/whatsapp/chats", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const q = params(c, ["query", "after", "limit"]);
    const limit = parseLimit(q?.limit);
    const query = (q?.query ?? "").trim();
    if (!q || limit === null || query.length > 120) return fail(c, "invalid_input");
    const filter = queryKey(query);
    const cursor = decodeCursor(q.after, filter);
    if (cursor === "invalid") return fail(c, "invalid_input");
    const pattern = query ? `%${query.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%` : null;
    // Ordem estável: a conversa sem mensagem vai para o fim (momento zero).
    const sortKey = "coalesce(c.last_message_at, 'epoch'::timestamptz)";
    const rows = await deps.client.query<{
      id: string;
      kind: "self" | "direct" | "group";
      name: string;
      owner_only: boolean;
      last_message_at: Date | string | null;
      sort_at: string;
    }>(
      `SELECT c.id, c.kind, c.name, c.owner_only, c.last_message_at, ${iso(sortKey)} AS sort_at
         FROM whatsapp_chat c
         JOIN whatsapp_account a ON a.workspace_id = c.workspace_id AND a.id = c.account_id
        WHERE c.workspace_id = $1 AND a.removed_at IS NULL
          AND ($2::text IS NULL OR c.name ILIKE $2)
          AND ($3::timestamptz IS NULL OR (${sortKey}, c.id) < ($3::timestamptz, $4::uuid))
        ORDER BY ${sortKey} DESC, c.id DESC
        LIMIT $5`,
      [device.workspaceId, pattern, cursor?.[0] ?? null, cursor?.[1] ?? null, limit + 1],
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return c.json({
      items: page.map((row) => ({
        id: row.id,
        kind: row.kind,
        name: row.name,
        ownerOnly: row.owner_only,
        lastMessageAt: row.last_message_at ? new Date(row.last_message_at).toISOString() : null,
      })),
      nextCursor: rows.length > limit && last ? encodeCursor(last.sort_at, last.id, filter) : null,
    });
  });

  routes.get("/whatsapp/chats/:id/messages", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const chatId = (c.req.param("id") ?? "").toLowerCase();
    if (!UUID.test(chatId)) return fail(c, "invalid_input");
    const q = params(c, ["after", "limit"]);
    const limit = parseLimit(q?.limit);
    if (!q || limit === null) return fail(c, "invalid_input");
    const cursor = decodeCursor(q.after, chatId);
    if (cursor === "invalid") return fail(c, "invalid_input");
    const [chat] = await deps.client.query(
      `SELECT 1 FROM whatsapp_chat c
         JOIN whatsapp_account a ON a.workspace_id = c.workspace_id AND a.id = c.account_id
        WHERE c.workspace_id = $1 AND c.id = $2 AND a.removed_at IS NULL`,
      [device.workspaceId, chatId],
    );
    if (!chat) return fail(c, "not_found");
    const rows = await deps.client.query<{
      id: string;
      from_me: boolean;
      sender_name: string | null;
      kind: string;
      text: string;
      sent: string;
    }>(
      `SELECT id, from_me, sender_name, kind, text, ${iso("sent_at")} AS sent
         FROM whatsapp_message
        WHERE workspace_id = $1 AND chat_id = $2
          AND ($3::timestamptz IS NULL OR (sent_at, id) < ($3::timestamptz, $4::uuid))
        ORDER BY sent_at DESC, id DESC
        LIMIT $5`,
      [device.workspaceId, chatId, cursor?.[0] ?? null, cursor?.[1] ?? null, limit + 1],
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return c.json({
      items: page.map((row) => ({
        id: row.id,
        fromMe: row.from_me,
        ...(row.sender_name ? { senderName: row.sender_name } : {}),
        kind: row.kind,
        text: row.text,
        sentAt: new Date(row.sent).toISOString(),
        untrusted: true,
        source: "whatsapp",
      })),
      nextCursor: rows.length > limit && last ? encodeCursor(last.sent, last.id, chatId) : null,
    });
  });

  return routes;
}
