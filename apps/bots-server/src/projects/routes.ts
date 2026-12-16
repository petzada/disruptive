import { type Context, Hono } from "hono";
import {
  decodeBotProjectBotLinkRequest,
  decodeBotProjectCreateRequest,
  decodeBotProjectPatchRequest,
  decodeProjectMemoryCreateRequest,
} from "../../../../packages/contracts/src/bots/projects.ts";
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import { hashBody, lookupIdempotency, saveIdempotency } from "../bots/store.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, readBearer } from "../devices/routes.ts";
import { authenticateDevice } from "../devices/store.ts";
import type { RealtimeHub } from "../events/hub.ts";
import { appendEvent } from "../events/log.ts";
import { fail } from "../http.ts";
import type { SessionCoordinator } from "../sessions/coordinator.ts";
import {
  archiveProject,
  createProject,
  createProjectMemory,
  deleteProjectMemory,
  getProject,
  linkBotToProject,
  listProjectMemory,
  listProjects,
  patchProject,
  unarchiveProject,
  unlinkBotFromProject,
} from "./store.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PROJECT_BODY_BYTES = 256 * 1024;
const MAX_MEMORY_BODY_BYTES = 64 * 1024;
const MAX_SMALL_BODY_BYTES = 4096;

export interface ProjectsDeps {
  client: SqlClient;
  webOrigin: string | undefined;
  hub?: RealtimeHub;
  coordinator?: Pick<SessionCoordinator, "interrupt">;
}

type MutationError = "not_found" | "invalid_input" | "conflict" | "forbidden";
type MutationResult =
  | MutationError
  | {
      status: 200 | 201 | 204;
      response: Record<string, unknown>;
      action: string;
      target: string;
      botId?: string;
      event?: { type: string; data: Record<string, unknown> };
      interruptRunIds?: string[];
    };

function decodeEmptyOrObject(raw: unknown): null {
  if (raw === null) return null;
  if (typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length === 0) return null;
  throw new Error("invalid_input");
}

function parseLimit(raw: string | undefined): number | null {
  const value = raw ?? String(LIST_DEFAULT_LIMIT);
  if (!/^\d{1,3}$/.test(value)) return null;
  const n = Number(value);
  return n >= 1 && n <= LIST_MAX_LIMIT ? n : null;
}

export function createProjectsRoutes(deps: ProjectsDeps) {
  const routes = new Hono<AuthEnv>();

  async function deviceFor(c: Context) {
    if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
    const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
    if (!device) return fail(c, "unauthenticated");
    if (Object.values(c.req.param()).some((id) => !UUID.test(id))) return fail(c, "invalid_input");
    return device;
  }

  async function mutate<T>(
    c: Context,
    maxBytes: number,
    decode: (body: unknown) => T,
    apply: (tx: SqlExecutor, workspaceId: string, body: T) => Promise<MutationResult>,
  ) {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const key = c.req.header("idempotency-key");
    if (!key || !UUID.test(key) || Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const raw = await readBodyLimited(c.req.raw, maxBytes);
    if (raw === null || (c.req.method === "DELETE" && raw !== "")) return fail(c, "invalid_input");
    let body: T;
    try {
      body = decode(raw ? JSON.parse(raw) : null);
    } catch {
      return fail(c, "invalid_input");
    }
    const { workspaceId, deviceId } = device;
    const idem = {
      workspaceId,
      actorKey: deviceId,
      operation: `${c.req.method} ${c.req.path.toLowerCase()}`,
      key,
      bodyHash: hashBody(raw),
    };

    let notify = false;
    let interruptRunIds: string[] = [];

    const response = await deps.client.transaction(async (tx) => {
      await lockAuditChain(tx, workspaceId);
      const prior = await lookupIdempotency(tx, idem);
      if (prior.kind === "conflict") return fail(c, "conflict");
      if (prior.kind === "hit") {
        return prior.status === 204 ? c.body(null, 204) : c.json(prior.response, prior.status as 200 | 201);
      }

      const result = await apply(tx, workspaceId, body);
      if (typeof result === "string") return fail(c, result);

      const { status, response: payload, action, target, botId, event } = result;
      await appendAudit(tx, {
        workspaceId,
        actor: { type: "device", id: deviceId },
        botId: botId ?? null,
        action,
        target,
        purpose: "project",
        result: "succeeded",
      });
      for (const runId of result.interruptRunIds ?? []) {
        await appendAudit(tx, {
          workspaceId,
          actor: { type: "device", id: deviceId },
          botId: botId ?? null,
          action: "project.bot.turn_interrupted",
          target: `run:${runId}`,
          purpose: "project",
          result: "succeeded",
        });
      }
      if (event) {
        await appendEvent(tx, workspaceId, event.type, event.data);
        notify = true;
      }
      await saveIdempotency(tx, { ...idem, status, response: payload });
      interruptRunIds = result.interruptRunIds ?? [];
      return status === 204 ? c.body(null, 204) : c.json(payload, status);
    });

    for (const runId of interruptRunIds) {
      deps.coordinator?.interrupt(runId);
    }
    if (notify) deps.hub?.notify(workspaceId);
    return response;
  }

  routes.get("/projects", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const queries = c.req.queries();
    if (
      Object.entries(queries).some(
        ([k, v]) => (k !== "includeArchived" && k !== "limit" && k !== "after") || v?.length !== 1,
      )
    ) {
      return fail(c, "invalid_input");
    }
    const rawArchived = c.req.query("includeArchived") ?? "false";
    if (rawArchived !== "true" && rawArchived !== "false") return fail(c, "invalid_input");
    const includeArchived = rawArchived === "true";
    const limit = parseLimit(c.req.query("limit"));
    if (limit === null) return fail(c, "invalid_input");

    let after: string | undefined;
    const rawAfter = c.req.query("after");
    if (rawAfter !== undefined) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(rawAfter)) return fail(c, "invalid_input");
      const [prefix, archivedFlag, id, ...rest] = Buffer.from(rawAfter, "base64url").toString().split(":");
      if (prefix !== "p1" || archivedFlag !== (includeArchived ? "1" : "0") || !id || !UUID.test(id) || rest.length) {
        return fail(c, "invalid_input");
      }
      after = id.toLowerCase();
    }

    const page = await listProjects(deps.client, device.workspaceId, includeArchived, limit, after);
    if (typeof page === "string") return fail(c, page);
    const last = page.items.at(-1);
    return c.json({
      items: page.items,
      nextCursor:
        page.hasMore && last
          ? Buffer.from(["p1", includeArchived ? "1" : "0", last.id].join(":")).toString("base64url")
          : null,
    });
  });

  routes.post("/projects", (c) =>
    mutate(c, MAX_PROJECT_BODY_BYTES, decodeBotProjectCreateRequest, async (tx, ws, input) => {
      const created = await createProject(tx, ws, input);
      if (typeof created === "string") return created;
      return {
        status: 201,
        response: created,
        action: "project.created",
        target: `project:${created.id}`,
        event: { type: "project.changed", data: { projectId: created.id } },
      };
    }),
  );

  routes.get("/projects/:id", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    if (Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const project = await getProject(deps.client, device.workspaceId, c.req.param("id").toLowerCase());
    return project ? c.json(project) : fail(c, "not_found");
  });

  routes.patch("/projects/:id", (c) =>
    mutate(c, MAX_PROJECT_BODY_BYTES, decodeBotProjectPatchRequest, async (tx, ws, patch) => {
      const id = c.req.param("id").toLowerCase();
      const updated = await patchProject(tx, ws, id, patch);
      if (typeof updated === "string") return updated;
      return {
        status: 200,
        response: updated,
        action: "project.updated",
        target: `project:${id}`,
        event: {
          type: "project.changed",
          data: { projectId: id, ...(updated.archivedAt ? { archived: true } : {}) },
        },
      };
    }),
  );

  routes.post("/projects/:id/archive", (c) =>
    mutate(c, MAX_SMALL_BODY_BYTES, decodeEmptyOrObject, async (tx, ws) => {
      const id = c.req.param("id").toLowerCase();
      const updated = await archiveProject(tx, ws, id);
      if (typeof updated === "string") return updated;
      return {
        status: 200,
        response: updated,
        action: "project.archived",
        target: `project:${id}`,
        event: { type: "project.changed", data: { projectId: id, archived: true } },
      };
    }),
  );

  routes.post("/projects/:id/unarchive", (c) =>
    mutate(c, MAX_SMALL_BODY_BYTES, decodeEmptyOrObject, async (tx, ws) => {
      const id = c.req.param("id").toLowerCase();
      const updated = await unarchiveProject(tx, ws, id);
      if (typeof updated === "string") return updated;
      return {
        status: 200,
        response: updated,
        action: "project.unarchived",
        target: `project:${id}`,
        event: { type: "project.changed", data: { projectId: id, archived: false } },
      };
    }),
  );

  routes.post("/projects/:id/bots", (c) =>
    mutate(c, MAX_SMALL_BODY_BYTES, decodeBotProjectBotLinkRequest, async (tx, ws, input) => {
      const projectId = c.req.param("id").toLowerCase();
      const botId = input.botId.toLowerCase();
      const linked = await linkBotToProject(tx, ws, projectId, botId);
      if (typeof linked === "string") return linked;
      return {
        status: 201,
        response: linked,
        action: "project.bot.added",
        target: `project:${projectId}`,
        botId,
        event: { type: "project.changed", data: { projectId } },
      };
    }),
  );

  routes.delete("/projects/:id/bots/:botId", (c) =>
    mutate(
      c,
      MAX_SMALL_BODY_BYTES,
      () => null,
      async (tx, ws) => {
        const projectId = c.req.param("id").toLowerCase();
        const botId = c.req.param("botId").toLowerCase();
        const result = await unlinkBotFromProject(tx, ws, projectId, botId);
        if (typeof result === "string") return result;
        return {
          status: 204,
          response: {},
          action: "project.bot.removed",
          target: `project:${projectId}`,
          botId,
          event: { type: "project.changed", data: { projectId } },
          interruptRunIds: result.interruptedRunIds,
        };
      },
    ),
  );

  routes.get("/projects/:id/memory", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const projectId = c.req.param("id").toLowerCase();
    const queries = c.req.queries();
    if (Object.entries(queries).some(([k, v]) => (k !== "limit" && k !== "after") || v?.length !== 1)) {
      return fail(c, "invalid_input");
    }
    const limit = parseLimit(c.req.query("limit"));
    if (limit === null) return fail(c, "invalid_input");

    let after: string | undefined;
    const rawAfter = c.req.query("after");
    if (rawAfter !== undefined) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(rawAfter)) return fail(c, "invalid_input");
      const [prefix, project, id, ...rest] = Buffer.from(rawAfter, "base64url").toString().split(":");
      if (prefix !== "pm1" || project !== projectId || !id || !UUID.test(id) || rest.length) {
        return fail(c, "invalid_input");
      }
      after = id.toLowerCase();
    }

    const page = await listProjectMemory(deps.client, device.workspaceId, projectId, limit, after);
    if (typeof page === "string") return fail(c, page);
    const last = page.items.at(-1);
    return c.json({
      items: page.items,
      nextCursor:
        page.hasMore && last ? Buffer.from(["pm1", projectId, last.id].join(":")).toString("base64url") : null,
    });
  });

  routes.post("/projects/:id/memory", (c) =>
    mutate(c, MAX_MEMORY_BODY_BYTES, decodeProjectMemoryCreateRequest, async (tx, ws, input) => {
      const projectId = c.req.param("id").toLowerCase();
      const created = await createProjectMemory(tx, ws, projectId, input.content);
      if (typeof created === "string") return created;
      return {
        status: 201,
        response: created,
        action: "project.memory.created",
        target: `project_memory:${created.id}`,
        event: { type: "project.changed", data: { projectId } },
      };
    }),
  );

  routes.delete("/projects/:id/memory/:memoryId", (c) =>
    mutate(
      c,
      MAX_SMALL_BODY_BYTES,
      () => null,
      async (tx, ws) => {
        const projectId = c.req.param("id").toLowerCase();
        const memoryId = c.req.param("memoryId").toLowerCase();
        if (!(await deleteProjectMemory(tx, ws, projectId, memoryId))) return "not_found";
        return {
          status: 204,
          response: {},
          action: "project.memory.deleted",
          target: `project_memory:${memoryId}`,
          event: { type: "project.changed", data: { projectId } },
        };
      },
    ),
  );

  return routes;
}
