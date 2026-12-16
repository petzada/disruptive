/**
 * Conectores MCP por URL (spec M4-01; docs/contracts/bots-rpc.md §M4 · Base de ferramentas e conectores MCP).
 *
 * Um conector liga um servidor MCP remoto a um projeto de bots. O servidor sonda a URL e diz o próximo passo:
 * `ready` (sem autenticação), `authorize` (OAuth no navegador do dono) ou `api_key` (chave guardada no Vault com a
 * finalidade `connector`). Nenhuma resposta traz token, segredo de cliente, `state` em claro ou texto do provedor.
 */
import * as Schema from "effect/Schema";

/** Mesmo padrão do `CHECK` de `mcp_connector.slug` (migração 0019). */
export const CONNECTOR_SLUG_PATTERN = /^[a-z][a-z0-9-]{1,23}$/;
export const CONNECTOR_NAME_MAX = 60;
export const CONNECTOR_URL_MAX = 2048;
/** Validade de uma autorização OAuth iniciada (`POST /connectors/:id/authorize`). */
export const CONNECTOR_AUTHORIZE_TTL_MS = 10 * 60 * 1000;
/** Caminho do retorno do OAuth no ingresso privado (tailnet). */
export const CONNECTOR_OAUTH_CALLBACK_PATH = "/api/v1/connectors/oauth/callback";
/** Caminho do documento CIMD no ingresso público (Funnel). */
export const CONNECTOR_CIMD_PATH = "/webhooks/oauth/client-metadata.json";

export const ConnectorTransport = Schema.Literals(["streamable_http", "sse"]);
export type ConnectorTransport = typeof ConnectorTransport.Type;
export const ConnectorAuthKind = Schema.Literals(["none", "oauth", "api_key"]);
export type ConnectorAuthKind = typeof ConnectorAuthKind.Type;
export const ConnectorState = Schema.Literals(["pending_auth", "ok", "expired", "error", "disabled"]);
export type ConnectorState = typeof ConnectorState.Type;
export const ConnectorNext = Schema.Literals(["ready", "authorize", "api_key"]);
export type ConnectorNext = typeof ConnectorNext.Type;

const Version = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2147483647 }));
const Uuid = Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i));
const Name = Schema.String.check(
  Schema.makeFilter((name) => {
    const trimmed = name.trim();
    // biome-ignore lint/suspicious/noControlCharactersInRegex: recusa caracteres de controle no nome.
    return trimmed.length >= 1 && trimmed.length <= CONNECTOR_NAME_MAX && !/[\u0000-\u001f\u007f]/.test(name);
  }),
);

export const Connector = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  name: Schema.String,
  slug: Schema.String,
  url: Schema.String,
  transport: ConnectorTransport,
  authKind: ConnectorAuthKind,
  state: ConnectorState,
  toolCount: Schema.Int,
  lastCheckedAt: Schema.optionalKey(Schema.String),
  toolsSyncedAt: Schema.optionalKey(Schema.String),
  errorCode: Schema.optionalKey(Schema.String),
  version: Schema.Int,
  updatedAt: Schema.String,
});
export type Connector = typeof Connector.Type;

export const ConnectorList = Schema.Struct({
  items: Schema.Array(Connector),
  nextCursor: Schema.NullOr(Schema.String),
});
export type ConnectorList = typeof ConnectorList.Type;

/** `POST /projects/:projectId/connectors`. */
export const ConnectorCreateRequest = Schema.Struct({
  name: Name,
  url: Schema.String.check(Schema.isMaxLength(CONNECTOR_URL_MAX)),
});
export type ConnectorCreateRequest = typeof ConnectorCreateRequest.Type;

/** 201 do `POST /projects/:projectId/connectors`. */
export const ConnectorCreated = Schema.Struct({ connector: Connector, next: ConnectorNext });
export type ConnectorCreated = typeof ConnectorCreated.Type;

/** `PATCH /connectors/:id`. `enabled: false` desliga (`disabled`); `true` volta ao estado da autenticação. */
export const ConnectorPatchRequest = Schema.Struct({
  version: Version,
  name: Schema.optionalKey(Name),
  enabled: Schema.optionalKey(Schema.Boolean),
});
export type ConnectorPatchRequest = typeof ConnectorPatchRequest.Type;

/** 200 do `POST /connectors/:id/authorize`: abrir `authorizeUrl` no navegador do dono antes de `expiresAt`. */
export const ConnectorAuthorizeResponse = Schema.Struct({ authorizeUrl: Schema.String, expiresAt: Schema.String });
export type ConnectorAuthorizeResponse = typeof ConnectorAuthorizeResponse.Type;

/**
 * `POST /connectors/:id/api-key`: liga ao conector um segredo do Vault de finalidade `connector` com concessão ao
 * projeto do conector. Em conector `api_key`, o valor é a chave. Em conector `oauth` sem CIMD nem DCR, o valor é o
 * cliente informado pelo dono (`{"client_id": "...", "client_secret"?: "..."}`). `version` é a do conector.
 */
export const ConnectorApiKeyRequest = Schema.Struct({ secretId: Uuid, version: Version });
export type ConnectorApiKeyRequest = typeof ConnectorApiKeyRequest.Type;

/** `data` do evento `connector.changed`. */
export const ConnectorChanged = Schema.Struct({
  connectorId: Schema.String,
  projectId: Schema.String,
  state: ConnectorState,
});
export type ConnectorChanged = typeof ConnectorChanged.Type;

/** `data` do evento `connector-tools.changed`. */
export const ConnectorToolsChanged = Schema.Struct({ connectorId: Schema.String, projectId: Schema.String });
export type ConnectorToolsChanged = typeof ConnectorToolsChanged.Type;

/** Decisão do dono sobre uma ferramenta MCP ([4.1.3]): `ask` pede decisão a cada chamada, `deny` some da lista. */
export const ConnectorToolDecision = Schema.Literals(["ask", "allow", "deny"]);
export type ConnectorToolDecision = typeof ConnectorToolDecision.Type;

/**
 * Ferramenta descoberta num conector (`GET /connectors/:id/tools`). `description`, `inputSchema` e `hints` vêm do
 * servidor MCP: conteúdo externo, só exibido. `changedSinceApproval` diz que a ferramenta mudou depois do último
 * `allow` e voltou a `ask`.
 */
export const ConnectorTool = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  remoteName: Schema.String,
  description: Schema.String,
  inputSchema: Schema.Record(Schema.String, Schema.Unknown),
  hints: Schema.Record(Schema.String, Schema.Unknown),
  decision: ConnectorToolDecision,
  changedSinceApproval: Schema.Boolean,
  version: Schema.Int,
  updatedAt: Schema.String,
});
export type ConnectorTool = typeof ConnectorTool.Type;

export const ConnectorToolList = Schema.Struct({
  items: Schema.Array(ConnectorTool),
  nextCursor: Schema.NullOr(Schema.String),
});
export type ConnectorToolList = typeof ConnectorToolList.Type;

/** `PATCH /connectors/:id/tools/:toolId`. `version` é a da ferramenta. */
export const ConnectorToolPatchRequest = Schema.Struct({ version: Version, decision: ConnectorToolDecision });
export type ConnectorToolPatchRequest = typeof ConnectorToolPatchRequest.Type;

/** Predefinição do catálogo da folha "Adicionar" (`GET /connector-presets`): só uma URL sugerida. */
export const ConnectorPreset = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  url: Schema.String,
  description: Schema.String,
  homepage: Schema.String,
});
export type ConnectorPreset = typeof ConnectorPreset.Type;
export const ConnectorPresetList = Schema.Struct({ items: Schema.Array(ConnectorPreset) });
export type ConnectorPresetList = typeof ConnectorPresetList.Type;

const strict = { onExcessProperty: "error" } as const;
export const decodeConnector = Schema.decodeUnknownSync(Connector);
export const decodeConnectorList = Schema.decodeUnknownSync(ConnectorList);
export const decodeConnectorCreated = Schema.decodeUnknownSync(ConnectorCreated);
export const decodeConnectorAuthorizeResponse = Schema.decodeUnknownSync(ConnectorAuthorizeResponse);
export const decodeConnectorCreateRequest = Schema.decodeUnknownSync(ConnectorCreateRequest, strict);
export const decodeConnectorPatchRequest = Schema.decodeUnknownSync(ConnectorPatchRequest, strict);
export const decodeConnectorApiKeyRequest = Schema.decodeUnknownSync(ConnectorApiKeyRequest, strict);
export const decodeConnectorTool = Schema.decodeUnknownSync(ConnectorTool);
export const decodeConnectorToolList = Schema.decodeUnknownSync(ConnectorToolList);
export const decodeConnectorToolPatchRequest = Schema.decodeUnknownSync(ConnectorToolPatchRequest, strict);
export const decodeConnectorPresetList = Schema.decodeUnknownSync(ConnectorPresetList);
