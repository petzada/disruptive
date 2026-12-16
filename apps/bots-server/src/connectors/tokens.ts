/**
 * Credencial de um conector para o próprio servidor (spec M4-01 §Regras de segurança 1 e 7; issue #283).
 *
 * Usada só pelo executor MCP do servidor ([4.1.3]). O token vem do Vault sob a mesma transação da auditoria e é
 * renovado pelo refresh token quando está perto de vencer (ou quando o servidor MCP recusa o atual). Sem refresh
 * válido, o conector vai para `expired` e a tela pede "Reautorizar". Falha fechada: Vault fora, conector desligado,
 * expirado ou com erro devolvem um código, nunca um token velho nem texto do provedor.
 */
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import type { RealtimeHub } from "../events/hub.ts";
import type { VaultSocket } from "../vault/client.ts";
import {
  authServerMetadata,
  ConnectorError,
  canonicalResource,
  clientAuth,
  type OAuthDeps,
  tokenRequest,
} from "./oauth.ts";
import {
  CONNECTORS_ACTOR,
  clientSecretOf,
  connectorChanged,
  getConnectorRow,
  getOAuthClient,
  openConnectorSecret,
  parseTokenBundle,
  rotateConnectorSecret,
  type TokenBundle,
  updateConnector,
} from "./store.ts";

/** Renova antes de vencer: um token que vence em menos que isso já é tratado como vencido. */
export const REFRESH_MARGIN_MS = 60_000;

export interface TokenDeps extends OAuthDeps {
  client: SqlClient;
  socket: VaultSocket;
  hub?: RealtimeHub;
  now?: () => number;
}

export type ConnectorCredential =
  | { ok: true; authorization: string | null }
  | { ok: false; code: "not_found" | "disabled" | "pending_auth" | "expired" | "unavailable" };

/**
 * Cabeçalho `Authorization` para chamar o servidor MCP do conector (`null` sem autenticação). `forceRefresh`: o
 * servidor recusou o token atual, então renova mesmo dentro da validade.
 */
export async function connectorCredential(
  deps: TokenDeps,
  workspaceId: string,
  connectorId: string,
  options: { forceRefresh?: boolean } = {},
): Promise<ConnectorCredential> {
  const now = deps.now ?? Date.now;
  let read: { bundle: TokenBundle; version: number } | ConnectorCredential;
  try {
    read = await deps.client.transaction(async (tx) => {
      const row = await getConnectorRow(tx, workspaceId, connectorId);
      if (!row) return { ok: false, code: "not_found" } as const;
      if (row.state === "disabled") return { ok: false, code: "disabled" } as const;
      if (row.state === "expired" || row.state === "error") return { ok: false, code: "expired" } as const;
      if (row.auth_kind === "none") return { ok: true, authorization: null } as const;
      if (!row.secret_id) return { ok: false, code: "pending_auth" } as const;
      const opened = await openConnectorSecret(tx, deps.socket, {
        workspaceId,
        secretId: row.secret_id,
        projectId: row.project_id,
      });
      if (opened === "not_found") return { ok: false, code: "pending_auth" } as const;
      if (opened === "unavailable") return { ok: false, code: "unavailable" } as const;
      if (row.auth_kind === "api_key") return { ok: true, authorization: `Bearer ${opened.value}` } as const;
      const bundle = parseTokenBundle(opened.value);
      if (!bundle) return { ok: false, code: "unavailable" } as const;
      return { bundle, version: opened.version };
    });
  } catch {
    return { ok: false, code: "unavailable" };
  }
  if ("ok" in read) return read;
  const due = read.bundle.expiresAt !== undefined && read.bundle.expiresAt - now() < REFRESH_MARGIN_MS;
  if (!due && !options.forceRefresh) return { ok: true, authorization: `Bearer ${read.bundle.accessToken}` };
  return refreshConnectorToken(deps, workspaceId, connectorId, read);
}

/** Renova os tokens pelo refresh token. Sem refresh ou com recusa do servidor, o conector vai para `expired`. */
async function refreshConnectorToken(
  deps: TokenDeps,
  workspaceId: string,
  connectorId: string,
  current: { bundle: TokenBundle; version: number },
): Promise<ConnectorCredential> {
  const now = deps.now ?? Date.now;
  const refreshToken = current.bundle.refreshToken;
  let outcome: { bundle: TokenBundle } | "refused" | "unavailable";
  if (!refreshToken) {
    outcome = "refused";
  } else {
    try {
      const prepared = await deps.client.transaction(async (tx) => {
        const row = await getConnectorRow(tx, workspaceId, connectorId);
        if (!row?.oauth_client_id || !row.oauth_issuer) return null;
        const client = await getOAuthClient(tx, workspaceId, row.oauth_client_id);
        if (!client) return null;
        const secret = await clientSecretOf(tx, deps.socket, workspaceId, client);
        if (secret === "unavailable") return "unavailable" as const;
        return { row, client, secret };
      });
      if (prepared === "unavailable") {
        outcome = "unavailable";
      } else if (!prepared) {
        outcome = "refused";
      } else {
        const meta = await authServerMetadata(deps, prepared.row.oauth_issuer ?? "");
        const auth = clientAuth(
          { clientId: prepared.client.client_id, tokenAuthMethod: prepared.client.token_auth_method },
          prepared.secret,
        );
        const token = await tokenRequest(
          deps,
          meta.token_endpoint,
          {
            grant_type: "refresh_token",
            refresh_token: refreshToken,
            resource: canonicalResource(prepared.row.url),
            ...auth.form,
          },
          auth.headers,
          now(),
        );
        outcome = {
          bundle: {
            v: 1,
            accessToken: token.accessToken,
            // Sem refresh novo na resposta, o anterior continua valendo (RFC 6749 §6).
            refreshToken: token.refreshToken ?? refreshToken,
            ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
          },
        };
      }
    } catch (error) {
      outcome = error instanceof ConnectorError && error.code === "token_refused" ? "refused" : "unavailable";
    }
  }
  if (outcome === "unavailable") return { ok: false, code: "unavailable" };
  try {
    const result = await deps.client.transaction(async (tx): Promise<ConnectorCredential> => {
      await lockAuditChain(tx, workspaceId);
      const row = await getConnectorRow(tx, workspaceId, connectorId, true);
      if (!row?.secret_id) return { ok: false, code: "not_found" };
      if (outcome === "refused") {
        if (row.state === "expired") return { ok: false, code: "expired" };
        const updated = await updateConnector(tx, row, { state: "expired", errorCode: "token_refresh_failed" });
        await appendAudit(tx, {
          workspaceId,
          actor: CONNECTORS_ACTOR,
          action: "connector.token.expired",
          target: `connector:${row.id}`,
          purpose: "connector",
          result: "failed",
        });
        await connectorChanged(tx, updated);
        return { ok: false, code: "expired" };
      }
      const version = await rotateConnectorSecret(tx, deps.socket, {
        workspaceId,
        secretId: row.secret_id,
        version: current.version,
        value: JSON.stringify(outcome.bundle),
      });
      // Outro processo renovou antes: o token dele vale, e este é descartado.
      if (version === null) return { ok: false, code: "unavailable" };
      // A validade do token não aparece no contrato: não soma versão nem dispara evento.
      await tx.query("UPDATE mcp_connector SET token_expires_at = $3 WHERE workspace_id = $1 AND id = $2", [
        workspaceId,
        row.id,
        outcome.bundle.expiresAt !== undefined ? new Date(outcome.bundle.expiresAt) : null,
      ]);
      await appendAudit(tx, {
        workspaceId,
        actor: CONNECTORS_ACTOR,
        action: "connector.token.refreshed",
        target: `connector:${row.id}`,
        purpose: "connector",
        result: "succeeded",
      });
      return { ok: true, authorization: `Bearer ${outcome.bundle.accessToken}` };
    });
    if (!result.ok && result.code === "expired") deps.hub?.notify(workspaceId);
    return result;
  } catch {
    return { ok: false, code: "unavailable" };
  }
}
