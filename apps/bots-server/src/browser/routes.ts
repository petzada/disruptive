/**
 * Rotas HTTP do browser do bot sob `/api/v1` (contrato `docs/contracts/bots-rpc.md` §M4 · Browser do bot; #295):
 *
 * - `GET /bots/:id/browser` → `{session?, queuePosition?}`;
 * - `POST /browser/:sessionId/take` (`{version}`), `POST /browser/:sessionId/return` (`{version, note?}`),
 *   `POST /browser/:sessionId/close` (`{version}`) → 200 com a sessão;
 * - `DELETE /bots/:id/browser-profile` → 204 (fecha a sessão antes e manda o runner apagar o perfil);
 * - `POST /browser/:sessionId/view-tickets` → 201 `{ticket, expiresAt}` (uso único, 30 s).
 *
 * Todas exigem dispositivo autenticado e conferem `Origin` quando presente. Mutações exigem `Idempotency-Key` UUID,
 * recusam chaves desconhecidas e gravam, na mesma transação, a trava da fila, a trava da auditoria (nessa ordem),
 * `appendAudit` e `browser.changed`; `version` divergente responde 409. Sessão de outro workspace ou com o vínculo do
 * bot com o projeto removido responde 404.
 */
import { type Context, Hono } from "hono";
import {
  decodeBrowserCloseRequest,
  decodeBrowserReturnRequest,
  decodeBrowserTakeRequest,
} from "../../../../packages/contracts/src/bots/browser.ts";
import { lockAuditChain } from "../audit/chain.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import { hashBody, lookupIdempotency, openBotDm, saveIdempotency } from "../bots/store.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { readBearer } from "../devices/routes.ts";
import { authenticateDevice, type DeviceAuth } from "../devices/store.ts";
import { fail } from "../http.ts";
import { errorCode, log } from "../log.ts";
import { clearProfile, closeByOwner, type HandoffError, returnSession, takeSession } from "./handoff.ts";
import { lockQueue } from "./queue.ts";
import type { BrowserService } from "./service.ts";
import { BrowserChanges, openSessionOfBot, queuePosition, type SessionRow, sessionView } from "./sessions.ts";
import { viewAllowed } from "./view.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 4096;

export interface NoteDelivery {
  readonly authorization: string;
  readonly workspaceId: string;
  readonly botId: string;
  readonly projectId: string;
  /** Id da devolução: deduplica a mensagem (`clientMessageId`). */
  readonly clientMessageId: string;
  readonly text: string;
}

export interface BrowserDeps {
  readonly client: SqlClient;
  readonly webOrigin: string | undefined;
  readonly service: BrowserService;
  /**
   * Entrega a nota da devolução na DM do bot no projeto da sessão, como mensagem do dono (origem confiável), e abre o
   * turno que retoma. Ausente: a nota fica só em `browser_handoff`.
   */
  readonly deliverNote?: (input: NoteDelivery) => Promise<void>;
}

type Outcome =
  | HandoffError
  | { status: 200 | 204; response: Record<string, unknown>; after?: () => Promise<void> | void };

async function requireDevice(c: Context, deps: BrowserDeps): Promise<DeviceAuth | Response> {
  if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
  const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
  if (!device) return fail(c, "unauthenticated");
  if (Object.values(c.req.param()).some((id) => !UUID.test(id))) return fail(c, "invalid_input");
  return device;
}

async function view(sql: SqlExecutor, row: SessionRow) {
  return sessionView(row, row.state === "queued" ? await queuePosition(sql, row) : undefined);
}

export function createBrowserRoutes(deps: BrowserDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  async function mutate<T>(
    c: Context,
    decode: (body: unknown) => T,
    apply: (tx: SqlExecutor, device: DeviceAuth, body: T, changes: BrowserChanges) => Promise<Outcome>,
  ) {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    const key = c.req.header("idempotency-key")?.trim();
    if (!key || !UUID.test(key) || Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const raw = await readBodyLimited(c.req.raw, MAX_BODY_BYTES);
    if (raw === null || (c.req.method === "DELETE" && raw !== "")) return fail(c, "invalid_input");
    let body: T;
    try {
      body = decode(raw ? JSON.parse(raw) : null);
    } catch {
      return fail(c, "invalid_input");
    }
    const idem = {
      workspaceId: device.workspaceId,
      actorKey: device.deviceId,
      operation: `${c.req.method} ${c.req.path.toLowerCase()}`,
      key: key.toLowerCase(),
      bodyHash: hashBody(raw),
    };
    const changes = new BrowserChanges();
    let after: (() => Promise<void> | void) | undefined;
    const response = await deps.client
      .transaction(async (tx) => {
        // Ordem fixa das travas: fila, depois auditoria (a fila pode auditar em outros workspaces).
        await lockQueue(tx);
        await lockAuditChain(tx, device.workspaceId);
        const prior = await lookupIdempotency(tx, idem);
        if (prior.kind === "conflict") return fail(c, "conflict");
        if (prior.kind === "hit") return prior.status === 204 ? c.body(null, 204) : c.json(prior.response, 200);
        const result = await apply(tx, device, body, changes);
        if (typeof result === "string") throw new RouteRefusal(result);
        await saveIdempotency(tx, { ...idem, status: result.status, response: result.response });
        after = result.after;
        return result.status === 204 ? c.body(null, 204) : c.json(result.response, 200);
      })
      .catch((error: unknown) => {
        // Recusa sem efeito: a transação inteira é desfeita (nada de evento nem auditoria pela metade).
        if (error instanceof RouteRefusal) return fail(c, error.code);
        throw error;
      });
    if (response.status < 300) {
      deps.service.apply(changes);
      try {
        await after?.();
      } catch (error) {
        log("warn", "efeito do browser depois do commit falhou", { code: errorCode(error) });
      }
    }
    return response;
  }

  routes.get("/bots/:id/browser", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    if (Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const botId = c.req.param("id").toLowerCase();
    const [bot] = await deps.client.query<{ id: string }>("SELECT id FROM bot WHERE workspace_id = $1 AND id = $2", [
      device.workspaceId,
      botId,
    ]);
    if (!bot) return fail(c, "not_found");
    const row = await openSessionOfBot(deps.client, device.workspaceId, botId);
    // Sessão de projeto desvinculado não aparece: falha fechada (a varredura a fecha em seguida).
    if (!row || !(await viewAllowed(deps.client, device.workspaceId, device.deviceId, row.id))) return c.json({}, 200);
    const session = await view(deps.client, row);
    return c.json(
      { session, ...(session.queuePosition !== undefined ? { queuePosition: session.queuePosition } : {}) },
      200,
    );
  });

  routes.post("/browser/:sessionId/take", (c) =>
    mutate(c, decodeBrowserTakeRequest, async (tx, device, body, changes) => {
      const row = await takeSession(
        tx,
        {
          workspaceId: device.workspaceId,
          sessionId: c.req.param("sessionId").toLowerCase(),
          deviceId: device.deviceId,
          version: body.version,
        },
        changes,
      );
      if (typeof row === "string") return row;
      return { status: 200, response: await view(tx, row) };
    }),
  );

  routes.post("/browser/:sessionId/return", (c) => {
    const authorization = c.req.header("authorization") ?? "";
    return mutate(c, decodeBrowserReturnRequest, async (tx, device, body, changes) => {
      const result = await returnSession(
        tx,
        {
          workspaceId: device.workspaceId,
          sessionId: c.req.param("sessionId").toLowerCase(),
          deviceId: device.deviceId,
          version: body.version,
          ...(body.note !== undefined ? { note: body.note } : {}),
        },
        changes,
      );
      if (typeof result === "string") return result;
      const { row, handoffId } = result;
      const note = body.note;
      return {
        status: 200,
        response: await view(tx, row),
        ...(note !== undefined && deps.deliverNote
          ? {
              after: () =>
                deps.deliverNote?.({
                  authorization,
                  workspaceId: device.workspaceId,
                  botId: row.bot_id,
                  projectId: row.project_id,
                  clientMessageId: handoffId,
                  text: note,
                }),
            }
          : {}),
      };
    });
  });

  routes.post("/browser/:sessionId/close", (c) =>
    mutate(c, decodeBrowserCloseRequest, async (tx, device, body, changes) => {
      const row = await closeByOwner(
        tx,
        {
          workspaceId: device.workspaceId,
          sessionId: c.req.param("sessionId").toLowerCase(),
          deviceId: device.deviceId,
          version: body.version,
        },
        changes,
      );
      if (typeof row === "string") return row;
      return { status: 200, response: await view(tx, row) };
    }),
  );

  routes.delete("/bots/:id/browser-profile", (c) =>
    mutate(
      c,
      (raw) => {
        if (raw !== null) throw new Error("invalid_input");
        return null;
      },
      async (tx, device, _body, changes) => {
        const botId = c.req.param("id").toLowerCase();
        const result = await clearProfile(
          tx,
          { workspaceId: device.workspaceId, botId, deviceId: device.deviceId },
          changes,
        );
        if (typeof result === "string") return result;
        return {
          status: 204,
          response: {},
          // Depois do `browser.close` de `apply`: o runner apaga o perfil com o Chrome já fechado.
          after: () => {
            if (!deps.service.clearProfile(botId))
              log("warn", "perfil do browser apagado quando o runner voltar", { botId });
          },
        };
      },
    ),
  );

  routes.post("/browser/:sessionId/view-tickets", async (c) => {
    const device = await requireDevice(c, deps);
    if (device instanceof Response) return device;
    if (Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const raw = await readBodyLimited(c.req.raw, MAX_BODY_BYTES);
    if (raw === null || (raw !== "" && raw.trim() !== "{}")) return fail(c, "invalid_input");
    const sessionId = c.req.param("sessionId").toLowerCase();
    if (!(await viewAllowed(deps.client, device.workspaceId, device.deviceId, sessionId))) return fail(c, "not_found");
    const issued = deps.service.tickets.issue({
      workspaceId: device.workspaceId,
      deviceId: device.deviceId,
      sessionId,
    });
    if (issued === "limit") return fail(c, "rate_limited", 30_000);
    return c.json(issued, 201);
  });

  return routes;
}

class RouteRefusal extends Error {
  constructor(readonly code: HandoffError) {
    super(code);
    this.name = "RouteRefusal";
  }
}

/**
 * A nota da devolução pela rota de mensagens (`POST /conversations/:id/messages` do mesmo app), com o token do
 * dispositivo que devolveu: a mesma persistência, a mesma deduplicação por `clientMessageId` e o mesmo início de turno
 * de uma mensagem que o dono digita na DM. A nota é do dono: origem confiável.
 */
export function noteToDm(
  messages: { request: (path: string, init: RequestInit) => Response | Promise<Response> },
  client: SqlClient,
): (input: NoteDelivery) => Promise<void> {
  return async (input) => {
    const dm = await openBotDm(client, input.workspaceId, input.botId, input.projectId);
    if (!dm.ok) {
      log("warn", "nota do browser sem DM", { reason: dm.reason });
      return;
    }
    const res = await messages.request(`/conversations/${dm.conversationId}/messages`, {
      method: "POST",
      headers: { authorization: input.authorization, "content-type": "application/json" },
      body: JSON.stringify({ clientMessageId: input.clientMessageId, text: input.text }),
    });
    if (res.status !== 202) log("warn", "nota do browser não abriu turno", { status: res.status });
  };
}
