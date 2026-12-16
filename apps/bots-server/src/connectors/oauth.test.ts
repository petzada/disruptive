// Testes obrigatórios dos conectores MCP (spec M4-01 §Testes obrigatórios 3, 4 e 5; issue #283), contra um servidor
// MCP e um servidor de autorização simulados atrás da saída protegida (resolvedor e transporte falsos).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { decodeConnector, decodeConnectorCreated } from "../../../../packages/contracts/src/bots/connectors.ts";
import { createApp } from "../app.ts";
import { verifyAuditChain } from "../audit/chain.ts";
import { AttemptLimiter } from "../auth/limiter.ts";
import type { SqlClient } from "../db/client.ts";
import { PairingCodeHasher } from "../devices/pairing.ts";
import { RealtimeHub } from "../events/hub.ts";
import { createGuardedFetch, type DnsResolve, type RawFetch } from "../net/guarded-fetch.ts";
import { webhookListener } from "../routines/webhooks.ts";
import { captureLogs, login, ORIGIN, pairDevice, setupDatabase } from "../testing/devices.ts";
import { testHasher } from "../testing/hasher.ts";
import type { VaultSocket } from "../vault/client.ts";
import { cimdDocument, connectorOAuthUrls } from "./cimd.ts";
import { authServerMetadata, ConnectorError, probeMcpServer } from "./oauth.ts";
import type { ConnectorDeps } from "./routes.ts";
import { sealConnectorSecret } from "./store.ts";
import { connectorCredential } from "./tokens.ts";

// Segredos sentinela: nunca podem aparecer em resposta, evento, auditoria, log ou tabela fora do Vault.
const ACCESS = `sentinela-acesso-${crypto.randomUUID()}`;
const ACCESS_2 = `sentinela-acesso-novo-${crypto.randomUUID()}`;
const REFRESH = `sentinela-refresh-${crypto.randomUUID()}`;
const CLIENT_SECRET = `sentinela-cliente-${crypto.randomUUID()}`;
const API_KEY = `sentinela-chave-${crypto.randomUUID()}`;
const PROVIDER_TEXT = `sentinela-texto-do-provedor-${crypto.randomUUID()}`;
const SENTINELS = [ACCESS, ACCESS_2, REFRESH, CLIENT_SECRET, API_KEY, PROVIDER_TEXT];
const REDIRECT = `${ORIGIN}/api/v1/connectors/oauth/callback`;
const CIMD_URL = "https://bots.exemplo.test:8443/webhooks/oauth/client-metadata.json";

// ---------------------------------------------------------------------------------------------------------------
// Vault falso: guarda o valor fora do banco; o ciphertext é um envelope aleatório.

const envelopes = new Map<string, string>();
let vaultDown = false;
const socket: VaultSocket = async (op, id, type, data) => {
  if (vaultDown) throw new Error(PROVIDER_TEXT);
  if (op === "seal") {
    const envelope = crypto.randomUUID();
    envelopes.set(`${id}|${type}|${envelope}`, data);
    return envelope;
  }
  const value = envelopes.get(`${id}|${type}|${data}`);
  if (value === undefined) throw new Error("aad");
  return value;
};

// ---------------------------------------------------------------------------------------------------------------
// Internet simulada: `*.servico.com` é público; `privado*` resolve para endereço interno.

const resolve: DnsResolve = async (host) => {
  if (host.startsWith("privado")) return [{ address: "10.0.0.7", family: 4 }];
  if (host.startsWith("tailnet")) return [{ address: "100.101.102.103", family: 4 }];
  if (host.endsWith(".servico.com")) return [{ address: "142.250.79.42", family: 4 }];
  return [];
};

interface Call {
  method: string;
  url: string;
  headers: Headers;
  body: string;
}
type Handler = (call: Call) => Response | Promise<Response>;
const handlers = new Map<string, Handler>();
const calls: Call[] = [];
const raw: RawFetch = async (url, init) => {
  const call: Call = {
    method: (init.method ?? "GET").toUpperCase(),
    url,
    headers: new Headers(init.headers),
    body: typeof init.body === "string" ? init.body : "",
  };
  calls.push(call);
  const parsed = new URL(url);
  const handler = handlers.get(`${call.method} ${parsed.origin}${parsed.pathname}`);
  return handler ? handler(call) : new Response(null, { status: 404 });
};
const guarded = createGuardedFetch({ fetch: raw, resolve, maxRedirects: 0 });

interface AuthServer {
  mcp: string;
  issuer: string;
  /** Desafio PKCE recebido em cada autorização, pelo `state`. */
  refreshAllowed: boolean;
  tokenCalls: URLSearchParams[];
  registrations: Record<string, unknown>[];
}

/** Servidor MCP com OAuth e o servidor de autorização dele. */
function oauthServer(
  name: string,
  options: {
    cimd?: boolean;
    dcr?: boolean;
    authMethods?: string[];
    issuerInMetadata?: string;
    tokenEndpoint?: string;
    prmInHeader?: boolean;
    dcrSecret?: boolean;
  } = {},
): AuthServer {
  const mcp = `https://${name}.servico.com/mcp`;
  const issuer = `https://auth-${name}.servico.com`;
  const server: AuthServer = { mcp, issuer, refreshAllowed: true, tokenCalls: [], registrations: [] };
  const prm = `https://${name}.servico.com/.well-known/oauth-protected-resource/mcp`;
  handlers.set(
    `POST ${mcp.replace(/\/mcp$/, "")}/mcp`,
    () =>
      new Response(PROVIDER_TEXT, {
        status: 401,
        headers: {
          "www-authenticate":
            options.prmInHeader === false ? "Bearer" : `Bearer resource_metadata="${prm}", scope="mcp:read"`,
        },
      }),
  );
  handlers.set(`GET ${prm}`, () =>
    Response.json({ resource: mcp, authorization_servers: [issuer], scopes_supported: ["mcp:read"] }),
  );
  handlers.set(`GET ${issuer}/.well-known/oauth-authorization-server`, () =>
    Response.json({
      issuer: options.issuerInMetadata ?? issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: options.tokenEndpoint ?? `${issuer}/token`,
      ...(options.dcr === false ? {} : { registration_endpoint: `${issuer}/register` }),
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp:read", "offline_access"],
      ...(options.authMethods ? { token_endpoint_auth_methods_supported: options.authMethods } : {}),
      ...(options.cimd ? { client_id_metadata_document_supported: true } : {}),
    }),
  );
  handlers.set(`POST ${issuer}/register`, (call) => {
    server.registrations.push(JSON.parse(call.body) as Record<string, unknown>);
    return Response.json(
      {
        client_id: `dcr-${name}`,
        ...(options.dcrSecret
          ? { client_secret: CLIENT_SECRET, token_endpoint_auth_method: "client_secret_post" }
          : {}),
      },
      { status: 201 },
    );
  });
  handlers.set(`POST ${issuer}/token`, (call) => {
    const form = new URLSearchParams(call.body);
    server.tokenCalls.push(form);
    const refuse = () => Response.json({ error: "invalid_grant", error_description: PROVIDER_TEXT }, { status: 400 });
    if (form.get("resource") !== mcp) return refuse();
    if (form.get("grant_type") === "authorization_code") {
      if (form.get("code") !== "codigo-ok" || form.get("redirect_uri") !== REDIRECT) return refuse();
      const challenge = createHash("sha256")
        .update(form.get("code_verifier") ?? "")
        .digest("base64url");
      if (challenge !== lastChallenge.get(form.get("client_id") ?? "")) return refuse();
      return Response.json({ access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600, token_type: "Bearer" });
    }
    if (form.get("grant_type") === "refresh_token") {
      if (!server.refreshAllowed || form.get("refresh_token") !== REFRESH) return refuse();
      return Response.json({ access_token: ACCESS_2, expires_in: 3600, token_type: "bearer" });
    }
    return refuse();
  });
  return server;
}

/** Desafio PKCE da última autorização, por `client_id`. */
const lastChallenge = new Map<string, string>();

// ---------------------------------------------------------------------------------------------------------------
// App e helpers

let sql: SqlClient;
let app: ReturnType<typeof createApp>;
let token: string;
let ws: string;
let project: string;
let clock = Date.now();
const hub = new RealtimeHub();
const responses: string[] = [];

function makeApp(overrides: Partial<ConnectorDeps> = {}) {
  const limiter = new AttemptLimiter();
  return createApp({
    isReady: async () => true,
    auth: { client: sql, hasher: testHasher, webOrigin: ORIGIN, limiter },
    devices: { client: sql, hub, webOrigin: ORIGIN, limiter, codeHasher: new PairingCodeHasher() },
    connectors: { client: sql, hub, webOrigin: ORIGIN, socket, fetch: guarded, now: () => clock, ...overrides },
    vault: { client: sql, webOrigin: ORIGIN, socket },
  });
}

async function api(method: string, path: string, body?: unknown, key: string | null = crypto.randomUUID()) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (key !== null && method !== "GET") headers["idempotency-key"] = key;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await app.request(`/api/v1${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  responses.push(text);
  return { status: response.status, text, json: () => JSON.parse(text) as Record<string, unknown> };
}

async function callback(query: string) {
  const response = await app.request(`/api/v1/connectors/oauth/callback?${query}`);
  const text = await response.text();
  responses.push(text);
  return { status: response.status, text, headers: response.headers };
}

async function createConnector(name: string, url: string, projectId = project) {
  return api("POST", `/projects/${projectId}/connectors`, { name, url });
}

/** Começa a autorização e devolve o `state`, o `client_id` e a URL. */
async function authorize(id: string) {
  const res = await api("POST", `/connectors/${id}/authorize`);
  if (res.status !== 200) return { status: res.status as 400 | 401 | 403 | 404 | 409 | 410 | 503 } as const;
  const body = res.json() as { authorizeUrl: string; expiresAt: string };
  const url = new URL(body.authorizeUrl);
  const clientId = url.searchParams.get("client_id") ?? "";
  lastChallenge.set(clientId, url.searchParams.get("code_challenge") ?? "");
  return { status: 200, url, state: url.searchParams.get("state") ?? "", clientId, expiresAt: body.expiresAt } as const;
}

async function connectorRow(id: string) {
  const [row] = await sql.query<{ state: string; error_code: string | null; secret_id: string | null }>(
    "SELECT state, error_code, secret_id FROM mcp_connector WHERE id = $1",
    [id],
  );
  return row;
}

beforeAll(async () => {
  ({ client: sql } = await setupDatabase());
  app = makeApp();
  ({ token } = await pairDevice(app, await login(app)));
  const [row] = await sql.query<{ workspace_id: string; id: string }>(
    "SELECT workspace_id, id FROM project WHERE personal",
  );
  if (!row) throw new Error("Pessoal");
  ws = row.workspace_id;
  project = row.id;
}, 60_000);
afterAll(() => sql.close());
beforeEach(() => {
  vaultDown = false;
});

// ---------------------------------------------------------------------------------------------------------------

describe("descoberta (oauth.ts)", () => {
  const deps = { fetch: guarded };

  test("servidor aberto, OAuth pelo 401, OAuth pelo .well-known e chave de API", async () => {
    handlers.set("POST https://aberto.servico.com/mcp", () => Response.json({ jsonrpc: "2.0", id: 1, result: {} }));
    expect(await probeMcpServer(deps, "https://aberto.servico.com/mcp")).toEqual({ kind: "open" });

    const viaHeader = oauthServer("descoberta-a");
    expect(await probeMcpServer(deps, viaHeader.mcp)).toEqual({
      kind: "oauth",
      issuer: viaHeader.issuer,
      scopes: ["mcp:read"],
    });

    // Sem `resource_metadata` no cabeçalho: acha pelo `/.well-known/oauth-protected-resource/<caminho>`.
    const viaWellKnown = oauthServer("descoberta-b", { prmInHeader: false });
    expect(await probeMcpServer(deps, viaWellKnown.mcp)).toEqual({
      kind: "oauth",
      issuer: viaWellKnown.issuer,
      scopes: ["mcp:read"],
    });

    handlers.set("POST https://chave.servico.com/mcp", () => new Response(null, { status: 401 }));
    expect(await probeMcpServer(deps, "https://chave.servico.com/mcp")).toEqual({ kind: "needs_key" });
  });

  test("metadata do recurso em outra origem, emissor divergente e endpoints privados são recusados", async () => {
    handlers.set(
      "POST https://outra-origem.servico.com/mcp",
      () =>
        new Response(null, {
          status: 401,
          headers: { "www-authenticate": 'Bearer resource_metadata="https://atacante.servico.com/prm"' },
        }),
    );
    await expect(probeMcpServer(deps, "https://outra-origem.servico.com/mcp")).rejects.toThrow("oauth_discovery");

    const mismatch = oauthServer("emissor", { issuerInMetadata: "https://atacante.servico.com" });
    await expect(authServerMetadata(deps, mismatch.issuer)).rejects.toThrow("oauth_issuer_mismatch");

    for (const endpoint of [
      "https://privado.servico.com/token",
      "http://auth.servico.com/token",
      "https://10.0.0.1/t",
    ]) {
      const host = `endpoint-${crypto.randomUUID().slice(0, 8)}`;
      const server = oauthServer(host, { tokenEndpoint: endpoint });
      // `privado.servico.com` passa na forma e cai na resolução, na hora da chamada; os outros caem já na forma.
      const result = await authServerMetadata(deps, server.issuer).then(
        () => "aceito",
        (error: unknown) => (error instanceof ConnectorError ? error.code : "outro"),
      );
      expect(result).toBe(endpoint.includes("privado") ? "aceito" : "blocked");
    }
  });

  test("servidor de autorização sem PKCE S256 é recusado", async () => {
    handlers.set("GET https://auth-sem-pkce.servico.com/.well-known/oauth-authorization-server", () =>
      Response.json({
        issuer: "https://auth-sem-pkce.servico.com",
        authorization_endpoint: "https://auth-sem-pkce.servico.com/authorize",
        token_endpoint: "https://auth-sem-pkce.servico.com/token",
        code_challenge_methods_supported: ["plain"],
      }),
    );
    await expect(authServerMetadata(deps, "https://auth-sem-pkce.servico.com")).rejects.toThrow("pkce_unsupported");
  });
});

describe("saída protegida dos conectores", () => {
  test("URL de conector privada, da tailnet, IP literal ou sem https é recusada antes de qualquer conexão", async () => {
    const before = calls.length;
    for (const url of [
      "https://privado.servico.com/mcp",
      "https://tailnet.servico.com/mcp",
      "https://10.0.0.1/mcp",
      "https://169.254.169.254/latest",
      "https://[fd7a:115c:a1e0::1]/mcp",
      "http://aberto.servico.com/mcp",
      "https://localhost/mcp",
      "https://aberto.servico.com:8080/mcp",
    ]) {
      const res = await createConnector(`Privado ${calls.length}`, url);
      expect(res.status).toBe(400);
      expect(res.text).not.toContain("servico");
    }
    expect(calls.length).toBe(before);
  });

  test("redirecionamento do servidor MCP não é seguido", async () => {
    handlers.set(
      "POST https://redireciona.servico.com/mcp",
      () => new Response(null, { status: 307, headers: { location: "https://privado.servico.com/mcp" } }),
    );
    const res = await createConnector("Redireciona", "https://redireciona.servico.com/mcp");
    expect(res.status).toBe(503);
    expect(calls.some((c) => c.url.includes("privado"))).toBe(false);
  });
});

describe("OAuth ponta a ponta", () => {
  test("DCR, PKCE S256, resource, troca do código e tokens só no Vault", async () => {
    const logs = captureLogs();
    try {
      const server = oauthServer("dcr");
      const created = await createConnector("Servidor DCR", server.mcp);
      expect(created.status).toBe(201);
      const body = decodeConnectorCreated(created.json());
      expect(body.next).toBe("authorize");
      expect(body.connector).toMatchObject({ slug: "servidor-dcr", authKind: "oauth", state: "pending_auth" });
      const id = body.connector.id;

      const started = await authorize(id);
      if (started.status !== 200) throw new Error(`authorize ${started.status}`);
      expect(started.url.origin + started.url.pathname).toBe(`${server.issuer}/authorize`);
      expect(started.url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(started.url.searchParams.get("resource")).toBe(server.mcp);
      expect(started.url.searchParams.get("redirect_uri")).toBe(REDIRECT);
      expect(started.url.searchParams.get("scope")).toBe("mcp:read offline_access");
      expect(started.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(started.clientId).toBe("dcr-dcr");
      expect(server.registrations).toHaveLength(1);
      expect(server.registrations[0]).toMatchObject({
        client_name: "disruptive",
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
      });
      expect(Date.parse(started.expiresAt) - clock).toBe(10 * 60 * 1000);

      // O `state` em claro nunca é gravado: só o SHA-256.
      const [flow] = await sql.query<{ state_hash: Uint8Array; verifier_ciphertext: string }>(
        "SELECT state_hash, verifier_ciphertext FROM mcp_oauth_flow WHERE connector_id = $1",
        [id],
      );
      expect(Buffer.from(flow?.state_hash ?? []).toString("hex")).toBe(
        createHash("sha256").update(started.state).digest("hex"),
      );
      expect(JSON.stringify(await sql.query("SELECT * FROM mcp_oauth_flow"))).not.toContain(started.state);

      const done = await callback(`code=codigo-ok&state=${started.state}&iss=${encodeURIComponent(server.issuer)}`);
      expect(done.status).toBe(200);
      expect(done.headers.get("cache-control")).toBe("no-store");
      expect(done.headers.get("referrer-policy")).toBe("no-referrer");
      const exchange = server.tokenCalls.at(-1);
      expect(exchange?.get("grant_type")).toBe("authorization_code");
      expect(exchange?.get("client_id")).toBe("dcr-dcr");

      const after = await api("GET", `/connectors/${id}`);
      const connector = decodeConnector(after.json());
      expect(connector.state).toBe("ok");
      expect(connector.errorCode).toBeUndefined();

      // Tokens no Vault, finalidade `connector`, concessão só ao projeto do conector.
      const row = await connectorRow(id);
      const [secret] = await sql.query<{ purpose: string; type: string }>(
        "SELECT purpose, type FROM vault_secret WHERE id = $1",
        [row?.secret_id],
      );
      expect(secret).toEqual({ purpose: "connector", type: "oauth" });
      const grants = await sql.query<{
        project_id: string | null;
        bot_id: string | null;
        all_bots: boolean;
        ade: boolean;
      }>("SELECT project_id, bot_id, all_bots, ade FROM vault_grant WHERE secret_id = $1", [row?.secret_id]);
      expect(grants).toEqual([{ project_id: project, bot_id: null, all_bots: false, ade: false }]);

      // O `state` é de uso único.
      const again = await callback(`code=codigo-ok&state=${started.state}`);
      expect(again.status).toBe(400);
      expect((await connectorRow(id))?.state).toBe("ok");

      // Renovação pelo refresh token quando o access token está perto de vencer.
      const tokens = { client: sql, socket, fetch: guarded, hub, now: () => clock };
      expect(await connectorCredential(tokens, ws, id)).toEqual({ ok: true, authorization: `Bearer ${ACCESS}` });
      clock += 3600 * 1000;
      expect(await connectorCredential(tokens, ws, id)).toEqual({ ok: true, authorization: `Bearer ${ACCESS_2}` });
      const refresh = server.tokenCalls.at(-1);
      expect(refresh?.get("grant_type")).toBe("refresh_token");
      expect(refresh?.get("resource")).toBe(server.mcp);
      expect((await connectorRow(id))?.state).toBe("ok");

      // Refresh recusado: o conector vai para `expired`, sem texto do provedor.
      server.refreshAllowed = false;
      expect(await connectorCredential(tokens, ws, id, { forceRefresh: true })).toEqual({ ok: false, code: "expired" });
      expect(await connectorRow(id)).toMatchObject({ state: "expired", error_code: "token_refresh_failed" });
      expect(await connectorCredential(tokens, ws, id)).toEqual({ ok: false, code: "expired" });

      // Reautorizar volta o conector para `ok` com tokens novos e revoga os antigos.
      server.refreshAllowed = true;
      const oldSecret = (await connectorRow(id))?.secret_id;
      const re = await authorize(id);
      if (re.status !== 200) throw new Error("reautorizar");
      expect(server.registrations).toHaveLength(1); // o cliente do DCR é reaproveitado
      expect((await callback(`code=codigo-ok&state=${re.state}`)).status).toBe(200);
      expect((await connectorRow(id))?.state).toBe("ok");
      const [revoked] = await sql.query<{ revoked: boolean }>(
        "SELECT revoked_at IS NOT NULL AS revoked FROM vault_secret WHERE id = $1",
        [oldSecret],
      );
      expect(revoked?.revoked).toBe(true);
    } finally {
      logs.restore();
      for (const line of logs.lines) for (const s of SENTINELS) expect(line).not.toContain(s);
    }
  });

  test("CIMD: servidor que aceita documento recebe o client_id CIMD, sem registro", async () => {
    const server = oauthServer("cimd", { cimd: true });
    const created = decodeConnectorCreated((await createConnector("Servidor CIMD", server.mcp)).json());
    const started = await authorize(created.connector.id);
    if (started.status !== 200) throw new Error("authorize");
    expect(started.clientId).toBe(CIMD_URL);
    expect(server.registrations).toHaveLength(0);
    expect((await callback(`code=codigo-ok&state=${started.state}`)).status).toBe(200);
    expect((await connectorRow(created.connector.id))?.state).toBe("ok");
    const [client] = await sql.query<{ registration: string; client_secret_id: string | null }>(
      "SELECT registration, client_secret_id FROM mcp_oauth_client WHERE client_id = $1",
      [CIMD_URL],
    );
    expect(client).toEqual({ registration: "cimd", client_secret_id: null });
  });

  test("DCR confidencial: o client_secret vai ao Vault e no formulário do token", async () => {
    const server = oauthServer("confidencial", { authMethods: ["client_secret_post"], dcrSecret: true });
    const created = decodeConnectorCreated((await createConnector("Confidencial", server.mcp)).json());
    const started = await authorize(created.connector.id);
    if (started.status !== 200) throw new Error("authorize");
    expect((await callback(`code=codigo-ok&state=${started.state}`)).status).toBe(200);
    expect(server.tokenCalls.at(-1)?.get("client_secret")).toBe(CLIENT_SECRET);
    const [client] = await sql.query<{ purpose: string }>(
      `SELECT s.purpose FROM mcp_oauth_client c JOIN vault_secret s ON s.id = c.client_secret_id
        WHERE c.client_id = 'dcr-confidencial'`,
    );
    expect(client?.purpose).toBe("connector");
  });

  test("sem CIMD nem DCR: pede cliente manual, e o cliente do dono passa a valer", async () => {
    const server = oauthServer("manual", { dcr: false });
    const created = decodeConnectorCreated((await createConnector("Manual", server.mcp)).json());
    const id = created.connector.id;
    expect((await authorize(id)).status).toBe(409);
    const pending = decodeConnector((await api("GET", `/connectors/${id}`)).json());
    expect(pending).toMatchObject({ state: "pending_auth", errorCode: "manual_client_required" });

    // O dono guarda o cliente no Vault (finalidade `connector`, concessão ao projeto) e liga ao conector.
    const secretId = await sql.transaction((tx) =>
      sealConnectorSecret(tx, socket, {
        workspaceId: ws,
        projectId: project,
        name: "cliente manual",
        type: "custom",
        value: JSON.stringify({ client_id: "cliente-do-dono", client_secret: CLIENT_SECRET }),
      }),
    );
    const bound = await api("POST", `/connectors/${id}/api-key`, { secretId, version: pending.version });
    expect(bound.status).toBe(200);
    expect(decodeConnector(bound.json()).errorCode).toBeUndefined();

    const started = await authorize(id);
    if (started.status !== 200) throw new Error("authorize");
    expect(started.clientId).toBe("cliente-do-dono");
    expect((await callback(`code=codigo-ok&state=${started.state}`)).status).toBe(200);
    expect(server.tokenCalls.at(-1)?.get("client_secret")).toBe(CLIENT_SECRET);
    expect((await connectorRow(id))?.state).toBe("ok");
  });

  test("state repetido, expirado, desconhecido, de conector removido ou de outro emissor é recusado", async () => {
    const server = oauthServer("estados");
    const id = decodeConnectorCreated((await createConnector("Estados", server.mcp)).json()).connector.id;

    // Expirado (10 min).
    const old = await authorize(id);
    if (old.status !== 200) throw new Error("authorize");
    clock += 10 * 60 * 1000 + 1;
    expect((await callback(`code=codigo-ok&state=${old.state}`)).status).toBe(410);
    // E continua consumido.
    expect((await callback(`code=codigo-ok&state=${old.state}`)).status).toBe(400);

    // Desconhecido ou fora do formato.
    expect((await callback(`code=codigo-ok&state=${"A".repeat(43)}`)).status).toBe(400);
    expect((await callback("code=codigo-ok&state=curto")).status).toBe(400);
    expect((await callback("code=codigo-ok")).status).toBe(400);

    // Uma autorização nova invalida a anterior.
    const first = await authorize(id);
    const second = await authorize(id);
    if (first.status !== 200 || second.status !== 200) throw new Error("authorize");
    expect((await callback(`code=codigo-ok&state=${first.state}`)).status).toBe(400);

    // `iss` de outro emissor (RFC 9207).
    expect(
      (await callback(`code=codigo-ok&state=${second.state}&iss=${encodeURIComponent("https://outro.servico.com")}`))
        .status,
    ).toBe(400);
    expect((await connectorRow(id))?.error_code).toBe("oauth_issuer_mismatch");

    // Recusa na tela de consentimento: sem texto do provedor.
    const denied = await authorize(id);
    if (denied.status !== 200) throw new Error("authorize");
    const page = await callback(`error=access_denied&error_description=${PROVIDER_TEXT}&state=${denied.state}`);
    expect(page.status).toBe(400);
    expect(page.text).not.toContain(PROVIDER_TEXT);
    expect((await connectorRow(id))?.error_code).toBe("oauth_denied");

    // Código recusado pelo endpoint de token.
    const wrong = await authorize(id);
    if (wrong.status !== 200) throw new Error("authorize");
    expect((await callback(`code=codigo-errado&state=${wrong.state}`)).status).toBe(400);
    expect((await connectorRow(id))?.error_code).toBe("oauth_exchange_failed");

    // Conector removido.
    const pending = await authorize(id);
    if (pending.status !== 200) throw new Error("authorize");
    expect((await api("DELETE", `/connectors/${id}`)).status).toBe(204);
    expect((await callback(`code=codigo-ok&state=${pending.state}`)).status).toBe(400);
    expect((await connectorRow(id))?.secret_id ?? null).toBeNull();
  });

  test("Vault fora: falha fechada, sem efeito parcial", async () => {
    const server = oauthServer("vault-fora");
    const id = decodeConnectorCreated((await createConnector("Vault fora", server.mcp)).json()).connector.id;
    vaultDown = true;
    expect((await api("POST", `/connectors/${id}/authorize`)).status).toBe(503);
    expect(await sql.query("SELECT 1 FROM mcp_oauth_flow WHERE connector_id = $1", [id])).toEqual([]);
    // Nem o cliente registrado fica gravado: a transação inteira é desfeita.
    expect(await sql.query("SELECT 1 FROM mcp_oauth_client WHERE client_id = 'dcr-vault-fora'")).toEqual([]);
    vaultDown = false;
    const started = await authorize(id);
    if (started.status !== 200) throw new Error("authorize");
    vaultDown = true;
    expect((await callback(`code=codigo-ok&state=${started.state}`)).status).toBe(503);
    expect((await connectorRow(id))?.state).toBe("pending_auth");
  });
});

describe("rotas de conectores", () => {
  test("servidor aberto fica pronto; servidor com chave pede chave de finalidade connector", async () => {
    handlers.set("POST https://pronto.servico.com/mcp", () => Response.json({ jsonrpc: "2.0", id: 1, result: {} }));
    const open = await createConnector("Pronto", "https://pronto.servico.com/mcp#fragmento");
    expect(open.status).toBe(201);
    expect(decodeConnectorCreated(open.json())).toMatchObject({
      next: "ready",
      connector: { state: "ok", authKind: "none", url: "https://pronto.servico.com/mcp", toolCount: 0 },
    });

    handlers.set("POST https://com-chave.servico.com/mcp", () => new Response(null, { status: 401 }));
    const keyed = decodeConnectorCreated(
      (await createConnector("Com chave", "https://com-chave.servico.com/mcp")).json(),
    );
    expect(keyed).toMatchObject({ next: "api_key", connector: { state: "pending_auth", authKind: "api_key" } });
    const id = keyed.connector.id;

    // Segredo de outra finalidade, sem concessão ao projeto ou inexistente: recusado.
    const env = crypto.randomUUID();
    await sql.query(
      "INSERT INTO vault_secret (id, workspace_id, name, type, purpose, ciphertext) VALUES ($1, $2, 'env', 'api_key', 'environment', 'x')",
      [env, ws],
    );
    await sql.query(
      "INSERT INTO vault_grant (workspace_id, secret_id, purpose, project_id) VALUES ($1, $2, 'environment', $3)",
      [ws, env, project],
    );
    const ungranted = await sql.transaction((tx) =>
      sealConnectorSecret(tx, socket, {
        workspaceId: ws,
        projectId: null,
        name: "sem",
        type: "custom",
        value: API_KEY,
      }),
    );
    for (const secretId of [env, ungranted, crypto.randomUUID()])
      expect((await api("POST", `/connectors/${id}/api-key`, { secretId, version: 1 })).status).toBe(400);

    // O dono cria a chave pelo Vault com a finalidade `connector`: só concessão a projeto.
    for (const access of [{ ade: true }, { allBots: true }, { botIds: [crypto.randomUUID()] }])
      expect(
        (
          await api("POST", "/secrets", {
            name: "chave",
            type: "api_key",
            purpose: "connector",
            value: API_KEY,
            access: { projectIds: [project], ...access },
          })
        ).status,
      ).toBe(400);
    expect(
      (await api("POST", "/secrets", { name: "x", type: "api_key", purpose: "environment", value: API_KEY })).status,
    ).toBe(400);
    const created = await api("POST", "/secrets", {
      name: "chave",
      type: "api_key",
      purpose: "connector",
      value: API_KEY,
      access: { projectIds: [project] },
    });
    expect(created.status).toBe(201);
    const secretId = String(created.json().id);
    const [stored] = await sql.query<{ purpose: string }>("SELECT purpose FROM vault_secret WHERE id = $1", [secretId]);
    expect(stored?.purpose).toBe("connector");
    expect((await api("POST", `/connectors/${id}/api-key`, { secretId, version: 2 })).status).toBe(409);
    const bound = await api("POST", `/connectors/${id}/api-key`, { secretId, version: 1 });
    expect(bound.status).toBe(200);
    expect(decodeConnector(bound.json()).state).toBe("ok");
    expect(await connectorCredential({ client: sql, socket, fetch: guarded }, ws, id)).toEqual({
      ok: true,
      authorization: `Bearer ${API_KEY}`,
    });
  });

  test("slug repetido dá 409; nome inválido, corpo extra e chave ausente dão 400", async () => {
    handlers.set("POST https://repetido.servico.com/mcp", () => Response.json({}));
    expect((await createConnector("Repetido", "https://repetido.servico.com/mcp")).status).toBe(201);
    expect((await createConnector("repetido!", "https://repetido.servico.com/mcp")).status).toBe(409);
    expect((await createConnector("   ", "https://repetido.servico.com/mcp")).status).toBe(400);
    expect((await createConnector("x".repeat(61), "https://repetido.servico.com/mcp")).status).toBe(400);
    expect(
      (await api("POST", `/projects/${project}/connectors`, { name: "a", url: "https://a.servico.com", x: 1 })).status,
    ).toBe(400);
    expect(
      (await api("POST", `/projects/${project}/connectors`, { name: "Sem chave", url: "https://a.servico.com" }, null))
        .status,
    ).toBe(400);
    const anonymous = await app.request(`/api/v1/projects/${project}/connectors`);
    expect(anonymous.status).toBe(401);
  });

  test("idempotência: mesma chave devolve o mesmo resultado; corpo diferente dá 409; autorizar não se repete", async () => {
    handlers.set("POST https://idem.servico.com/mcp", () => Response.json({}));
    const key = crypto.randomUUID();
    const first = await api(
      "POST",
      `/projects/${project}/connectors`,
      { name: "Idem", url: "https://idem.servico.com/mcp" },
      key,
    );
    const probes = calls.filter((c) => c.url === "https://idem.servico.com/mcp").length;
    const second = await api(
      "POST",
      `/projects/${project}/connectors`,
      { name: "Idem", url: "https://idem.servico.com/mcp" },
      key,
    );
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.json()).toEqual(first.json());
    // A repetição não sonda de novo.
    expect(calls.filter((c) => c.url === "https://idem.servico.com/mcp").length).toBe(probes);
    expect(
      (
        await api(
          "POST",
          `/projects/${project}/connectors`,
          { name: "Outro", url: "https://idem.servico.com/mcp" },
          key,
        )
      ).status,
    ).toBe(409);

    const server = oauthServer("idem-oauth");
    const id = decodeConnectorCreated((await createConnector("Idem OAuth", server.mcp)).json()).connector.id;
    const authKey = crypto.randomUUID();
    expect((await api("POST", `/connectors/${id}/authorize`, undefined, authKey)).status).toBe(200);
    // A URL com o `state` é credencial de uso único: a chave repetida não a devolve de novo.
    const repeated = await api("POST", `/connectors/${id}/authorize`, undefined, authKey);
    expect(repeated.status).toBe(409);
    expect(repeated.text).not.toContain("authorizeUrl");
    const [saved] = await sql.query<{ response: unknown }>("SELECT response FROM idempotency_key WHERE key = $1", [
      authKey,
    ]);
    expect(JSON.stringify(saved?.response)).not.toContain("state");
  });

  test("PATCH com versão: 409 em divergência; desligar e religar; remover; lista com cursor", async () => {
    handlers.set("POST https://editar.servico.com/mcp", () => Response.json({}));
    const created = decodeConnectorCreated((await createConnector("Editar", "https://editar.servico.com/mcp")).json());
    const id = created.connector.id;
    expect((await api("PATCH", `/connectors/${id}`, { version: 99, name: "Outro nome" })).status).toBe(409);
    expect((await api("PATCH", `/connectors/${id}`, { version: 1 })).status).toBe(400);
    const renamed = decodeConnector(
      (await api("PATCH", `/connectors/${id}`, { version: 1, name: "Outro nome" })).json(),
    );
    expect(renamed).toMatchObject({ name: "Outro nome", slug: "editar", version: 2 });
    const off = decodeConnector((await api("PATCH", `/connectors/${id}`, { version: 2, enabled: false })).json());
    expect(off.state).toBe("disabled");
    const on = decodeConnector((await api("PATCH", `/connectors/${id}`, { version: 3, enabled: true })).json());
    expect(on.state).toBe("ok");

    // Lista paginada com cursor ligado ao projeto.
    const page1 = (await api("GET", `/projects/${project}/connectors?limit=2`)).json() as {
      items: { id: string }[];
      nextCursor: string | null;
    };
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = (await api("GET", `/projects/${project}/connectors?limit=100&after=${page1.nextCursor}`)).json() as {
      items: { id: string }[];
    };
    expect(page2.items.some((i) => page1.items.some((j) => j.id === i.id))).toBe(false);
    const otherProject = crypto.randomUUID();
    await sql.query("INSERT INTO project (workspace_id, id, name) VALUES ($1, $2, 'Outro projeto')", [
      ws,
      otherProject,
    ]);
    expect((await api("GET", `/projects/${otherProject}/connectors?after=${page1.nextCursor}`)).status).toBe(400);

    expect((await api("DELETE", `/connectors/${id}`)).status).toBe(204);
    expect((await api("GET", `/connectors/${id}`)).status).toBe(404);
    expect((await api("PATCH", `/connectors/${id}`, { version: 5, name: "x" })).status).toBe(404);
    const all = (await api("GET", `/projects/${project}/connectors?limit=100`)).json() as { items: { id: string }[] };
    expect(all.items.some((i) => i.id === id)).toBe(false);
    // O slug volta a ficar livre.
    expect((await createConnector("Editar", "https://editar.servico.com/mcp")).status).toBe(201);
  });

  test("isolamento por projeto e por workspace", async () => {
    handlers.set("POST https://isolado.servico.com/mcp", () => Response.json({}));
    const projectB = crypto.randomUUID();
    await sql.query("INSERT INTO project (workspace_id, id, name) VALUES ($1, $2, 'Projeto B')", [ws, projectB]);
    const inB = decodeConnectorCreated(
      (await createConnector("Isolado", "https://isolado.servico.com/mcp", projectB)).json(),
    );
    // O mesmo slug pode existir em outro projeto.
    expect((await createConnector("Isolado", "https://isolado.servico.com/mcp")).status).toBe(201);
    const listA = (await api("GET", `/projects/${project}/connectors?limit=100`)).json() as {
      items: { id: string; projectId: string }[];
    };
    expect(listA.items.every((i) => i.projectId === project)).toBe(true);
    expect(listA.items.some((i) => i.id === inB.connector.id)).toBe(false);

    // Outro workspace: projeto e conector invisíveis para este dispositivo.
    const [other] = await sql.query<{ id: string }>("INSERT INTO workspace (name) VALUES ('Outro') RETURNING id");
    const foreignProject = crypto.randomUUID();
    await sql.query("INSERT INTO project (workspace_id, id, name) VALUES ($1, $2, 'Alheio')", [
      other?.id,
      foreignProject,
    ]);
    const [foreign] = await sql.query<{ id: string }>(
      `INSERT INTO mcp_connector (workspace_id, project_id, name, slug, url, auth_kind, state)
       VALUES ($1, $2, 'Alheio', 'alheio', 'https://alheio.servico.com/mcp', 'none', 'ok') RETURNING id`,
      [other?.id, foreignProject],
    );
    expect((await api("GET", `/projects/${foreignProject}/connectors`)).status).toBe(404);
    expect((await createConnector("Invasor", "https://isolado.servico.com/mcp", foreignProject)).status).toBe(404);
    for (const [method, path, body] of [
      ["GET", `/connectors/${foreign?.id}`, undefined],
      ["PATCH", `/connectors/${foreign?.id}`, { version: 1, name: "x" }],
      ["DELETE", `/connectors/${foreign?.id}`, undefined],
      ["POST", `/connectors/${foreign?.id}/authorize`, undefined],
      ["POST", `/connectors/${foreign?.id}/api-key`, { secretId: crypto.randomUUID(), version: 1 }],
    ] as const)
      expect((await api(method, path, body)).status).toBe(404);
    expect(await connectorCredential({ client: sql, socket, fetch: guarded }, ws, foreign?.id ?? "")).toEqual({
      ok: false,
      code: "not_found",
    });

    // Projeto arquivado não recebe conector novo.
    await sql.query("UPDATE project SET archived_at = now() WHERE id = $1", [projectB]);
    expect((await createConnector("Arquivado", "https://isolado.servico.com/mcp", projectB)).status).toBe(404);
  });
});

describe("documento CIMD e trilhas", () => {
  test("listener público serve o documento CIMD com client_id igual à própria URL", async () => {
    const urls = connectorOAuthUrls(ORIGIN);
    expect(urls).toEqual({ redirectUri: REDIRECT, cimdUrl: CIMD_URL });
    expect(connectorOAuthUrls(ORIGIN, "https://publico.exemplo.test")?.cimdUrl).toBe(
      "https://publico.exemplo.test/webhooks/oauth/client-metadata.json",
    );
    expect(connectorOAuthUrls(undefined)).toBeNull();
    const receive = webhookListener(sql, socket, undefined, cimdDocument(urls));
    const res = await receive(new Request("http://localhost/webhooks/oauth/client-metadata.json"), "192.0.2.1");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      client_id: CIMD_URL,
      client_name: "disruptive",
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
    expect(
      (
        await receive(
          new Request("http://localhost/webhooks/oauth/client-metadata.json", { method: "POST" }),
          "192.0.2.1",
        )
      ).status,
    ).toBe(404);
    const without = webhookListener(sql, socket, undefined, null);
    expect(
      (await without(new Request("http://localhost/webhooks/oauth/client-metadata.json"), "192.0.2.1")).status,
    ).toBe(404);
  });

  test("eventos e auditoria sem segredo; cadeia íntegra; nada de token fora do Vault", async () => {
    const events = await sql.query<{ type: string; data: Record<string, unknown> }>(
      "SELECT type, data FROM workspace_event WHERE type = 'connector.changed'",
    );
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) expect(Object.keys(event.data).sort()).toEqual(["connectorId", "projectId", "state"]);
    const actions = new Set(
      (await sql.query<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'connector.%'")).map(
        (r) => r.action,
      ),
    );
    for (const action of [
      "connector.created",
      "connector.updated",
      "connector.disabled",
      "connector.enabled",
      "connector.removed",
      "connector.authorize.started",
      "connector.authorized",
      "connector.authorize.failed",
      "connector.authorize.denied",
      "connector.api_key.set",
      "connector.oauth_client.set",
      "connector.token.refreshed",
      "connector.token.expired",
    ])
      expect(actions.has(action)).toBe(true);
    expect((await verifyAuditChain(sql, ws)).ok).toBe(true);

    const dumps = [
      ...responses,
      JSON.stringify(await sql.query("SELECT * FROM workspace_event")),
      JSON.stringify(await sql.query("SELECT * FROM audit_log")),
      JSON.stringify(await sql.query("SELECT * FROM idempotency_key")),
      JSON.stringify(await sql.query("SELECT * FROM mcp_connector")),
      JSON.stringify(await sql.query("SELECT * FROM mcp_oauth_client")),
      JSON.stringify(await sql.query("SELECT * FROM mcp_oauth_flow")),
      JSON.stringify(await sql.query("SELECT * FROM vault_secret")),
    ];
    for (const dump of dumps) for (const s of SENTINELS) expect(dump).not.toContain(s);
  });
});
