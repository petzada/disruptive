import { type Context, Hono } from "hono";
import {
  decodeDraftDecisionRequest,
  decodeMemoryDecisionRequest,
} from "../../../../packages/contracts/src/bots/decisions.ts";
import { lockAuditChain } from "../audit/chain.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import { hashBody, lookupIdempotency, saveIdempotency } from "../bots/store.ts";
import { type DeviceDeps, readBearer } from "../devices/routes.ts";
import { authenticateDevice } from "../devices/store.ts";
import { fail } from "../http.ts";
import type { Embeddings } from "../memory/embeddings.ts";
import { listDecisions } from "./aggregator.ts";
import { DecisionError, decide, parseInput, uuid } from "./store.ts";

export function createDecisionRoutes(deps: DeviceDeps, provider: Embeddings | undefined) {
  const routes = new Hono<AuthEnv>();
  routes.onError((error, c) => fail(c, error instanceof DecisionError ? error.code : "unavailable"));
  async function authenticate(c: Context) {
    if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
    const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
    return device ?? fail(c, "unauthenticated");
  }
  routes.get("/decisions", async (c) => {
    const device = await authenticate(c);
    if (device instanceof Response) return device;
    return c.json(await listDecisions(deps.client, device.workspaceId, c.req.query()));
  });
  for (const path of ["/memory-proposals/:id/decision", "/drafts/:id/decision"] as const) {
    routes.post(path, async (c) => {
      const device = await authenticate(c);
      if (device instanceof Response) return device;
      const key = c.req.header("idempotency-key"),
        id = c.req.param("id");
      if (!key || !uuid.test(key) || !uuid.test(id) || Object.keys(c.req.query()).length) throw new DecisionError();
      const raw = await readBodyLimited(c.req.raw, 98304);
      if (!raw) throw new DecisionError();
      const body: unknown = parseInput((v) => JSON.parse(String(v)), raw);
      const input =
        path === "/memory-proposals/:id/decision"
          ? parseInput(decodeMemoryDecisionRequest, body)
          : parseInput(decodeDraftDecisionRequest, body);
      const { workspaceId, deviceId } = device;
      const idem = {
        workspaceId,
        actorKey: deviceId,
        key,
        operation: `POST ${c.req.path.toLowerCase()}`,
        bodyHash: hashBody(raw),
      };
      const result = await deps.client.transaction(async (tx) => {
        await lockAuditChain(tx, workspaceId);
        const prior = await lookupIdempotency(tx, idem);
        if (prior.kind === "conflict") throw new DecisionError("conflict");
        // Mesmo a repetição precisa passar pelo vínculo ativo e pelo bloqueio do cartão.
        const response = await decide(tx, device, id, input, provider);
        if (prior.kind === "hit") return prior.response;
        await saveIdempotency(tx, { ...idem, status: 200, response });
        return response;
      });
      deps.hub.notify(workspaceId);
      return c.json(result);
    });
  }
  return routes;
}
