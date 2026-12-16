/**
 * Endereços do OAuth dos conectores e o documento CIMD (spec M4-01 §Contrato; issue #283).
 *
 * - O retorno do OAuth fica no ingresso privado (tailnet, `BOTS_WEB_ORIGIN`): só o navegador do dono chega lá.
 * - O documento CIMD (Client ID Metadata Document) fica no ingresso público (Funnel, `BOTS_PUBLIC_ORIGIN`), porque o
 *   servidor de autorização precisa buscá-lo. O `client_id` é a própria URL do documento.
 * - Sem `BOTS_PUBLIC_ORIGIN`, a origem pública é a mesma máquina na porta do Funnel de webhooks (8443, ver
 *   `deploy/ingress/ingress.sh`). Sem origem web, não há OAuth: o retorno não teria para onde voltar.
 */
import {
  CONNECTOR_CIMD_PATH,
  CONNECTOR_OAUTH_CALLBACK_PATH,
} from "../../../../packages/contracts/src/bots/connectors.ts";
import { OAUTH_CLIENT_NAME } from "./oauth.ts";

/** Porta do Funnel de webhooks (`FUNNEL_PORT` em `deploy/ingress/ingress.sh`). */
export const FUNNEL_PORT = 8443;

export interface OAuthUrls {
  /** Retorno do OAuth na tailnet. */
  redirectUri: string;
  /** `client_id` CIMD (URL pública do documento). Ausente quando não há origem pública. */
  cimdUrl?: string;
}

/** Endereços do OAuth a partir das origens configuradas. `null` sem origem web. */
export function connectorOAuthUrls(webOrigin: string | undefined, publicOrigin?: string): OAuthUrls | null {
  if (!webOrigin) return null;
  const web = new URL(webOrigin);
  if (web.protocol !== "https:") return null;
  const redirectUri = `${web.origin}${CONNECTOR_OAUTH_CALLBACK_PATH}`;
  let cimdOrigin: string | undefined;
  if (publicOrigin) {
    const pub = new URL(publicOrigin);
    if (pub.protocol === "https:") cimdOrigin = pub.origin;
  } else {
    cimdOrigin = `https://${web.hostname}:${FUNNEL_PORT}`;
  }
  return { redirectUri, ...(cimdOrigin ? { cimdUrl: `${cimdOrigin}${CONNECTOR_CIMD_PATH}` } : {}) };
}

/** Documento CIMD servido no ingresso público. Cliente público com PKCE, sem segredo. */
export function cimdDocument(urls: OAuthUrls | null): Record<string, unknown> | null {
  if (!urls?.cimdUrl) return null;
  return {
    client_id: urls.cimdUrl,
    client_name: OAUTH_CLIENT_NAME,
    redirect_uris: [urls.redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}
