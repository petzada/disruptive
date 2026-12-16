import { Hono } from "hono";
import { originAcceptable } from "../auth/origin.ts";
import type { AuthEnv } from "../auth/routes.ts";
import { type DeviceDeps, readBearer } from "../devices/routes.ts";
import { authenticateDevice } from "../devices/store.ts";
import { type ErrorCode, fail } from "../http.ts";
import type { FirecrawlHealth } from "./health.ts";

class FirecrawlRouteError extends Error {
  constructor(readonly code: ErrorCode) {
    super(code);
  }
}

/**
 * `GET /integrations/firecrawl` (spec M4-04, docs/contracts/bots-rpc.md §M4 · Firecrawl): `{state, checkedAt}` para o
 * cartão em Conectores. Só dispositivo pareado; sem rota de escrita (o Firecrawl não tem configuração do dono no M4).
 */
export function createFirecrawlRoutes(deps: DeviceDeps, health: FirecrawlHealth) {
  const routes = new Hono<AuthEnv>();
  routes.onError((error, c) => fail(c, error instanceof FirecrawlRouteError ? error.code : "unavailable"));
  routes.get("/integrations/firecrawl", async (c) => {
    if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) throw new FirecrawlRouteError("forbidden");
    const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
    if (!device) throw new FirecrawlRouteError("unauthenticated");
    return c.json(await health.status());
  });
  return routes;
}
