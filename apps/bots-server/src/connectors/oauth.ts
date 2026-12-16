/**
 * OAuth de servidores MCP (spec M4-01 §Regras de segurança 2 e 3; issue #283).
 *
 * Porte de `packages/engine/src/connectors/oauth-mcp.ts` do agentes.chat (desktop-v0.9.12, AGPL-3.0-only), com o passo
 * `cimdClientId` do DougBot (dougbot-desktop-v0.8.38, AGPL-3.0-only). Ver `THIRD_PARTY_NOTICES.md`. Mudanças:
 * - toda chamada sai por `net/guarded-fetch.ts` (destino público só por `https`, sem seguir redirecionamento);
 * - o `resource` (RFC 8707) é sempre a URL canônica do servidor MCP, e a metadata do recurso protegido que aponta outra
 *   origem é recusada;
 * - a metadata do servidor de autorização (RFC 8414) precisa repetir o `issuer` esperado, e `authorization_endpoint`,
 *   `token_endpoint` e `registration_endpoint` precisam ser `https` público;
 * - sem CIMD aceito tenta DCR (RFC 7591); sem DCR, pede o cliente ao dono (`manual_client_required`);
 * - o CIMD vale para qualquer emissor que publique `client_id_metadata_document_supported` (sem lista de emissores);
 * - nenhum texto do provedor sai daqui: erro é só um código curto, sem URL, corpo ou `error_description`.
 */
import { createHash, randomBytes } from "node:crypto";
import { type GuardedFetch, GuardedFetchError, parsePublicUrl } from "../net/guarded-fetch.ts";

/** Prazo de cada chamada a terceiros: um servidor que não responde encerra a etapa aqui. */
export const OAUTH_TIMEOUT_MS = 15_000;
/** Maior documento JSON lido de um terceiro (metadados, registro, token). */
const MAX_JSON_BYTES = 256 * 1024;
const MAX_TOKEN_CHARS = 16 * 1024;
/** Nome do cliente no registro dinâmico e no documento CIMD (tela de consentimento do provedor). */
export const OAUTH_CLIENT_NAME = "disruptive";

export type ConnectorErrorCode =
  /** URL recusada pela saída protegida (privada, sem https, porta fora da lista). */
  | "blocked"
  /** O servidor não respondeu, respondeu fora do prazo ou com status inesperado. */
  | "unreachable"
  /** O servidor diz onde está o OAuth, mas nada ali pôde ser lido. */
  | "oauth_discovery"
  /** A metadata do servidor de autorização não repete o emissor esperado. */
  | "oauth_issuer_mismatch"
  /** O servidor de autorização não oferece PKCE S256. */
  | "pkce_unsupported"
  /** Sem CIMD nem DCR: o dono precisa informar um cliente. */
  | "manual_client_required"
  /** O registro dinâmico falhou ou foi recusado. */
  | "oauth_registration_failed"
  /** O endpoint de token recusou o código ou o refresh token (refazer a autorização). */
  | "token_refused"
  /** O endpoint de token não respondeu ou respondeu com erro temporário. */
  | "token_unavailable";

/** Falha de uma etapa do OAuth. A mensagem é só o código. */
export class ConnectorError extends Error {
  constructor(readonly code: ConnectorErrorCode) {
    super(code);
    this.name = "ConnectorError";
  }
}

export interface OAuthDeps {
  /** Saída protegida, criada com `maxRedirects: 0`: nenhum formulário com código ou segredo segue para outro lugar. */
  fetch: GuardedFetch;
  timeoutMs?: number;
}

export type ServerProbe =
  /** Respondeu sem credencial: não precisa de autenticação. */
  | { kind: "open" }
  /** Pede OAuth, e sabemos onde. */
  | { kind: "oauth"; issuer: string; scopes: string[] }
  /** Pede credencial que não se obtém por OAuth (ou não diz como): chave de API. */
  | { kind: "needs_key" };

export interface AuthServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  code_challenge_methods_supported?: string[];
  scopes_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
  client_id_metadata_document_supported?: boolean;
}

export type TokenAuthMethod = "none" | "client_secret_post" | "client_secret_basic";
const AUTH_METHODS: readonly TokenAuthMethod[] = ["none", "client_secret_post", "client_secret_basic"];

const signal = (deps: OAuthDeps) => AbortSignal.timeout(deps.timeoutMs ?? OAUTH_TIMEOUT_MS);

/** Converte a recusa da saída protegida e qualquer falha de rede num código curto. */
function networkError(error: unknown): ConnectorError {
  if (error instanceof ConnectorError) return error;
  if (error instanceof GuardedFetchError && (error.code === "blocked" || error.code === "invalid_url"))
    return new ConnectorError("blocked");
  return new ConnectorError("unreachable");
}

/** Lê um corpo JSON de objeto com limite de tamanho. `null` para corpo inválido ou grande demais. */
async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_JSON_BYTES)) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_JSON_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function getJson(deps: OAuthDeps, url: string): Promise<Record<string, unknown> | null> {
  let response: Response;
  try {
    response = await deps.fetch(url, { headers: { accept: "application/json" }, signal: signal(deps) });
  } catch (error) {
    const failure = networkError(error);
    if (failure.code === "blocked") throw failure;
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  return readJson(response);
}

/** Os escopos listados por um documento (`scopes_supported`; o servidor manda qualquer coisa). */
const scopesOf = (meta: { scopes_supported?: unknown } | null) => {
  const listed = meta?.scopes_supported;
  return Array.isArray(listed)
    ? listed.filter((x): x is string => typeof x === "string" && /^[\x21-\x7e]{1,128}$/.test(x))
    : [];
};

/** URI canônica do recurso de um servidor MCP (RFC 8707): sem fragmento e sem barra final. */
export function canonicalResource(serverUrl: string): string {
  const url = new URL(serverUrl);
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

/** Emissor sem barra final, para comparar o que o servidor diz com o que esperamos. */
const sameIssuer = (a: string, b: string) => a.replace(/\/$/, "") === b.replace(/\/$/, "");

/** Confere que uma URL nomeada por um terceiro é `https` público (forma; a resolução fica para a chamada). */
function assertPublicHttps(raw: unknown): string {
  if (typeof raw !== "string") throw new ConnectorError("oauth_discovery");
  const parsed = parsePublicUrl(raw);
  if (!parsed.ok) throw new ConnectorError("blocked");
  return parsed.url.href;
}

/**
 * Pergunta ao servidor quem ele é, sem credencial (`initialize` do MCP), e lê onde fica o OAuth dele: pelo cabeçalho
 * `WWW-Authenticate` do `401` (`resource_metadata=`) ou por `/.well-known/oauth-protected-resource` (RFC 9728).
 */
export async function probeMcpServer(deps: OAuthDeps, serverUrl: string): Promise<ServerProbe> {
  let response: Response;
  try {
    response = await deps.fetch(serverUrl, {
      method: "POST",
      signal: signal(deps),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: OAUTH_CLIENT_NAME, version: "1" },
        },
      }),
    });
  } catch (error) {
    throw networkError(error);
  }
  // O corpo nunca é lido: nem o resultado do `initialize` nem o texto de um erro.
  await response.body?.cancel().catch(() => {});
  if (response.status !== 401 && response.status !== 403) {
    if (response.ok) return { kind: "open" };
    throw new ConnectorError("unreachable");
  }
  const base = new URL(serverUrl);
  const path = base.pathname.replace(/\/$/, "");
  const root = `${base.origin}/.well-known/oauth-protected-resource`;
  const header = response.headers.get("www-authenticate") ?? "";
  const fromHeader = /resource_metadata="([^"]+)"/.exec(header)?.[1];
  // Os escopos que este pedido precisa (spec de autorização do MCP), antes do `scopes_supported` da metadata.
  const hinted = (/\bscope="([^"]*)"/.exec(header)?.[1] ?? "")
    .split(/\s+/)
    .filter((s) => /^[\x21-\x7e]{1,128}$/.test(s));
  const candidates: string[] = [];
  if (fromHeader) {
    const parsed = parsePublicUrl(fromHeader);
    // Metadata em outra origem não vale: o recurso protegido descreve a si mesmo.
    if (!parsed.ok || parsed.url.origin !== base.origin) throw new ConnectorError("oauth_discovery");
    candidates.push(parsed.url.href);
  }
  candidates.push(`${root}${path}`, root);
  const signIn = await protectedResource(deps, serverUrl, candidates, root, hinted);
  if (signIn) return signIn;
  // Sem metadata do recurso protegido (servidores antigos): a reserva da spec do MCP é um servidor de autorização na
  // própria origem do servidor.
  if (/^bearer\b/i.test(header)) {
    const meta = await authServerMetadata(deps, base.origin).catch(() => null);
    if (meta?.registration_endpoint || meta?.client_id_metadata_document_supported === true)
      return { kind: "oauth", issuer: base.origin, scopes: hinted };
  }
  // Disse onde o OAuth é descrito e nada ali pôde ser lido: falha de descoberta, não "sem OAuth".
  if (fromHeader) throw new ConnectorError("oauth_discovery");
  return { kind: "needs_key" };
}

/** O `resource` declarado pela metadata é este servidor: mesma origem e prefixo do caminho canônico. */
function describesServer(declared: unknown, resource: string): boolean {
  if (typeof declared !== "string") return false;
  try {
    const url = new URL(declared);
    const canonical = canonicalResource(url.href);
    return url.origin === new URL(resource).origin && (resource === canonical || resource.startsWith(`${canonical}/`));
  } catch {
    return false;
  }
}

/** A primeira metadata de recurso protegido (RFC 9728) em `candidates` que nomeia um servidor de autorização. */
async function protectedResource(
  deps: OAuthDeps,
  serverUrl: string,
  candidates: string[],
  root: string,
  hinted: string[],
): Promise<Extract<ServerProbe, { kind: "oauth" }> | null> {
  const resource = canonicalResource(serverUrl);
  for (const url of new Set(candidates)) {
    const meta = await getJson(deps, url);
    const servers = meta?.authorization_servers;
    if (!Array.isArray(servers) || typeof servers[0] !== "string") continue;
    // O recurso descrito precisa ser este servidor (mesma origem e prefixo do caminho).
    if (meta?.resource !== undefined && !describesServer(meta.resource, resource))
      throw new ConnectorError("oauth_discovery");
    const issuer = assertPublicHttps(servers[0]).replace(/\/$/, "");
    let scopes = hinted.length > 0 ? hinted : scopesOf(meta);
    // Alguns servidores listam os escopos só na raiz e recusam autorização sem escopo.
    if (scopes.length === 0 && url !== root) {
      const top = await getJson(deps, root);
      const topServers = top?.authorization_servers;
      if (Array.isArray(topServers) && typeof topServers[0] === "string" && sameIssuer(topServers[0], issuer))
        scopes = scopesOf(top);
    }
    return { kind: "oauth", issuer, scopes };
  }
  return null;
}

/**
 * Metadata do servidor de autorização, na ordem da spec de autorização do MCP: RFC 8414 e descoberta OpenID com o
 * caminho do emissor depois de `/.well-known/…`, descoberta OpenID acrescentada ao emissor e, por fim, a da origem.
 * A metadata precisa repetir o emissor (RFC 8414 §3.3) e nomear endpoints `https` públicos.
 */
export async function authServerMetadata(deps: OAuthDeps, issuer: string): Promise<AuthServerMetadata> {
  const parsed = parsePublicUrl(issuer);
  if (!parsed.ok) throw new ConnectorError("blocked");
  const u = parsed.url;
  const path = u.pathname.replace(/\/$/, "");
  const candidates = new Set([
    `${u.origin}/.well-known/oauth-authorization-server${path}`,
    `${u.origin}/.well-known/openid-configuration${path}`,
    `${u.origin}${path}/.well-known/openid-configuration`,
    `${u.origin}/.well-known/oauth-authorization-server`,
    `${u.origin}/.well-known/openid-configuration`,
  ]);
  for (const url of candidates) {
    const meta = await getJson(deps, url);
    if (!meta || typeof meta.authorization_endpoint !== "string" || typeof meta.token_endpoint !== "string") continue;
    if (typeof meta.issuer !== "string" || !sameIssuer(meta.issuer, issuer))
      throw new ConnectorError("oauth_issuer_mismatch");
    const result: AuthServerMetadata = {
      issuer: meta.issuer,
      authorization_endpoint: assertPublicHttps(meta.authorization_endpoint),
      token_endpoint: assertPublicHttps(meta.token_endpoint),
    };
    if (meta.registration_endpoint !== undefined)
      result.registration_endpoint = assertPublicHttps(meta.registration_endpoint);
    const strings = (value: unknown) =>
      Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : undefined;
    const methods = strings(meta.code_challenge_methods_supported);
    if (methods) result.code_challenge_methods_supported = methods;
    const scopes = strings(meta.scopes_supported);
    if (scopes) result.scopes_supported = scopes;
    const auth = strings(meta.token_endpoint_auth_methods_supported);
    if (auth) result.token_endpoint_auth_methods_supported = auth;
    if (meta.client_id_metadata_document_supported === true) result.client_id_metadata_document_supported = true;
    // PKCE S256 é obrigatório: quem lista métodos e deixa o S256 de fora não serve.
    if (result.code_challenge_methods_supported && !result.code_challenge_methods_supported.includes("S256"))
      throw new ConnectorError("pkce_unsupported");
    return result;
  }
  throw new ConnectorError("oauth_discovery");
}

/**
 * O escopo a pedir: o do recurso protegido, com `offline_access` quando o servidor de autorização o lista (alguns só
 * dão refresh token com ele). Nunca `offline_access` sozinho: sem escopo vale o padrão do servidor.
 */
export function oauthScope(meta: AuthServerMetadata, scopes: readonly string[]): string | null {
  const offline = scopes.length > 0 && scopesOf(meta).includes("offline_access");
  const joined = (offline ? [...new Set([...scopes, "offline_access"])] : [...scopes]).join(" ");
  return joined.length > 0 && joined.length <= 2048 ? joined : null;
}

/** O `client_id` CIMD (o endereço do nosso documento) quando o servidor aceita um; `null` sem CIMD. */
export function cimdClientId(meta: AuthServerMetadata, cimdUrl: string | undefined): string | null {
  if (meta.client_id_metadata_document_supported !== true || !cimdUrl) return null;
  return cimdUrl.startsWith("https://") ? cimdUrl : null;
}

export interface RegisteredClient {
  clientId: string;
  clientSecret?: string;
  tokenAuthMethod: TokenAuthMethod;
}

/**
 * Registro dinâmico (RFC 7591): um cliente público com PKCE onde o servidor aceita (ou não diz), senão um com o
 * segredo que ele devolver. `manual_client_required` sem `registration_endpoint` ou com registro fechado para nós.
 */
export async function registerClient(
  deps: OAuthDeps,
  meta: AuthServerMetadata,
  input: { redirectUri: string; scope: string | null },
): Promise<RegisteredClient> {
  const endpoint = meta.registration_endpoint;
  if (!endpoint) throw new ConnectorError("manual_client_required");
  const supported = meta.token_endpoint_auth_methods_supported;
  const method: TokenAuthMethod =
    !supported || supported.length === 0 || supported.includes("none")
      ? "none"
      : supported.includes("client_secret_post")
        ? "client_secret_post"
        : "client_secret_basic";
  let response: Response;
  try {
    response = await deps.fetch(endpoint, {
      method: "POST",
      signal: signal(deps),
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: OAUTH_CLIENT_NAME,
        redirect_uris: [input.redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: method,
        ...(input.scope ? { scope: input.scope } : {}),
      }),
    });
  } catch (error) {
    const failure = networkError(error);
    throw failure.code === "blocked" ? failure : new ConnectorError("oauth_registration_failed");
  }
  // RFC 7591: 400 para metadata recusada, 401 ou 403 para registro fechado. Nada do texto da recusa é guardado.
  if ([401, 403].includes(response.status)) {
    await response.body?.cancel().catch(() => {});
    throw new ConnectorError("manual_client_required");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ConnectorError("oauth_registration_failed");
  }
  const body = await readJson(response);
  const clientId = body?.client_id;
  if (typeof clientId !== "string" || clientId.length === 0 || clientId.length > 512)
    throw new ConnectorError("oauth_registration_failed");
  const secret =
    typeof body?.client_secret === "string" && body.client_secret.length > 0 ? body.client_secret : undefined;
  if (secret && secret.length > 4096) throw new ConnectorError("oauth_registration_failed");
  // Pode registrar outro método que não o pedido (RFC 7591 §3.2.1): vale o da resposta. Segredo dado para `none` sem
  // método declarado vai no formulário.
  const answered = AUTH_METHODS.find((m) => m === body?.token_endpoint_auth_method);
  const tokenAuthMethod: TokenAuthMethod = answered ?? (method === "none" && secret ? "client_secret_post" : method);
  if (tokenAuthMethod !== "none" && !secret) throw new ConnectorError("oauth_registration_failed");
  return { clientId, ...(secret ? { clientSecret: secret } : {}), tokenAuthMethod };
}

const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

/** `state` aleatório de 32 bytes e o SHA-256 dele (o único que é gravado). */
export function newState(): { state: string; hash: Uint8Array } {
  const state = base64url(randomBytes(32));
  return { state, hash: stateHash(state) };
}

export function stateHash(state: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(state, "utf8").digest());
}

/** Par PKCE S256 (RFC 7636): verificador de 32 bytes aleatórios e o desafio. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: createHash("sha256").update(verifier, "ascii").digest("base64url") };
}

/** URL de autorização com PKCE S256, `state` e `resource`. */
export function authorizeUrl(
  meta: AuthServerMetadata,
  input: {
    clientId: string;
    redirectUri: string;
    state: string;
    challenge: string;
    resource: string;
    scope: string | null;
  },
): string {
  const url = new URL(meta.authorization_endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", input.resource);
  if (input.scope) url.searchParams.set("scope", input.scope);
  return url.toString();
}

/** Como o endpoint de token nos reconhece (RFC 6749 §2.3.1): campos do formulário e cabeçalhos. */
export function clientAuth(
  client: { clientId: string; tokenAuthMethod: TokenAuthMethod },
  secret: string | null,
): { form: Record<string, string>; headers: Record<string, string> } {
  if (secret && client.tokenAuthMethod === "client_secret_basic") {
    // Cada parte codificada como formulário antes (RFC 6749 §2.3.1).
    const [id, pass] = [client.clientId, secret].map((v) => encodeURIComponent(v).replace(/%20/g, "+"));
    return { form: {}, headers: { authorization: `Basic ${Buffer.from(`${id}:${pass}`).toString("base64")}` } };
  }
  return {
    form: {
      client_id: client.clientId,
      ...(secret && client.tokenAuthMethod === "client_secret_post" ? { client_secret: secret } : {}),
    },
    headers: {},
  };
}

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** Instante (ms) em que o access token vence, quando o servidor diz. */
  expiresAt?: number;
}

/**
 * Chamada ao endpoint de token (troca do código ou refresh). Recusa (`4xx` ou `error` no corpo) vira `token_refused`;
 * servidor fora, `429` ou `5xx` viram `token_unavailable`. O formulário nunca segue um redirecionamento.
 */
export async function tokenRequest(
  deps: OAuthDeps,
  endpoint: string,
  form: Record<string, string | undefined>,
  headers: Record<string, string>,
  now: number,
): Promise<TokenSet> {
  let response: Response;
  try {
    response = await deps.fetch(endpoint, {
      method: "POST",
      signal: signal(deps),
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", ...headers },
      body: new URLSearchParams(
        Object.entries(form).filter((e): e is [string, string] => typeof e[1] === "string"),
      ).toString(),
    });
  } catch (error) {
    const failure = networkError(error);
    throw failure.code === "blocked" ? failure : new ConnectorError("token_unavailable");
  }
  if (response.status >= 500 || response.status === 429 || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => {});
    throw new ConnectorError("token_unavailable");
  }
  const body = await readJson(response);
  if (!response.ok || !body || body.error !== undefined) throw new ConnectorError("token_refused");
  const access = body.access_token;
  if (typeof access !== "string" || access.length === 0 || access.length > MAX_TOKEN_CHARS)
    throw new ConnectorError("token_refused");
  if (typeof body.token_type === "string" && body.token_type.toLowerCase() !== "bearer")
    throw new ConnectorError("token_refused");
  const refresh = body.refresh_token;
  const expiresIn = body.expires_in;
  return {
    accessToken: access,
    ...(typeof refresh === "string" && refresh.length > 0 && refresh.length <= MAX_TOKEN_CHARS
      ? { refreshToken: refresh }
      : {}),
    ...(typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0
      ? { expiresAt: now + Math.min(expiresIn, 10 * 365 * 24 * 3600) * 1000 }
      : {}),
  };
}
