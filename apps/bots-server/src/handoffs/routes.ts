/**
 * Rotas HTTP de passar caso ADE → bot sob `/api/v1` (spec M3-02, issue #238).
 * Exige dispositivo autenticado, `Idempotency-Key` UUID nas mutações, valida escopo `bot_project`
 * e falha fechada antes de qualquer efeito.
 */
import { type Context, Hono } from "hono";
import {
  type CaseHandoffAccepted,
  type CaseHandoffCreateRequest,
  decodeCaseHandoffCreateRequest,
} from "../../../../packages/contracts/src/bots/handoffs.ts";
import { lockAuditChain } from "../audit/chain.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import type { TurnBridge } from "../bots/bridge.ts";
import { hashBody, lookupIdempotency, saveIdempotency } from "../bots/store.ts";
import type { SqlClient } from "../db/client.ts";
import { readBearer } from "../devices/routes.ts";
import { authenticateDevice, type DeviceAuth } from "../devices/store.ts";
import type { RealtimeHub } from "../events/hub.ts";
import { fail } from "../http.ts";
import { type Embeddings, redact } from "../memory/embeddings.ts";
import { MemoryStore } from "../memory/store.ts";
import type { TurnJudges } from "../sessions/judges/supervisor.ts";
import { buildInstructionPrefix, PrefixError } from "../sessions/prefix.ts";
import { getCaseHandoff, type PersistCaseHandoffResult, persistCaseHandoff } from "./store.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Comporta 128 KB de trechos UTF-8 + resumo + sobrecarga de escape JSON. */
const MAX_HANDOFF_BODY_BYTES = 384 * 1024;

export interface HandoffRoutesDeps {
  client: SqlClient;
  hub: RealtimeHub;
  webOrigin: string | undefined;
  judges: TurnJudges;
  bridge: TurnBridge;
  embeddings?: Embeddings;
}

export function createHandoffRoutes(deps: HandoffRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  async function deviceFor(c: Context): Promise<DeviceAuth | Response> {
    if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
    const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
    if (!device) return fail(c, "unauthenticated");
    return device;
  }

  routes.get("/handoffs/:id", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const rawId = c.req.param("id");
    if (!UUID.test(rawId) || Object.keys(c.req.query()).length > 0) return fail(c, "invalid_input");
    const found = await getCaseHandoff(deps.client, device.workspaceId, rawId.toLowerCase());
    return found ? c.json(found, 200) : fail(c, "not_found");
  });

  routes.post("/handoffs", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;

    const rawKey = c.req.header("idempotency-key")?.trim();
    if (!rawKey || !UUID.test(rawKey) || Object.keys(c.req.query()).length > 0) {
      return fail(c, "invalid_input");
    }

    const contentType = c.req.header("content-type");
    if (!contentType || !/^application\/json\s*(;|$)/i.test(contentType)) {
      return fail(c, "invalid_input");
    }
    const declared = c.req.header("content-length");
    if (declared !== undefined && !(/^\d+$/.test(declared) && Number(declared) <= MAX_HANDOFF_BODY_BYTES)) {
      return fail(c, "invalid_input");
    }

    const raw = await readBodyLimited(c.req.raw, MAX_HANDOFF_BODY_BYTES);
    if (raw === null) return fail(c, "invalid_input");

    let request: CaseHandoffCreateRequest;
    try {
      request = decodeCaseHandoffCreateRequest(JSON.parse(raw));
    } catch {
      return fail(c, "invalid_input");
    }

    const { workspaceId, deviceId } = device;
    const idem = {
      workspaceId,
      actorKey: deviceId,
      operation: `POST ${c.req.path.toLowerCase()}`,
      key: rawKey.toLowerCase(),
      bodyHash: hashBody(raw),
    };

    type TxOutcome =
      | { kind: "conflict" }
      | { kind: "hit"; status: number; response: Record<string, unknown> }
      | { kind: "persisted"; result: PersistCaseHandoffResult };

    const txOutcome: TxOutcome = await deps.client.transaction(async (tx) => {
      // Serializa a consulta da chave de idempotência e protege a cadeia de auditoria contra corrida.
      await lockAuditChain(tx, workspaceId);
      const prior = await lookupIdempotency(tx, idem);
      if (prior.kind === "conflict") return { kind: "conflict" };
      if (prior.kind === "hit") return { kind: "hit", status: prior.status, response: prior.response };
      const result = await persistCaseHandoff(tx, { workspaceId, deviceId, request });
      return { kind: "persisted", result };
    });

    if (txOutcome.kind === "conflict") return fail(c, "conflict");
    if (txOutcome.kind === "hit") return c.json(txOutcome.response, txOutcome.status as 202);

    const persisted = txOutcome.result;
    if (!persisted.ok) {
      if (persisted.reason === "bot_not_in_project") return fail(c, "forbidden");
      if (persisted.reason === "conflict") return fail(c, "conflict");
      return fail(c, "not_found");
    }

    if (!persisted.duplicate) deps.hub.notify(workspaceId);

    const responseBody: CaseHandoffAccepted = {
      handoffId: persisted.handoffId,
      conversationId: persisted.conversationId,
      messageId: persisted.messageId,
      runId: persisted.runId,
      ...(persisted.warnings.length > 0 ? { warnings: [...persisted.warnings] } : {}),
    };

    if (persisted.duplicate && persisted.hasTurn) {
      await saveIdempotency(deps.client, {
        ...idem,
        status: 202,
        response: responseBody as unknown as Record<string, unknown>,
      });
      return c.json(responseBody, 202);
    }

    let instructions: string;
    try {
      instructions = buildInstructionPrefix({
        bot: { name: persisted.scope.botName, instructions: persisted.scope.botInstructions },
        project: { name: persisted.scope.projectName, personal: persisted.scope.projectPersonal },
      });
    } catch (error) {
      if (error instanceof PrefixError) return fail(c, "invalid_input");
      throw error;
    }

    deps.bridge.registerRun(persisted.runId, { conversationId: persisted.conversationId });

    const fallback =
      persisted.scope.botFallback === null
        ? undefined
        : {
            kind: persisted.scope.botFallback.kind,
            model: persisted.scope.botFallback.model,
            authorized: persisted.scope.botFallback.authorized === true,
          };

    const started = await deps.judges.start({
      requestId: persisted.runId,
      workspaceId,
      botId: persisted.scope.botId,
      projectId: persisted.scope.projectId,
      conversationId: persisted.conversationId,
      runId: persisted.runId,
      messageId: persisted.messageId,
      text: await new MemoryStore(deps.client, deps.embeddings).context(
        { workspaceId, botId: persisted.scope.botId, projectId: persisted.scope.projectId },
        persisted.text,
      ),
      brain: persisted.scope.botBrain,
      ...(fallback !== undefined ? { fallback } : {}),
      instructions: redact(instructions),
    });

    if (!started.ok) {
      if (persisted.duplicate && started.reason === "finished") {
        await saveIdempotency(deps.client, {
          ...idem,
          status: 202,
          response: responseBody as unknown as Record<string, unknown>,
        });
        return c.json(responseBody, 202);
      }
      if (started.reason === "offline" || started.reason === "backlog_full") return fail(c, "unavailable");
      if (started.reason === "bot_not_in_project") return fail(c, "forbidden");
      if (started.reason === "unknown_run" || started.reason === "invalid") return fail(c, "invalid_input");
      return fail(c, "conflict");
    }

    if (started.queued && !started.duplicate) {
      deps.bridge.recordQueued(workspaceId, persisted.conversationId, persisted.runId, started.sessionId);
    }

    await saveIdempotency(deps.client, {
      ...idem,
      status: 202,
      response: responseBody as unknown as Record<string, unknown>,
    });
    return c.json(responseBody, 202);
  });

  return routes;
}
