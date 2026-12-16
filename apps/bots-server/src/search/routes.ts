import { type Context, Hono } from "hono";
import {
  BOT_SEARCH_LIMIT_DEFAULT,
  BOT_SEARCH_LIMIT_MAX,
  BOT_SEARCH_QUERY_MAX_LENGTH,
  type BotSearchKind,
  botSearchKinds,
} from "../../../../packages/contracts/src/bots/search.ts";
import { originAcceptable } from "../auth/origin.ts";
import type { AuthEnv } from "../auth/routes.ts";
import { type DeviceDeps, readBearer } from "../devices/routes.ts";
import { authenticateDevice } from "../devices/store.ts";
import { type ErrorCode, fail } from "../http.ts";
import { search } from "./store.ts";

class SearchError extends Error {
  constructor(readonly code: ErrorCode = "invalid_input") {
    super(code);
  }
}

const QUERY_KEYS = new Set(["q", "kinds", "limit"]);

/** Valida `q`, `kinds` e `limit`; qualquer outro parâmetro, repetido ou fora da faixa dá `invalid_input`. */
export function parseSearchQuery(c: Context): { query: string; kinds: BotSearchKind[]; limit: number } {
  const all = c.req.queries();
  if (Object.entries(all).some(([key, values]) => !QUERY_KEYS.has(key) || values?.length !== 1))
    throw new SearchError();
  const query = (c.req.query("q") ?? "").trim();
  const length = [...query].length;
  if (length < 1 || length > BOT_SEARCH_QUERY_MAX_LENGTH || query.includes("\0")) throw new SearchError();
  let kinds: BotSearchKind[] = [...botSearchKinds];
  const rawKinds = c.req.query("kinds");
  if (rawKinds !== undefined) {
    const names = rawKinds.split(",").map((kind) => kind.trim());
    if (names.some((name) => !(botSearchKinds as readonly string[]).includes(name))) throw new SearchError();
    kinds = botSearchKinds.filter((kind) => names.includes(kind));
  }
  const rawLimit = c.req.query("limit");
  let limit = BOT_SEARCH_LIMIT_DEFAULT;
  if (rawLimit !== undefined) {
    if (!/^\d{1,3}$/.test(rawLimit)) throw new SearchError();
    limit = Number(rawLimit);
    if (limit < 1 || limit > BOT_SEARCH_LIMIT_MAX) throw new SearchError();
  }
  return { query, kinds, limit };
}

/** `GET /search` (spec M3-08 §3.8.1): busca textual no workspace do dispositivo. */
export function createSearchRoutes(deps: DeviceDeps) {
  const routes = new Hono<AuthEnv>();
  routes.onError((error, c) => fail(c, error instanceof SearchError ? error.code : "unavailable"));
  routes.get("/search", async (c) => {
    if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) throw new SearchError("forbidden");
    const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
    if (!device) throw new SearchError("unauthenticated");
    const input = parseSearchQuery(c);
    const items = await search(deps.client, { workspaceId: device.workspaceId, ...input });
    return c.json({ items });
  });
  return routes;
}
