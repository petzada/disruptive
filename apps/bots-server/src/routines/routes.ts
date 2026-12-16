import { type Context, Hono } from "hono";
import {
  decodeRoutineCreateRequest,
  decodeRoutineDecisionRequest,
  decodeRoutinePatchRequest,
  type Routine,
} from "../../../../packages/contracts/src/bots/routines.ts";
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import { hashBody, lookupIdempotency, saveIdempotency } from "../bots/store.ts";
import type { SqlExecutor } from "../db/client.ts";
import { type DeviceDeps, readBearer } from "../devices/routes.ts";
import { authenticateDevice, type DeviceAuth } from "../devices/store.ts";
import { appendEvent } from "../events/log.ts";
import { fail } from "../http.ts";
import type { VaultSocket } from "../vault/client.ts";
import { getProposal, getRoutine, list, manageEndpoint, RoutineError, saveRoutine, uuid } from "./store.ts";

type Result = {
  status: 200 | 201 | 202 | 204;
  payload: Record<string, unknown>;
  action: string;
  botId: string;
  projectId: string;
  id: string;
  secret?: string | undefined;
  changed?: Routine;
};
function decode<T>(decoder: (value: unknown) => T, value: unknown) {
  try {
    return decoder(value);
  } catch {
    throw new RoutineError();
  }
}

export function createRoutineRoutes(deps: DeviceDeps, socket: VaultSocket | undefined) {
  const routes = new Hono<AuthEnv>();
  routes.onError((error, c) => fail(c, error instanceof RoutineError ? error.code : "unavailable"));
  async function authenticate(c: Context) {
    if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
    const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
    if (!device) return fail(c, "unauthenticated");
    if (Object.values(c.req.param()).some((id) => !uuid.test(id))) throw new RoutineError();
    return device;
  }
  for (const [path, kind] of [
    ["/routines", "routines"],
    ["/routine-proposals", "proposals"],
    ["/routines/:id/runs", "runs"],
  ] as const) {
    routes.get(path, async (c) => {
      const device = await authenticate(c);
      if (device instanceof Response) return device;
      const id = c.req.param("id");
      if (id) await getRoutine(deps.client, device.workspaceId, id);
      return c.json(await list(deps.client, device.workspaceId, c.req.query(), kind, id));
    });
  }
  routes.get("/routines/:id", async (c) => {
    const device = await authenticate(c);
    if (device instanceof Response) return device;
    return c.json(await getRoutine(deps.client, device.workspaceId, c.req.param("id")));
  });

  async function mutate(c: Context, apply: (tx: SqlExecutor, device: DeviceAuth, body: unknown) => Promise<Result>) {
    const device = await authenticate(c);
    if (device instanceof Response) return device;
    const key = c.req.header("idempotency-key");
    if (!key || !uuid.test(key) || Object.keys(c.req.query()).length) throw new RoutineError();
    const raw = await readBodyLimited(c.req.raw, 65536);
    if (raw === null || (c.req.method === "DELETE" && raw)) throw new RoutineError();
    const body: unknown = raw ? decode((v) => JSON.parse(String(v)), raw) : null;
    const { workspaceId, deviceId } = device;
    const idem = {
      workspaceId,
      actorKey: deviceId,
      key,
      operation: `${c.req.method} ${c.req.path.toLowerCase()}`,
      bodyHash: hashBody(raw),
    };
    const response = await deps.client.transaction(async (tx) => {
      await lockAuditChain(tx, workspaceId);
      const prior = await lookupIdempotency(tx, idem);
      if (prior.kind === "conflict") throw new RoutineError("conflict");
      if (prior.kind === "hit") {
        const { botId, projectId, payload } = prior.response;
        const [linked] = await tx.query(
          "SELECT 1 FROM bot_project WHERE workspace_id=$1 AND bot_id=$2 AND project_id=$3 AND removed_at IS NULL FOR SHARE",
          [workspaceId, botId, projectId],
        );
        if (!linked) throw new RoutineError("not_found");
        return prior.status === 204 ? c.body(null, 204) : c.json(payload, prior.status as 200 | 201 | 202);
      }
      const { action, id, status, botId, projectId, payload, secret, changed } = await apply(tx, device, body);
      const audit = {
        workspaceId,
        actor: { type: "device", id: deviceId },
        botId,
        purpose: "routine",
        result: "succeeded",
      } as const;
      await appendAudit(tx, {
        ...audit,
        action,
        target: (action.startsWith("routine.proposal_") ? "proposal:" : "routine:") + id,
      });
      if (changed && changed.id !== id)
        await appendAudit(tx, { ...audit, action: "routine.created", target: `routine:${changed.id}` });
      if (changed || action === "routine.deleted")
        await appendEvent(tx, workspaceId, "routine.changed", {
          routineId: changed?.id ?? id,
          state: changed?.state ?? "deleted",
        });
      // O segredo só acompanha a primeira resposta e nunca vai para a chave de idempotência.
      await saveIdempotency(tx, { ...idem, status, response: { botId, projectId, payload } });
      return status === 204 ? c.body(null, 204) : c.json(secret ? { ...payload, secret } : payload, status);
    });
    deps.hub.notify(workspaceId);
    return response;
  }

  routes.post("/routines", (c) =>
    mutate(c, async (tx, device, body) => {
      const input = decode(decodeRoutineCreateRequest, body);
      const { routine, secret } = await saveRoutine(tx, device, socket, input);
      return { ...routine, changed: routine, status: 201, action: "routine.created", payload: routine, secret };
    }),
  );
  routes.patch("/routines/:id", (c) =>
    mutate(c, async (tx, device, body) => {
      const patch = decode(decodeRoutinePatchRequest, body);
      if (Object.keys(patch).length === 1) throw new RoutineError();
      const previous = await getRoutine(tx, device.workspaceId, c.req.param("id"), true);
      if (previous.version !== patch.version) throw new RoutineError("conflict");
      const { hookId: _, ...config } = previous.triggerConfig;
      const input = { ...previous, triggerConfig: config, ...patch };
      const { routine } = await saveRoutine(tx, device, socket, input, previous, input.state);
      const action =
        previous.state === routine.state
          ? "routine.updated"
          : routine.state === "paused"
            ? "routine.paused"
            : "routine.resumed";
      return { ...routine, changed: routine, status: 200, action, payload: routine };
    }),
  );
  routes.delete("/routines/:id", (c) =>
    mutate(c, async (tx, device) => {
      const r = await getRoutine(tx, device.workspaceId, c.req.param("id"), true);
      await manageEndpoint(tx, device, socket, r.id, true);
      await tx.query("DELETE FROM routine WHERE workspace_id=$1 AND id=$2", [device.workspaceId, r.id]);
      return { ...r, status: 204, action: "routine.deleted", payload: {} };
    }),
  );
  routes.post("/routines/:id/rotate-webhook-secret", (c) =>
    mutate(c, async (tx, device, body) => {
      if (body !== null) throw new RoutineError();
      const r = await getRoutine(tx, device.workspaceId, c.req.param("id"), true);
      const secret = await manageEndpoint(tx, device, socket, r.id, false);
      return { ...r, status: 200, action: "routine.secret_rotated", payload: {}, secret };
    }),
  );
  routes.post("/routines/:id/run", (c) =>
    mutate(c, async (tx, device, body) => {
      if (body !== null) throw new RoutineError();
      const r = await getRoutine(tx, device.workspaceId, c.req.param("id"), true);
      if (r.state !== "active") throw new RoutineError("conflict");
      if (r.triggerKind === "email") throw new RoutineError("unavailable");
      const [run] = await tx.query<{ routineRunId: string; runId: string }>(
        `INSERT INTO routine_run(workspace_id,routine_id,run_id,trigger_source,status)
 VALUES($1,$2,gen_random_uuid(),'manual','queued') ON CONFLICT DO NOTHING RETURNING id AS "routineRunId",run_id AS "runId"`,
        [device.workspaceId, r.id],
      );
      if (!run) throw new RoutineError("conflict");
      return { ...r, status: 202, action: "routine.queued", payload: run };
    }),
  );
  routes.post("/routine-proposals/:id/decision", (c) =>
    mutate(c, async (tx, device, body) => {
      const input = decode(decodeRoutineDecisionRequest, body);
      const p = await getProposal(tx, device.workspaceId, c.req.param("id"));
      if (p.version !== input.version || p.state !== "pending") throw new RoutineError("conflict");
      if (input.decision === "reject" && input.overrides) throw new RoutineError();
      const created =
        input.decision === "accept"
          ? await saveRoutine(tx, device, socket, { ...p, ...p.draft, ...input.overrides })
          : undefined;
      const state = created ? "accepted" : "rejected";
      await tx.query(
        "UPDATE routine_proposal SET state=$3,routine_id=$4,version=version+1,decided_at=now() WHERE workspace_id=$1 AND id=$2",
        [device.workspaceId, p.id, state, created?.routine.id ?? null],
      );
      const proposal = await getProposal(tx, device.workspaceId, p.id);
      return {
        ...p,
        status: 200,
        action: `routine.proposal_${state}`,
        payload: { ...proposal, ...(created ? { routine: created.routine } : {}) },
        ...(created ? { changed: created.routine, secret: created.secret } : {}),
      };
    }),
  );
  return routes;
}
