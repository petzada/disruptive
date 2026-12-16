import { type Context, Hono } from "hono";
import {
  decodeBotGitPermissionsPatch,
  decodeProjectRepoCreateRequest,
} from "../../../../packages/contracts/src/bots/git.ts";
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import { hashBody, lookupIdempotency, saveIdempotency } from "../bots/store.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, readBearer } from "../devices/routes.ts";
import { authenticateDevice } from "../devices/store.ts";
import { fail } from "../http.ts";
import { getGitPermissions, patchGitPermissions } from "./permissions-store.ts";
import { addProjectRepo, deleteProjectRepo, listProjectRepos } from "./repos-store.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const repos = "/projects/:projectId/repos";
const permissions = "/bots/:id/permissions";
type Mutation =
  | "not_found"
  | "invalid_input"
  | "conflict"
  | {
      status: 200 | 201 | 204;
      response: Record<string, unknown>;
      action: string;
      target: string;
      botId?: string;
    };

export function createGitRoutes(deps: { client: SqlClient; webOrigin: string | undefined }) {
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
    decode: (body: unknown) => T,
    apply: (tx: SqlExecutor, workspaceId: string, body: T) => Promise<Mutation>,
  ) {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const key = c.req.header("idempotency-key");
    if (!key || !UUID.test(key) || Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const raw = await readBodyLimited(c.req.raw, 4096);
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
    return deps.client.transaction(async (tx) => {
      // Serializa também a consulta da chave para repetições concorrentes.
      await lockAuditChain(tx, workspaceId);
      const prior = await lookupIdempotency(tx, idem);
      if (prior.kind === "conflict") return fail(c, "conflict");
      if (prior.kind === "hit")
        return prior.status === 204 ? c.body(null, 204) : c.json(prior.response, prior.status as 200 | 201);
      const result = await apply(tx, workspaceId, body);
      if (typeof result === "string") return fail(c, result);
      const { status, response, action, target, botId } = result;
      await appendAudit(tx, {
        workspaceId,
        actor: { type: "device", id: deviceId },
        botId: botId ?? null,
        action,
        target,
        purpose: "git",
        result: "succeeded",
      });
      await saveIdempotency(tx, { ...idem, status, response });
      return status === 204 ? c.body(null, 204) : c.json(response, status);
    });
  }

  routes.get(repos, async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const projectId = c.req.param("projectId").toLowerCase();
    const query = c.req.query();
    const limit = query.limit ?? String(LIST_DEFAULT_LIMIT);
    if (
      Object.keys(query).some((k) => k !== "limit" && k !== "after") ||
      !/^\d{1,3}$/.test(limit) ||
      Number(limit) < 1 ||
      Number(limit) > LIST_MAX_LIMIT
    )
      return fail(c, "invalid_input");
    let after: string | undefined;
    if (query.after !== undefined) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(query.after)) return fail(c, "invalid_input");
      const [prefix, project, id, ...rest] = Buffer.from(query.after, "base64url").toString().split(":");
      if (prefix !== "r1" || project !== projectId || !id || !UUID.test(id) || rest.length)
        return fail(c, "invalid_input");
      after = id;
    }
    const page = await listProjectRepos(deps.client, device.workspaceId, projectId, Number(limit), after);
    if (typeof page === "string") return fail(c, page);
    const last = page.items.at(-1);
    return c.json({
      items: page.items,
      nextCursor: page.hasMore && last ? Buffer.from(["r1", projectId, last.id].join(":")).toString("base64url") : null,
    });
  });
  routes.post(repos, (c) =>
    mutate(c, decodeProjectRepoCreateRequest, async (tx, ws, input) => {
      const repo = await addProjectRepo(tx, ws, c.req.param("projectId"), input.repo);
      if (typeof repo === "string") return repo;
      return { status: 201, response: repo, action: "project.repo.added", target: `project_repo:${repo.id}` };
    }),
  );
  routes.delete("/projects/:projectId/repos/:repoId", (c) =>
    mutate(
      c,
      () => null,
      async (tx, ws) => {
        const id = c.req.param("repoId");
        if (!(await deleteProjectRepo(tx, ws, c.req.param("projectId"), id))) return "not_found";
        return { status: 204, response: {}, action: "project.repo.removed", target: `project_repo:${id}` };
      },
    ),
  );
  routes.get(permissions, async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    if (Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const result = await getGitPermissions(deps.client, device.workspaceId, c.req.param("id"));
    return result ? c.json(result) : fail(c, "not_found");
  });
  routes.patch(permissions, (c) =>
    mutate(c, decodeBotGitPermissionsPatch, async (tx, ws, patch) => {
      const botId = c.req.param("id");
      const result = await patchGitPermissions(tx, ws, botId, patch);
      if (typeof result === "string") return result;
      return { status: 200, response: result, action: "bot.permissions.updated", target: `bot:${botId}`, botId };
    }),
  );
  return routes;
}
