/**
 * Rotas de conectores MCP (spec M4-01 §Contrato e §Regras de segurança; docs/contracts/bots-rpc.md §M4; issue #283).
 *
 * - `GET/POST /projects/:projectId/connectors`, `GET/PATCH/DELETE /connectors/:id`, `POST /connectors/:id/authorize`
 *   e `POST /connectors/:id/api-key` exigem dispositivo autenticado. Mutações exigem `Idempotency-Key` UUID e gravam
 *   `lockAuditChain` + `appendAudit` + `connector.changed` na mesma transação da mudança. Edições usam `version`.
 * - Chamadas a terceiros (sondagem, metadados, registro, token) saem por `net/guarded-fetch.ts`, fora da transação,
 *   e nenhum texto delas chega à resposta.
 * - `GET /connectors/oauth/callback` é o retorno do OAuth no navegador do dono (tailnet): autenticado só pelo `state`
 *   de uso único (guardado como SHA-256, 10 min, ligado ao conector e ao dispositivo que iniciou). Responde uma página
 *   curta sem dados.
 * - `POST /connectors/:id/authorize` emite credencial de uso único (o `state` na URL): não guarda resposta
 *   reproduzível. Repetir a mesma chave dá 409; para recomeçar, nova chave.
 * - Ferramentas ([4.1.3], #284): `POST /connectors/:id/sync` (202; a sincronização roda em segundo plano e avisa por
 *   `connector-tools.changed`), `GET /connectors/:id/tools` e `PATCH /connectors/:id/tools/:toolId` (`{version,
 *   decision}`, 409 em versão divergente). `GET /connector-presets` devolve as URLs sugeridas da folha "Adicionar".
 */
import { type Context, Hono } from "hono";
import {
  CONNECTOR_AUTHORIZE_TTL_MS,
  type Connector,
  type ConnectorApiKeyRequest,
  type ConnectorCreateRequest,
  type ConnectorPatchRequest,
  type ConnectorState,
  type ConnectorToolPatchRequest,
  decodeConnectorApiKeyRequest,
  decodeConnectorCreateRequest,
  decodeConnectorPatchRequest,
  decodeConnectorToolPatchRequest,
} from "../../../../packages/contracts/src/bots/connectors.ts";
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import { originAcceptable } from "../auth/origin.ts";
import { type AuthEnv, readBodyLimited } from "../auth/routes.ts";
import { hashBody, lookupIdempotency, saveIdempotency } from "../bots/store.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, readBearer } from "../devices/routes.ts";
import { authenticateDevice, type DeviceAuth } from "../devices/store.ts";
import type { RealtimeHub } from "../events/hub.ts";
import { type ErrorCode, fail } from "../http.ts";
import { type GuardedFetch, parsePublicUrl } from "../net/guarded-fetch.ts";
import type { VaultSocket } from "../vault/client.ts";
import { pickLocale, type WebLocale } from "../web/shared.ts";
import { connectorOAuthUrls } from "./cimd.ts";
import {
  type AuthServerMetadata,
  authorizeUrl,
  authServerMetadata,
  ConnectorError,
  type ConnectorErrorCode,
  canonicalResource,
  cimdClientId,
  clientAuth,
  newState,
  type OAuthDeps,
  oauthScope,
  pkcePair,
  probeMcpServer,
  type RegisteredClient,
  registerClient,
  stateHash,
  tokenRequest,
} from "./oauth.ts";
import { CONNECTOR_PRESETS } from "./presets.ts";
import {
  CONNECTORS_ACTOR,
  type ConnectorRow,
  clientSecretOf,
  closeFlows,
  connectorChanged,
  findOAuthClient,
  getConnectorRow,
  getOAuthClient,
  insertConnector,
  listConnectorRows,
  type OAuthClientRow,
  openConnectorSecret,
  parseClientCredentials,
  projectExists,
  revokeConnectorSecret,
  sealConnectorSecret,
  slugify,
  slugTaken,
  type TokenBundle,
  toConnector,
  updateConnector,
  upsertOAuthClient,
} from "./store.ts";
import {
  connectorToolsChanged,
  createToolSync,
  getToolRow,
  listToolRows,
  setToolDecision,
  type ToolSync,
  toConnectorTool,
} from "./sync.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY_CHARS = 8 * 1024;
const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_CODE_CHARS = 4096;

export interface ConnectorDeps {
  client: SqlClient;
  webOrigin: string | undefined;
  /** Origem pública (Funnel) do documento CIMD. Ausente: a mesma máquina na porta 8443. */
  publicOrigin?: string | undefined;
  socket: VaultSocket;
  /** Saída protegida sem seguir redirecionamento (`createGuardedFetch({ maxRedirects: 0 })`). */
  fetch: GuardedFetch;
  hub?: RealtimeHub;
  now?: () => number;
  timeoutMs?: number;
  /**
   * Sincronização de ferramentas ([4.1.3]). Com ela, criar um conector aberto, concluir o OAuth ou ligar a chave de
   * API já dispara a primeira sincronização. Sem ela, só `POST /connectors/:id/sync` sincroniza.
   */
  toolSync?: ToolSync;
}

type Idem = { workspaceId: string; actorKey: string; operation: string; key: string; bodyHash: Uint8Array };

type Outcome =
  | ErrorCode
  | {
      status: 200 | 201 | 202 | 204;
      response: Record<string, unknown>;
      action: string;
      target: string;
      purpose: string;
      connector?: ConnectorRow;
      /** A lista de ferramentas deste conector mudou (`connector-tools.changed`). */
      tools?: ConnectorRow;
      /** Credencial emitida: a chave é gravada, a resposta não. */
      replayable?: false;
    };

function parseLimit(raw: string | undefined): number | null {
  const value = raw ?? String(LIST_DEFAULT_LIMIT);
  if (!/^\d{1,3}$/.test(value)) return null;
  const n = Number(value);
  return n >= 1 && n <= LIST_MAX_LIMIT ? n : null;
}

/** URL do servidor MCP como guardada: `https` público na porta 443, sem fragmento. */
function normalizeServerUrl(raw: string): string | null {
  const parsed = parsePublicUrl(raw.trim());
  if (!parsed.ok) return null;
  const url = parsed.url;
  url.hash = "";
  return url.href.length <= 2048 ? url.href : null;
}

/** Código de `error_code` gravado no conector para cada falha do OAuth. */
const ERROR_CODE: Record<ConnectorErrorCode, string> = {
  blocked: "oauth_endpoint_blocked",
  unreachable: "unreachable",
  oauth_discovery: "oauth_discovery",
  oauth_issuer_mismatch: "oauth_issuer_mismatch",
  pkce_unsupported: "pkce_unsupported",
  manual_client_required: "manual_client_required",
  oauth_registration_failed: "oauth_registration_failed",
  token_refused: "oauth_exchange_failed",
  token_unavailable: "oauth_exchange_failed",
};

// Página do retorno do OAuth. Textos curtos e fixos, sem dados do conector nem do provedor.
// TODO(#285): mover estes textos para `packages/i18n` junto com a tela 16.
const CALLBACK_TEXT: Record<WebLocale, Record<"done" | "failed" | "expired", [string, string]>> = {
  "pt-BR": {
    done: ["Conector autorizado", "Pode fechar esta aba e voltar ao disruptive."],
    failed: ["Não foi possível autorizar", "Pode fechar esta aba e tentar de novo no disruptive."],
    expired: ["Autorização expirada", "Pode fechar esta aba e começar de novo no disruptive."],
  },
  en: {
    done: ["Connector authorized", "You can close this tab and go back to disruptive."],
    failed: ["Couldn't authorize", "You can close this tab and try again in disruptive."],
    expired: ["Authorization expired", "You can close this tab and start again in disruptive."],
  },
};

function callbackPage(c: Context, status: 200 | 400 | 410 | 503, kind: "done" | "failed" | "expired") {
  const locale = pickLocale(c.req.header("accept-language"));
  const [title, body] = CALLBACK_TEXT[locale][kind];
  c.header(
    "Content-Security-Policy",
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Frame-Options", "DENY");
  return c.html(
    `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<title>${title}</title>
</head>
<body>
<main>
<h1>${title}</h1>
<p>${body}</p>
</main>
</body>
</html>
`,
    status,
  );
}

export function createConnectorRoutes(deps: ConnectorDeps) {
  const routes = new Hono<AuthEnv>();
  const now = deps.now ?? Date.now;
  const oauth: OAuthDeps = {
    fetch: deps.fetch,
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
  };
  const urls = () => connectorOAuthUrls(deps.webOrigin, deps.publicOrigin);
  const tokenDeps = {
    client: deps.client,
    socket: deps.socket,
    fetch: deps.fetch,
    ...(deps.hub ? { hub: deps.hub } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
  };
  const toolSync = deps.toolSync ?? createToolSync(tokenDeps);
  /** Primeira sincronização depois de o conector ficar pronto (só com `deps.toolSync`). Nunca lança. */
  const autoSync = (workspaceId: string, connectorId: string) => {
    if (deps.toolSync) void deps.toolSync.request(workspaceId, connectorId).catch(() => {});
  };

  async function deviceFor(c: Context): Promise<DeviceAuth | Response> {
    if (!originAcceptable(c.req.raw.headers, deps.webOrigin)) return fail(c, "forbidden");
    const device = await authenticateDevice(deps.client, readBearer(c.req.header("authorization")) ?? undefined);
    if (!device) return fail(c, "unauthenticated");
    if (Object.values(c.req.param()).some((id) => !UUID.test(id))) return fail(c, "invalid_input");
    return device;
  }

  /** Autenticação, chave de idempotência e corpo de uma mutação. */
  async function begin<T>(
    c: Context,
    decode: (body: unknown) => T,
  ): Promise<Response | { device: DeviceAuth; idem: Idem; body: T }> {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const key = c.req.header("idempotency-key");
    if (!key || !UUID.test(key) || Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const raw = await readBodyLimited(c.req.raw, MAX_BODY_CHARS);
    if (raw === null || (c.req.method === "DELETE" && raw !== "")) return fail(c, "invalid_input");
    let body: T;
    try {
      body = decode(raw ? JSON.parse(raw) : null);
    } catch {
      return fail(c, "invalid_input");
    }
    const idem: Idem = {
      workspaceId: device.workspaceId,
      actorKey: device.deviceId,
      operation: `${c.req.method} ${c.req.path.toLowerCase()}`,
      key,
      bodyHash: hashBody(raw),
    };
    return { device, idem, body };
  }

  function replay(c: Context, prior: Awaited<ReturnType<typeof lookupIdempotency>>): Response | null {
    if (prior.kind === "conflict") return fail(c, "conflict");
    if (prior.kind !== "hit") return null;
    // Credencial de uso único: a repetição não devolve a mesma URL.
    if (prior.response.replayable === false) return fail(c, "conflict");
    return prior.status === 204 ? c.body(null, 204) : c.json(prior.response, prior.status as 200 | 201 | 202);
  }

  /** Repetição já conhecida, checada antes de qualquer chamada a terceiros. */
  async function priorReplay(c: Context, idem: Idem): Promise<Response | null> {
    return replay(c, await lookupIdempotency(deps.client, idem));
  }

  /** Aplica a mudança com auditoria, evento e chave de idempotência na mesma transação. */
  async function commit(
    c: Context,
    device: DeviceAuth,
    idem: Idem,
    apply: (tx: SqlExecutor) => Promise<Outcome>,
  ): Promise<Response> {
    const { workspaceId, deviceId } = device;
    let notify = false;
    let refused: ErrorCode | undefined;
    const response = await deps.client
      .transaction(async (tx) => {
        await lockAuditChain(tx, workspaceId);
        const prior = replay(c, await lookupIdempotency(tx, idem));
        if (prior) return prior;
        const result = await apply(tx);
        if (typeof result === "string") {
          // Sem efeito parcial: o que a mudança já gravou é desfeito junto.
          refused = result;
          throw new Error(result);
        }
        await appendAudit(tx, {
          workspaceId,
          actor: { type: "device", id: deviceId },
          action: result.action,
          target: result.target,
          purpose: result.purpose,
          result: "succeeded",
        });
        if (result.connector) {
          await connectorChanged(tx, result.connector);
          notify = true;
        }
        if (result.tools) {
          await connectorToolsChanged(tx, result.tools);
          notify = true;
        }
        await saveIdempotency(tx, {
          ...idem,
          status: result.status,
          response: result.replayable === false ? { replayable: false } : result.response,
        });
        return result.status === 204 ? c.body(null, 204) : c.json(result.response, result.status as 200 | 201 | 202);
      })
      .catch((error: unknown) => {
        if (refused !== undefined) return fail(c, refused);
        throw error;
      });
    if (notify && refused === undefined) deps.hub?.notify(workspaceId);
    return response;
  }

  /** Grava a falha de uma etapa do OAuth no conector (`error_code`), com auditoria e evento. */
  async function recordFailure(
    workspaceId: string,
    connectorId: string,
    errorCode: string,
    action: string,
    actor: { type: "device" | "system"; id: string } = CONNECTORS_ACTOR,
  ) {
    await deps.client.transaction(async (tx) => {
      await lockAuditChain(tx, workspaceId);
      const row = await getConnectorRow(tx, workspaceId, connectorId, true);
      if (!row) return;
      const updated = row.error_code === errorCode ? row : await updateConnector(tx, row, { errorCode });
      await appendAudit(tx, {
        workspaceId,
        actor,
        action,
        target: `connector:${connectorId}`,
        purpose: "connector",
        result: "failed",
      });
      if (updated !== row) await connectorChanged(tx, updated);
    });
    deps.hub?.notify(workspaceId);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Lista e leitura

  routes.get("/projects/:projectId/connectors", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const projectId = (c.req.param("projectId") ?? "").toLowerCase();
    const queries = c.req.queries();
    if (Object.entries(queries).some(([k, v]) => (k !== "limit" && k !== "after") || v?.length !== 1))
      return fail(c, "invalid_input");
    const limit = parseLimit(c.req.query("limit"));
    if (limit === null) return fail(c, "invalid_input");
    let after: string | undefined;
    const rawAfter = c.req.query("after");
    if (rawAfter !== undefined) {
      if (!/^[A-Za-z0-9_-]{1,160}$/.test(rawAfter)) return fail(c, "invalid_input");
      const [prefix, project, id, ...rest] = Buffer.from(rawAfter, "base64url").toString().split(":");
      if (prefix !== "k1" || project !== projectId || !id || !UUID.test(id) || rest.length)
        return fail(c, "invalid_input");
      after = id.toLowerCase();
    }
    if (!(await projectExists(deps.client, device.workspaceId, projectId, false))) return fail(c, "not_found");
    const page = await listConnectorRows(deps.client, device.workspaceId, projectId, limit, after);
    const last = page.items.at(-1);
    return c.json({
      items: page.items.map(toConnector),
      nextCursor: page.hasMore && last ? Buffer.from(["k1", projectId, last.id].join(":")).toString("base64url") : null,
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Retorno do OAuth (antes de `/connectors/:id`): autenticado só pelo `state`.

  routes.get("/connectors/oauth/callback", async (c) => {
    const state = c.req.query("state");
    if (!state || !STATE_PATTERN.test(state)) return callbackPage(c, 400, "failed");
    const hash = stateHash(state);
    const [found] = await deps.client.query<{ workspace_id: string }>(
      "SELECT workspace_id FROM mcp_oauth_flow WHERE state_hash = $1",
      [hash],
    );
    if (!found) return callbackPage(c, 400, "failed");
    const workspaceId = found.workspace_id;

    type Consumed =
      | "invalid"
      | "expired"
      | "unavailable"
      | {
          flow: { id: string; device_id: string };
          row: ConnectorRow;
          client: OAuthClientRow;
          verifier: string;
          secret: string | null;
        };
    const consumed = await deps.client.transaction(async (tx): Promise<Consumed> => {
      await lockAuditChain(tx, workspaceId);
      const [flow] = await tx.query<{
        id: string;
        connector_id: string;
        oauth_client_id: string;
        verifier_ciphertext: string;
        device_id: string;
        expires_at: Date;
        used_at: Date | null;
      }>(
        `SELECT id, connector_id, oauth_client_id, verifier_ciphertext, device_id, expires_at, used_at
           FROM mcp_oauth_flow WHERE workspace_id = $1 AND state_hash = $2 FOR UPDATE`,
        [workspaceId, hash],
      );
      if (!flow || flow.used_at) return "invalid";
      // Uso único: consumido antes de qualquer outra checagem, mesmo que a troca falhe depois.
      await tx.query("UPDATE mcp_oauth_flow SET used_at = now() WHERE id = $1", [flow.id]);
      const audit = {
        workspaceId,
        actor: { type: "device" as const, id: flow.device_id },
        action: "connector.authorize.callback",
        target: `connector:${flow.connector_id}`,
        purpose: "connector",
      };
      if (flow.expires_at.getTime() <= now()) {
        await appendAudit(tx, { ...audit, result: "denied" });
        return "expired";
      }
      const row = await getConnectorRow(tx, workspaceId, flow.connector_id);
      const client = await getOAuthClient(tx, workspaceId, flow.oauth_client_id);
      if (row?.auth_kind !== "oauth" || row.state === "disabled" || !row.oauth_issuer || !client) {
        await appendAudit(tx, { ...audit, result: "denied" });
        return "invalid";
      }
      let verifier: string;
      try {
        verifier = await deps.socket("open", flow.id, "custom", flow.verifier_ciphertext);
      } catch {
        await appendAudit(tx, { ...audit, result: "failed" });
        return "unavailable";
      }
      const secret = await clientSecretOf(tx, deps.socket, workspaceId, client);
      if (secret === "unavailable") {
        await appendAudit(tx, { ...audit, result: "failed" });
        return "unavailable";
      }
      return { flow: { id: flow.id, device_id: flow.device_id }, row, client, verifier, secret };
    });
    if (consumed === "invalid") return callbackPage(c, 400, "failed");
    if (consumed === "expired") return callbackPage(c, 410, "expired");
    if (consumed === "unavailable") return callbackPage(c, 503, "failed");

    const { row, client, verifier, secret, flow } = consumed;
    const device = { type: "device" as const, id: flow.device_id };
    // O dono recusou (ou o provedor falhou) na tela de consentimento. O texto do provedor não é lido.
    if (c.req.query("error") !== undefined) {
      await recordFailure(workspaceId, row.id, "oauth_denied", "connector.authorize.denied", device);
      return callbackPage(c, 400, "failed");
    }
    // RFC 9207: o emissor que respondeu tem de ser o esperado (defesa contra mistura de servidores).
    const iss = c.req.query("iss");
    if (iss !== undefined && iss.replace(/\/$/, "") !== row.oauth_issuer?.replace(/\/$/, "")) {
      await recordFailure(workspaceId, row.id, "oauth_issuer_mismatch", "connector.authorize.denied", device);
      return callbackPage(c, 400, "failed");
    }
    const code = c.req.query("code");
    if (!code || code.length > MAX_CODE_CHARS) {
      await recordFailure(workspaceId, row.id, "oauth_exchange_failed", "connector.authorize.denied", device);
      return callbackPage(c, 400, "failed");
    }

    let tokens: TokenBundle;
    try {
      const meta = await authServerMetadata(oauth, row.oauth_issuer ?? "");
      const auth = clientAuth({ clientId: client.client_id, tokenAuthMethod: client.token_auth_method }, secret);
      const token = await tokenRequest(
        oauth,
        meta.token_endpoint,
        {
          grant_type: "authorization_code",
          code,
          redirect_uri: client.redirect_uri,
          code_verifier: verifier,
          resource: canonicalResource(row.url),
          ...auth.form,
        },
        auth.headers,
        now(),
      );
      tokens = {
        v: 1,
        accessToken: token.accessToken,
        ...(token.refreshToken !== undefined ? { refreshToken: token.refreshToken } : {}),
        ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
      };
    } catch (error) {
      const failure = error instanceof ConnectorError ? error.code : "unreachable";
      await recordFailure(workspaceId, row.id, ERROR_CODE[failure], "connector.authorize.failed", device);
      return callbackPage(c, failure === "token_refused" ? 400 : 503, "failed");
    }

    const stored = await deps.client.transaction(async (tx) => {
      await lockAuditChain(tx, workspaceId);
      const current = await getConnectorRow(tx, workspaceId, row.id, true);
      if (current?.auth_kind !== "oauth" || current.state === "disabled") return false;
      // Tokens novos, segredo novo: o anterior é revogado.
      if (current.secret_id) await revokeConnectorSecret(tx, workspaceId, current.secret_id);
      const secretId = await sealConnectorSecret(tx, deps.socket, {
        workspaceId,
        projectId: current.project_id,
        name: `mcp:${current.slug}:oauth`,
        type: "oauth",
        value: JSON.stringify(tokens),
      });
      const updated = await updateConnector(tx, current, {
        secretId,
        state: "ok",
        errorCode: null,
        oauthClientId: client.id,
        tokenExpiresAt: tokens.expiresAt !== undefined ? new Date(tokens.expiresAt) : null,
        checked: true,
      });
      await appendAudit(tx, {
        workspaceId,
        actor: device,
        action: "connector.authorized",
        target: `connector:${current.id}`,
        purpose: `client.${client.registration}`,
        result: "succeeded",
      });
      await connectorChanged(tx, updated);
      return true;
    });
    deps.hub?.notify(workspaceId);
    if (stored) autoSync(workspaceId, row.id);
    return stored ? callbackPage(c, 200, "done") : callbackPage(c, 400, "failed");
  });

  routes.get("/connector-presets", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    if (Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    return c.json({ items: CONNECTOR_PRESETS });
  });

  routes.get("/connectors/:id", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    if (Object.keys(c.req.query()).length) return fail(c, "invalid_input");
    const row = await getConnectorRow(deps.client, device.workspaceId, (c.req.param("id") ?? "").toLowerCase());
    return row ? c.json(toConnector(row)) : fail(c, "not_found");
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Criação: sonda a URL (fora da transação) e grava o conector com o próximo passo.

  routes.post("/projects/:projectId/connectors", async (c) => {
    const started = await begin<ConnectorCreateRequest>(c, decodeConnectorCreateRequest);
    if (started instanceof Response) return started;
    const { device, idem, body } = started;
    const { workspaceId } = device;
    const projectId = (c.req.param("projectId") ?? "").toLowerCase();
    const name = body.name.trim();
    const url = normalizeServerUrl(body.url);
    const slug = slugify(name);
    if (!url || !slug) return fail(c, "invalid_input");
    const prior = await priorReplay(c, idem);
    if (prior) return prior;
    if (!(await projectExists(deps.client, workspaceId, projectId, true))) return fail(c, "not_found");
    if (await slugTaken(deps.client, workspaceId, projectId, slug)) return fail(c, "conflict");

    let probe: Awaited<ReturnType<typeof probeMcpServer>>;
    try {
      probe = await probeMcpServer(oauth, url);
    } catch (error) {
      return fail(c, error instanceof ConnectorError && error.code === "blocked" ? "invalid_input" : "unavailable");
    }
    const authKind: Connector["authKind"] =
      probe.kind === "open" ? "none" : probe.kind === "oauth" ? "oauth" : "api_key";
    const next = probe.kind === "open" ? "ready" : probe.kind === "oauth" ? "authorize" : "api_key";

    let created: string | undefined;
    const response = await commit(c, device, idem, async (tx) => {
      if (!(await projectExists(tx, workspaceId, projectId, true))) return "not_found";
      if (await slugTaken(tx, workspaceId, projectId, slug)) return "conflict";
      const row = await insertConnector(tx, {
        workspaceId,
        projectId,
        name,
        slug,
        url,
        authKind,
        state: authKind === "none" ? "ok" : "pending_auth",
        oauthIssuer: probe.kind === "oauth" ? probe.issuer : null,
        oauthScope: probe.kind === "oauth" && probe.scopes.length > 0 ? probe.scopes.join(" ").slice(0, 2048) : null,
      });
      if (row.state === "ok") created = row.id;
      return {
        status: 201,
        response: { connector: toConnector(row), next },
        action: "connector.created",
        target: `connector:${row.id}`,
        purpose: `auth.${authKind}`,
        connector: row,
      };
    });
    if (created && response.status === 201) autoSync(workspaceId, created);
    return response;
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Edição, desligamento e remoção

  routes.patch("/connectors/:id", async (c) => {
    const started = await begin<ConnectorPatchRequest>(c, decodeConnectorPatchRequest);
    if (started instanceof Response) return started;
    const { device, idem, body } = started;
    if (body.name === undefined && body.enabled === undefined) return fail(c, "invalid_input");
    const id = (c.req.param("id") ?? "").toLowerCase();
    return commit(c, device, idem, async (tx) => {
      const row = await getConnectorRow(tx, device.workspaceId, id, true);
      if (!row) return "not_found";
      if (row.version !== body.version) return "conflict";
      let state: ConnectorState = row.state;
      if (body.enabled === false) state = "disabled";
      else if (body.enabled === true && row.state === "disabled")
        state = row.auth_kind === "none" || row.secret_id ? "ok" : "pending_auth";
      if (state === "disabled") await closeFlows(tx, device.workspaceId, id);
      const updated = await updateConnector(tx, row, {
        ...(body.name !== undefined ? { name: body.name.trim() } : {}),
        state,
      });
      return {
        status: 200,
        response: toConnector(updated),
        action:
          state !== row.state
            ? state === "disabled"
              ? "connector.disabled"
              : "connector.enabled"
            : "connector.updated",
        target: `connector:${id}`,
        purpose: "connector",
        connector: updated,
      };
    });
  });

  routes.delete("/connectors/:id", async (c) => {
    const started = await begin<null>(c, (raw) => {
      if (raw !== null) throw new Error("invalid_input");
      return null;
    });
    if (started instanceof Response) return started;
    const { device, idem } = started;
    const id = (c.req.param("id") ?? "").toLowerCase();
    return commit(c, device, idem, async (tx) => {
      const row = await getConnectorRow(tx, device.workspaceId, id, true);
      if (!row) return "not_found";
      await closeFlows(tx, device.workspaceId, id);
      // Tokens OAuth foram criados pelo servidor: são revogados. A chave de API é do dono e continua no Vault.
      const ownsSecret = row.auth_kind === "oauth" && row.secret_id !== null;
      if (ownsSecret && row.secret_id) await revokeConnectorSecret(tx, device.workspaceId, row.secret_id);
      const updated = await updateConnector(tx, row, {
        removed: true,
        state: "disabled",
        ...(ownsSecret ? { secretId: null } : {}),
      });
      return {
        status: 204,
        response: {},
        action: "connector.removed",
        target: `connector:${id}`,
        purpose: "connector",
        connector: updated,
      };
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Autorização OAuth: metadados, cliente (CIMD, DCR ou do dono), PKCE e `state` de uso único.

  routes.post("/connectors/:id/authorize", async (c) => {
    const started = await begin<null>(c, (raw) => {
      if (raw !== null && !(typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length === 0))
        throw new Error("invalid_input");
      return null;
    });
    if (started instanceof Response) return started;
    const { device, idem } = started;
    const { workspaceId } = device;
    const id = (c.req.param("id") ?? "").toLowerCase();
    const prior = await priorReplay(c, idem);
    if (prior) return prior;
    const row = await getConnectorRow(deps.client, workspaceId, id);
    if (!row) return fail(c, "not_found");
    if (row.auth_kind !== "oauth" || row.state === "disabled" || !row.oauth_issuer) return fail(c, "conflict");
    const endpoints = urls();
    if (!endpoints) return fail(c, "unavailable");
    const issuer = row.oauth_issuer;
    const actor = { type: "device" as const, id: device.deviceId };

    let meta: AuthServerMetadata;
    let plan: { kind: "existing" } | { kind: "cimd"; clientId: string } | { kind: "dcr"; client: RegisteredClient };
    let requested: string | null;
    try {
      meta = await authServerMetadata(oauth, issuer);
      requested = oauthScope(meta, row.oauth_scope ? row.oauth_scope.split(" ") : []);
      if (await findOAuthClient(deps.client, workspaceId, issuer, endpoints.redirectUri)) {
        plan = { kind: "existing" };
      } else {
        const cimd = cimdClientId(meta, endpoints.cimdUrl);
        plan = cimd
          ? { kind: "cimd", clientId: cimd }
          : {
              kind: "dcr",
              client: await registerClient(oauth, meta, { redirectUri: endpoints.redirectUri, scope: requested }),
            };
      }
    } catch (error) {
      const failure = error instanceof ConnectorError ? error.code : "unreachable";
      await recordFailure(workspaceId, id, ERROR_CODE[failure], "connector.authorize.failed", actor);
      return fail(c, failure === "manual_client_required" ? "conflict" : "unavailable");
    }
    const flowId = crypto.randomUUID();
    const { state, hash } = newState();
    const { verifier, challenge } = pkcePair();
    const expiresAt = new Date(now() + CONNECTOR_AUTHORIZE_TTL_MS);

    return commit(c, device, idem, async (tx) => {
      const current = await getConnectorRow(tx, workspaceId, id, true);
      if (!current) return "not_found";
      if (current.auth_kind !== "oauth" || current.state === "disabled" || current.oauth_issuer !== issuer)
        return "conflict";
      let client = await findOAuthClient(tx, workspaceId, issuer, endpoints.redirectUri);
      if (!client && plan.kind === "cimd") {
        client = await upsertOAuthClient(tx, {
          workspaceId,
          issuer,
          redirectUri: endpoints.redirectUri,
          clientId: plan.clientId,
          clientSecretId: null,
          registration: "cimd",
          tokenAuthMethod: "none",
        });
      } else if (!client && plan.kind === "dcr") {
        const registered = plan.client;
        const clientSecretId = registered.clientSecret
          ? await sealConnectorSecret(tx, deps.socket, {
              workspaceId,
              projectId: null,
              name: "mcp:oauth-client",
              type: "custom",
              value: JSON.stringify({
                client_id: registered.clientId,
                client_secret: registered.clientSecret,
                token_endpoint_auth_method: registered.tokenAuthMethod,
              }),
            })
          : null;
        client = await upsertOAuthClient(tx, {
          workspaceId,
          issuer,
          redirectUri: endpoints.redirectUri,
          clientId: registered.clientId,
          clientSecretId,
          registration: "dcr",
          tokenAuthMethod: registered.tokenAuthMethod,
        });
      }
      if (!client) return "conflict";
      let verifierCiphertext: string;
      try {
        verifierCiphertext = await deps.socket("seal", flowId, "custom", verifier);
      } catch {
        return "unavailable";
      }
      // Uma autorização por vez: as anteriores deixam de valer.
      await closeFlows(tx, workspaceId, id);
      await tx.query(
        `INSERT INTO mcp_oauth_flow
           (id, workspace_id, connector_id, oauth_client_id, state_hash, verifier_ciphertext, device_id, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [flowId, workspaceId, id, client.id, hash, verifierCiphertext, device.deviceId, expiresAt],
      );
      const updated = current.error_code ? await updateConnector(tx, current, { errorCode: null }) : undefined;
      return {
        status: 200,
        response: {
          authorizeUrl: authorizeUrl(meta, {
            clientId: client.client_id,
            redirectUri: client.redirect_uri,
            state,
            challenge,
            resource: canonicalResource(current.url),
            scope: requested,
          }),
          expiresAt: expiresAt.toISOString(),
        },
        action: "connector.authorize.started",
        target: `connector:${id}`,
        purpose: `client.${client.registration}`,
        replayable: false,
        ...(updated ? { connector: updated } : {}),
      };
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Chave de API (ou cliente OAuth informado pelo dono) guardada no Vault com a finalidade `connector`.

  routes.post("/connectors/:id/api-key", async (c) => {
    const started = await begin<ConnectorApiKeyRequest>(c, decodeConnectorApiKeyRequest);
    if (started instanceof Response) return started;
    const { device, idem, body } = started;
    const { workspaceId } = device;
    const id = (c.req.param("id") ?? "").toLowerCase();
    const secretId = body.secretId.toLowerCase();
    const endpoints = urls();
    let ready = false;
    const response = await commit(c, device, idem, async (tx) => {
      const row = await getConnectorRow(tx, workspaceId, id, true);
      if (!row) return "not_found";
      if (row.version !== body.version) return "conflict";
      if (row.auth_kind === "none") return "conflict";
      // Segredo de finalidade `connector` com concessão ao projeto do conector. O valor só é aberto para o cliente
      // OAuth informado pelo dono; a chave de API fica selada até o executor usá-la.
      const [usable] = await tx.query(
        `SELECT 1 FROM vault_secret s
          WHERE s.workspace_id = $1 AND s.id = $2 AND s.purpose = 'connector' AND s.revoked_at IS NULL
            AND EXISTS (SELECT 1 FROM vault_grant g WHERE g.workspace_id = s.workspace_id AND g.secret_id = s.id
                          AND g.purpose = 'connector' AND g.project_id = $3)`,
        [workspaceId, secretId, row.project_id],
      );
      if (!usable) return "invalid_input";
      if (row.auth_kind === "api_key") {
        const updated = await updateConnector(tx, row, {
          secretId,
          state: row.state === "disabled" ? "disabled" : "ok",
          errorCode: null,
          checked: true,
        });
        ready = updated.state === "ok";
        return {
          status: 200,
          response: toConnector(updated),
          action: "connector.api_key.set",
          target: `connector:${id}`,
          purpose: "connector",
          connector: updated,
        };
      }
      if (!row.oauth_issuer || !endpoints) return "conflict";
      const opened = await openConnectorSecret(tx, deps.socket, { workspaceId, secretId, projectId: row.project_id });
      if (opened === "unavailable") return "unavailable";
      if (opened === "not_found") return "invalid_input";
      const credentials = parseClientCredentials(opened.value);
      if (!credentials) return "invalid_input";
      const client = await upsertOAuthClient(tx, {
        workspaceId,
        issuer: row.oauth_issuer,
        redirectUri: endpoints.redirectUri,
        clientId: credentials.clientId,
        clientSecretId: credentials.clientSecret ? secretId : null,
        registration: "manual",
        tokenAuthMethod: credentials.tokenAuthMethod,
      });
      const updated = await updateConnector(tx, row, { oauthClientId: client.id, errorCode: null });
      return {
        status: 200,
        response: toConnector(updated),
        action: "connector.oauth_client.set",
        target: `connector:${id}`,
        purpose: "client.manual",
        connector: updated,
      };
    });
    if (ready && response.status === 200) autoSync(workspaceId, id);
    return response;
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Ferramentas ([4.1.3]): sincronização, lista e decisão do dono por ferramenta.

  routes.post("/connectors/:id/sync", async (c) => {
    const started = await begin<null>(c, (raw) => {
      if (raw !== null && !(typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length === 0))
        throw new Error("invalid_input");
      return null;
    });
    if (started instanceof Response) return started;
    const { device, idem } = started;
    const id = (c.req.param("id") ?? "").toLowerCase();
    let accepted = false;
    const response = await commit(c, device, idem, async (tx) => {
      const row = await getConnectorRow(tx, device.workspaceId, id, true);
      if (!row) return "not_found";
      // Só conector pronto: sem autorização, expirado ou desligado não fala com o servidor.
      if (row.state !== "ok" && row.state !== "error") return "conflict";
      accepted = true;
      return {
        status: 202,
        response: toConnector(row),
        action: "connector.tools.sync_requested",
        target: `connector:${id}`,
        purpose: "connector",
      };
    });
    if (accepted && response.status === 202)
      void toolSync.request(device.workspaceId, id, { type: "device", id: device.deviceId }).catch(() => {});
    return response;
  });

  routes.get("/connectors/:id/tools", async (c) => {
    const device = await deviceFor(c);
    if (device instanceof Response) return device;
    const connectorId = (c.req.param("id") ?? "").toLowerCase();
    const queries = c.req.queries();
    if (Object.entries(queries).some(([k, v]) => (k !== "limit" && k !== "after") || v?.length !== 1))
      return fail(c, "invalid_input");
    const limit = parseLimit(c.req.query("limit"));
    if (limit === null) return fail(c, "invalid_input");
    let after: string | undefined;
    const rawAfter = c.req.query("after");
    if (rawAfter !== undefined) {
      if (!/^[A-Za-z0-9_-]{1,160}$/.test(rawAfter)) return fail(c, "invalid_input");
      const [prefix, owner, toolId, ...rest] = Buffer.from(rawAfter, "base64url").toString().split(":");
      if (prefix !== "t1" || owner !== connectorId || !toolId || !UUID.test(toolId) || rest.length)
        return fail(c, "invalid_input");
      after = toolId.toLowerCase();
    }
    if (!(await getConnectorRow(deps.client, device.workspaceId, connectorId))) return fail(c, "not_found");
    const page = await listToolRows(deps.client, device.workspaceId, connectorId, limit, after);
    const last = page.items.at(-1);
    return c.json({
      items: page.items.map(toConnectorTool),
      nextCursor:
        page.hasMore && last ? Buffer.from(["t1", connectorId, last.id].join(":")).toString("base64url") : null,
    });
  });

  routes.patch("/connectors/:id/tools/:toolId", async (c) => {
    const started = await begin<ConnectorToolPatchRequest>(c, decodeConnectorToolPatchRequest);
    if (started instanceof Response) return started;
    const { device, idem, body } = started;
    const connectorId = (c.req.param("id") ?? "").toLowerCase();
    const toolId = (c.req.param("toolId") ?? "").toLowerCase();
    return commit(c, device, idem, async (tx) => {
      const connector = await getConnectorRow(tx, device.workspaceId, connectorId, true);
      if (!connector) return "not_found";
      const row = await getToolRow(tx, device.workspaceId, connectorId, toolId, true);
      if (!row) return "not_found";
      if (row.version !== body.version) return "conflict";
      const updated = await setToolDecision(tx, row, device.workspaceId, body.decision);
      return {
        status: 200,
        response: toConnectorTool(updated),
        action: "mcp.tool.decision",
        target: `mcp_tool:${toolId}`,
        purpose: `decision.${body.decision}`,
        tools: connector,
      };
    });
  });

  return routes;
}
