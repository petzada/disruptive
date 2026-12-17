/**
 * Conectores MCP no cliente (spec M4-01 [4.1.4], docs/contracts/bots-rpc.md §M4 · Base de ferramentas e conectores
 * MCP): as rotas que a tela de Conectores usa e as regras puras da tela (estado mostrado, URL aceita, código de erro
 * traduzido e quem usa cada conector).
 *
 * Nomes, descrições, esquemas e dicas das ferramentas vêm do servidor MCP: conteúdo externo, sempre mostrado como
 * texto, nunca como HTML. Nenhuma rota devolve token; a chave de API (ou o cliente OAuth do dono) vai direto para
 * o Vault com a finalidade `connector` e nunca volta.
 */
import {
  CONNECTOR_NAME_MAX,
  CONNECTOR_URL_MAX,
  type Connector,
  type ConnectorChanged,
  type ConnectorCreated,
  type ConnectorPreset,
  type ConnectorState,
  type ConnectorTool,
  type ConnectorToolDecision,
  decodeConnector,
  decodeConnectorApiKeyRequest,
  decodeConnectorAuthorizeResponse,
  decodeConnectorCreated,
  decodeConnectorCreateRequest,
  decodeConnectorList,
  decodeConnectorPatchRequest,
  decodeConnectorPresetList,
  decodeConnectorTool,
  decodeConnectorToolList,
  decodeConnectorToolPatchRequest,
} from "@disruptive/contracts";
import type { BotsCommandError } from "@disruptive/desktop";

import type { BotsApiRequest } from "./native.ts";

export type {
  Connector,
  ConnectorChanged,
  ConnectorCreated,
  ConnectorPreset,
  ConnectorState,
  ConnectorTool,
  ConnectorToolDecision,
};

type Call = <T>(request: BotsApiRequest, decode: (raw: unknown) => T) => Promise<T>;

/** Tamanho da página de ferramentas: cada uma pode trazer até 32 KB de esquema (o proxy aceita 4 MB). */
export const TOOLS_PAGE_LIMIT = 25;

/** Páginas seguidas, com guarda contra cursor repetido ou fora do alfabeto base64url (o proxy recusa `%`). */
async function allPages<T>(
  call: Call,
  path: string,
  decode: (raw: unknown) => { readonly items: readonly T[]; readonly nextCursor: string | null },
): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const suffix: string = cursor === null ? "" : `${path.includes("?") ? "&" : "?"}after=${cursor}`;
    const page = await call({ method: "GET", path: path + suffix }, decode);
    items.push(...page.items);
    cursor = page.nextCursor;
    if (cursor !== null && (seen.has(cursor) || !/^[A-Za-z0-9_-]{1,256}$/.test(cursor))) throw new Error("cursor");
    if (cursor !== null) seen.add(cursor);
  } while (cursor !== null);
  return items;
}

const decodeSecretId = (raw: unknown): string => {
  const id = (raw as { id?: unknown } | null)?.id;
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error("protocol");
  return id;
};

export function connectorApi(call: Call, key: () => string) {
  const id = (value: string) => encodeURIComponent(value);
  return {
    list: (projectId: string) => allPages(call, `/projects/${id(projectId)}/connectors?limit=100`, decodeConnectorList),
    get: (connectorId: string) => call({ method: "GET", path: `/connectors/${id(connectorId)}` }, decodeConnector),
    presets: async () => (await call({ method: "GET", path: "/connector-presets" }, decodeConnectorPresetList)).items,
    create: (projectId: string, input: { readonly name: string; readonly url: string }, idempotencyKey = key()) =>
      call(
        {
          method: "POST",
          path: `/projects/${id(projectId)}/connectors`,
          body: decodeConnectorCreateRequest({ name: input.name.trim(), url: input.url.trim() }),
          idempotencyKey,
        },
        decodeConnectorCreated,
      ),
    patch: (
      connector: Pick<Connector, "id" | "version">,
      change: { readonly name?: string; readonly enabled?: boolean },
      idempotencyKey = key(),
    ) =>
      call(
        {
          method: "PATCH",
          path: `/connectors/${id(connector.id)}`,
          body: decodeConnectorPatchRequest({ version: connector.version, ...change }),
          idempotencyKey,
        },
        decodeConnector,
      ),
    remove: (connectorId: string, idempotencyKey = key()) =>
      call({ method: "DELETE", path: `/connectors/${id(connectorId)}`, idempotencyKey }, () => undefined),
    /** A URL com o `state` é de uso único: cada chamada leva uma chave nova e invalida a anterior. */
    authorize: (connectorId: string, idempotencyKey = key()) =>
      call(
        { method: "POST", path: `/connectors/${id(connectorId)}/authorize`, body: {}, idempotencyKey },
        decodeConnectorAuthorizeResponse,
      ),
    sync: (connectorId: string, idempotencyKey = key()) =>
      call({ method: "POST", path: `/connectors/${id(connectorId)}/sync`, body: {}, idempotencyKey }, decodeConnector),
    tools: (connectorId: string) =>
      allPages(call, `/connectors/${id(connectorId)}/tools?limit=${TOOLS_PAGE_LIMIT}`, decodeConnectorToolList),
    decide: (connectorId: string, tool: Pick<ConnectorTool, "id" | "version">, decision: ConnectorToolDecision) =>
      call(
        {
          method: "PATCH",
          path: `/connectors/${id(connectorId)}/tools/${id(tool.id)}`,
          body: decodeConnectorToolPatchRequest({ version: tool.version, decision }),
          idempotencyKey: key(),
        },
        decodeConnectorTool,
      ),
    /**
     * Guarda a chave de API (ou o cliente OAuth do dono, em JSON) no Vault com a finalidade `connector`, concedida só
     * ao projeto do conector, e liga o segredo ao conector. O valor sai daqui direto para o servidor e nunca volta.
     */
    attachSecret: async (connector: Pick<Connector, "id" | "version" | "projectId">, name: string, value: string) => {
      const secretId = await call(
        {
          method: "POST",
          path: "/secrets",
          body: {
            name: name.trim().slice(0, 120),
            type: "api_key",
            purpose: "connector",
            access: { botIds: [], projectIds: [connector.projectId], allBots: false, ade: false },
            value,
          },
          idempotencyKey: key(),
        },
        decodeSecretId,
      );
      return call(
        {
          method: "POST",
          path: `/connectors/${id(connector.id)}/api-key`,
          body: decodeConnectorApiKeyRequest({ secretId, version: connector.version }),
          idempotencyKey: key(),
        },
        decodeConnector,
      );
    },
  };
}

export type ConnectorApi = ReturnType<typeof connectorApi>;

// ---------------------------------------------------------------------------------------------------------------
// Regras puras da tela

/** O estado mostrado na tela 16: `pending_auth` é "conectando", `disabled` é "desligado". */
export type ConnectorView = "connecting" | "ok" | "expired" | "error" | "disabled";

export function connectorView(state: ConnectorState): ConnectorView {
  switch (state) {
    case "pending_auth":
      return "connecting";
    case "ok":
      return "ok";
    case "expired":
      return "expired";
    case "error":
      return "error";
    case "disabled":
      return "disabled";
  }
}

/** Conector OAuth que precisa de alguém entrar no navegador: vencido, ou esperando a primeira autorização. */
export function needsAuthorization(connector: Pick<Connector, "authKind" | "state">): boolean {
  return connector.authKind === "oauth" && (connector.state === "expired" || connector.state === "pending_auth");
}

/** Conector que aceita "Sincronizar" (o servidor responde 409 fora de `ok` e `error`). */
export function canSync(connector: Pick<Connector, "state">): boolean {
  return connector.state === "ok" || connector.state === "error";
}

/** Códigos de erro que a tela sabe explicar (`errorCode` do conector, lista fechada do contrato). */
export const CONNECTOR_ERROR_CODES = [
  "manual_client_required",
  "oauth_discovery",
  "oauth_issuer_mismatch",
  "oauth_endpoint_blocked",
  "pkce_unsupported",
  "oauth_registration_failed",
  "oauth_denied",
  "oauth_exchange_failed",
  "token_refresh_failed",
  "unreachable",
  "mcp_protocol",
  "mcp_unauthorized",
] as const;
export type ConnectorErrorCode = (typeof CONNECTOR_ERROR_CODES)[number];

/** O código conhecido, ou `unknown`: um código fora da lista nunca aparece cru na tela. */
export function connectorErrorCode(code: string | undefined): ConnectorErrorCode | "unknown" | undefined {
  if (code === undefined) return undefined;
  return (CONNECTOR_ERROR_CODES as readonly string[]).includes(code) ? (code as ConnectorErrorCode) : "unknown";
}

/**
 * A URL que a folha "Adicionar" aceita: `https://` com host, sem credenciais nem fragmento, até 2048 caracteres.
 * `undefined` quando não serve. O servidor ainda confere se o destino é público.
 */
export function normalizeConnectorUrl(raw: string): string | undefined {
  const value = raw.trim();
  if (value === "" || value.length > CONNECTOR_URL_MAX) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.hostname === "" || url.username !== "" || url.password !== "") return undefined;
  if (url.hash !== "") return undefined;
  return url.toString();
}

/** Nome sugerido a partir da URL: o domínio sem `www.`, `mcp.` nem `api.` (o dono pode trocar). */
export function suggestConnectorName(raw: string): string {
  const url = normalizeConnectorUrl(raw);
  if (url === undefined) return "";
  const host = new URL(url).hostname.replace(/^(www|mcp|api)\./, "");
  const first = host.split(".")[0] ?? host;
  const name = first === "" ? host : first.charAt(0).toUpperCase() + first.slice(1);
  return name.slice(0, CONNECTOR_NAME_MAX);
}

/** O nome que o servidor aceita: 1 a 60 caracteres sem controles, depois do `trim`. */
export function validConnectorName(name: string): boolean {
  const trimmed = name.trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: recusa caracteres de controle no nome.
  return trimmed.length >= 1 && trimmed.length <= CONNECTOR_NAME_MAX && !/[\u0000-\u001f\u007f]/.test(name);
}

/** Só abre no navegador uma URL de autorização `https://` (a do servidor de autorização do MCP). */
export function safeAuthorizeUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname !== "" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Dicas do servidor MCP que a tela sabe mostrar (só como sugestão; nunca mudam a decisão). */
export function toolHints(hints: Readonly<Record<string, unknown>>): Array<"readOnly" | "destructive" | "openWorld"> {
  const out: Array<"readOnly" | "destructive" | "openWorld"> = [];
  if (hints.readOnlyHint === true) out.push("readOnly");
  if (hints.destructiveHint === true) out.push("destructive");
  if (hints.openWorldHint === true) out.push("openWorld");
  return out;
}

/** Conectores em ordem: os que pedem atenção primeiro (vencido, erro, conectando), depois por nome. */
export function sortConnectors(items: readonly Connector[]): Connector[] {
  const weight: Record<ConnectorView, number> = { expired: 0, error: 1, connecting: 2, ok: 3, disabled: 4 };
  const collator = new Intl.Collator(undefined, { sensitivity: "base" });
  return [...items].sort(
    (a, b) =>
      weight[connectorView(a.state)] - weight[connectorView(b.state)] ||
      collator.compare(a.name, b.name) ||
      a.id.localeCompare(b.id),
  );
}

export type ConnectorFailure =
  | { readonly kind: "conflict" }
  | { readonly kind: "notFound" }
  | { readonly kind: "invalid" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "offline" }
  | { readonly kind: "failed" };

export function connectorFailure(cause: unknown): ConnectorFailure {
  const error = (typeof cause === "object" && cause !== null ? cause : {}) as Partial<BotsCommandError>;
  switch (error.code) {
    case "conflict":
      return { kind: "conflict" };
    case "not_found":
      return { kind: "notFound" };
    case "invalid_input":
      return { kind: "invalid" };
    case "unavailable":
      return { kind: "unavailable" };
    case "network":
    case "not_paired":
      return { kind: "offline" };
    default:
      return { kind: "failed" };
  }
}

/** Eventos ao vivo que a tela de Conectores escuta (`connector.changed` e `connector-tools.changed`). */
export type ConnectorEvent =
  | { readonly type: "connector.changed"; readonly data: ConnectorChanged }
  | { readonly type: "connector-tools.changed"; readonly data: { connectorId: string; projectId: string } }
  | { readonly type: "resync" };

/** Lê um quadro do servidor e devolve só o que interessa aos conectores (o resto vira `undefined`). */
export function connectorEvent(frame: unknown): ConnectorEvent | undefined {
  if (typeof frame !== "object" || frame === null) return undefined;
  const { type, data } = frame as { type?: unknown; data?: unknown };
  if (type === "resync.required" || type === "resync") return { type: "resync" };
  if (typeof data !== "object" || data === null) return undefined;
  const value = data as { connectorId?: unknown; projectId?: unknown; state?: unknown };
  if (typeof value.connectorId !== "string" || typeof value.projectId !== "string") return undefined;
  if (type === "connector-tools.changed")
    return { type, data: { connectorId: value.connectorId, projectId: value.projectId } };
  const states: readonly string[] = ["pending_auth", "ok", "expired", "error", "disabled"];
  if (type === "connector.changed" && typeof value.state === "string" && states.includes(value.state))
    return {
      type,
      data: {
        connectorId: value.connectorId,
        projectId: value.projectId,
        state: value.state as ConnectorState,
      },
    };
  return undefined;
}
