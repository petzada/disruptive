/**
 * Rotas de níveis, padrões e ligações do dono no WhatsApp (spec M4-03; docs/contracts/bots-rpc.md §M4 · WhatsApp;
 * issue #289).
 *
 * - `GET /whatsapp/chats/:id/scopes` e `PUT /whatsapp/chats/:id/scopes/:botId` (`{projectId, level, version}`).
 * - `GET /bots/:id/whatsapp-defaults` e `PUT /bots/:id/whatsapp-defaults/:projectId` (`{level, version}`).
 * - `GET /whatsapp/links`, `PUT /whatsapp/links/:chatId/:botId` (`{projectId}`) e `DELETE /whatsapp/links/:chatId/:botId`.
 *
 * Dispositivo autenticado e origem aceita. Mutações exigem `Idempotency-Key` UUID e gravam `lockAuditChain` +
 * `appendAudit` na mesma transação (sem texto de mensagem, nome de conversa ou número de terceiros). `version`
 * divergente, segundo bot `auto` na conversa, ligação fora de conversa do dono e grupo já ligado: 409. Conversa, bot ou
 * vínculo de outro workspace, inexistente ou removido: 404.
 */
import { type Context, Hono } from "hono";
import {
  decodeWhatsAppDefaultPut,
  decodeWhatsAppLinkPut,
  decodeWhatsAppScopePut,
} from "../../../../packages/contracts/src/bots/whatsapp.ts";
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import { hashBody, lookupIdempotency, saveIdempotency } from "../bots/store.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { readBearer } from "../devices/routes.ts";
import { authenticateDevice } from "../devices/store.ts";
import { type ErrorCode, fail } from "../http.ts";
import { deleteLink, listChatScopes, listDefaults, listLinks, putChatScope, putDefault, putLink } from "./store.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY_CHARS = 4 * 1024;

interface Mutation {
  readonly status: 200 | 204;
  readonly response: Record<string, unknown>;
  readonly audit: {
    readonly botId: string;
    readonly action: string;
    readonly target: string;
    readonly purpose: string;
  };
}

export function createWhatsAppRoutes(deps: { client: SqlClient; webOrigin: string | undefined }) {
  const routes = new Hono<AuthEnv>();

  async function deviceFor(c: Context) {
    if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
    const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
    if (!device) return fail(c, "unauthenticated");
    if (Object.values(c.req.param()).some((id) => !UUID.test(id))) return fail(c, "invalid_input");
    return device;
  }

  const param = (c: Context, name: string) => (c.req.param(name) ?? "").toLowerCase();

  /** Leitura: sem query string. */
  function read(path: string, load: (workspaceId: string, c: Context) => Promise<unknown[] | "not_found">) {
    routes.get(path, async (c) => {
      const device = await deviceFor(c);
      if (device instanceof Response) return device;
      if (Object.keys(c.req.query()).length) return fail(c, "invalid_input");
      const result = await load(device.workspaceId, c);
      return result === "not_found" ? fail(c, result) : c.json(result);
    });
  }

  /**
   * Mutação idempotente: decodifica o corpo (quando há), serializa sob `lockAuditChain`, repete a resposta guardada para
   * a mesma chave e grava auditoria e idempotência na mesma transação.
   */
  function mutate<B>(
    method: "put" | "delete",
    path: string,
    decode: ((raw: unknown) => B) | null,
    run: (tx: SqlExecutor, workspaceId: string, c: Context, body: B) => Promise<Mutation | ErrorCode>,
  ) {
    routes[method](path, async (c) => {
      const device = await deviceFor(c);
      if (device instanceof Response) return device;
      const key = c.req.header("idempotency-key");
      if (!key || !UUID.test(key) || Object.keys(c.req.query()).length) return fail(c, "invalid_input");
      const raw = (await readBodyLimited(c.req.raw, MAX_BODY_CHARS)) ?? null;
      if (raw === null) return fail(c, "invalid_input");
      let body: B;
      try {
        if (decode) {
          if (raw === "") return fail(c, "invalid_input");
          body = decode(JSON.parse(raw));
        } else {
          if (raw !== "") return fail(c, "invalid_input");
          body = undefined as B;
        }
      } catch {
        return fail(c, "invalid_input");
      }
      const { workspaceId, deviceId } = device;
      const idem = {
        workspaceId,
        actorKey: deviceId,
        operation: `${method.toUpperCase()} ${c.req.path.toLowerCase()}`,
        key,
        bodyHash: hashBody(raw),
      };
      return deps.client.transaction(async (tx) => {
        await lockAuditChain(tx, workspaceId);
        const prior = await lookupIdempotency(tx, idem);
        if (prior.kind === "conflict") return fail(c, "conflict");
        if (prior.kind === "hit")
          return prior.status === 204 ? c.body(null, 204) : c.json(prior.response, prior.status as 200);
        const result = await run(tx, workspaceId, c, body);
        if (typeof result === "string") return fail(c, result);
        await appendAudit(tx, {
          workspaceId,
          actor: { type: "device", id: deviceId },
          botId: result.audit.botId,
          action: result.audit.action,
          target: result.audit.target,
          purpose: result.audit.purpose,
          result: "succeeded",
        });
        await saveIdempotency(tx, { ...idem, status: result.status, response: result.response });
        return result.status === 204 ? c.body(null, 204) : c.json(result.response, 200);
      });
    });
  }

  read("/whatsapp/chats/:id/scopes", (workspaceId, c) => listChatScopes(deps.client, workspaceId, param(c, "id")));

  mutate("put", "/whatsapp/chats/:id/scopes/:botId", decodeWhatsAppScopePut, async (tx, workspaceId, c, body) => {
    const chatId = param(c, "id");
    const projectId = body.projectId.toLowerCase();
    const result = await putChatScope(tx, {
      workspaceId,
      chatId,
      botId: param(c, "botId"),
      projectId,
      level: body.level,
      version: body.version,
    });
    if (typeof result === "string") return result;
    return {
      status: 200,
      response: { ...result },
      audit: {
        botId: result.botId,
        action: "whatsapp.scope.updated",
        target: `whatsapp_chat:${chatId}`,
        purpose: `level.${result.level}.project.${projectId}`,
      },
    };
  });

  read("/bots/:id/whatsapp-defaults", (workspaceId, c) => listDefaults(deps.client, workspaceId, param(c, "id")));

  mutate(
    "put",
    "/bots/:id/whatsapp-defaults/:projectId",
    decodeWhatsAppDefaultPut,
    async (tx, workspaceId, c, body) => {
      const botId = param(c, "id");
      const result = await putDefault(tx, {
        workspaceId,
        botId,
        projectId: param(c, "projectId"),
        level: body.level,
        version: body.version,
      });
      if (typeof result === "string") return result;
      return {
        status: 200,
        response: { ...result },
        audit: {
          botId,
          action: "whatsapp.default.updated",
          target: `project:${result.projectId}`,
          purpose: `level.${result.level}`,
        },
      };
    },
  );

  read("/whatsapp/links", (workspaceId) => listLinks(deps.client, workspaceId));

  mutate("put", "/whatsapp/links/:chatId/:botId", decodeWhatsAppLinkPut, async (tx, workspaceId, c, body) => {
    const result = await putLink(tx, {
      workspaceId,
      chatId: param(c, "chatId"),
      botId: param(c, "botId"),
      projectId: body.projectId.toLowerCase(),
    });
    if (typeof result === "string") return result;
    return {
      status: 200,
      response: { ...result },
      audit: {
        botId: result.botId,
        action: "whatsapp.link.updated",
        target: `whatsapp_chat:${result.chatId}`,
        purpose: `project.${result.projectId}`,
      },
    };
  });

  mutate("delete", "/whatsapp/links/:chatId/:botId", null, async (tx, workspaceId, c) => {
    const chatId = param(c, "chatId");
    const botId = param(c, "botId");
    const result = await deleteLink(tx, { workspaceId, chatId, botId });
    if (typeof result === "string") return result;
    return {
      status: 204,
      response: {},
      audit: {
        botId,
        action: "whatsapp.link.removed",
        target: `whatsapp_chat:${chatId}`,
        purpose: `project.${result.projectId}`,
      },
    };
  });

  return routes;
}
