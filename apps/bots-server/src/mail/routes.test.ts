// Testes obrigatórios das contas de e-mail (spec M4-02 §Testes obrigatórios 1, 4, 5, 7 e 8; issue #286): rotas, Vault,
// auditoria, isolamento, acesso dos bots e teste de conexão de ponta a ponta contra servidores IMAP e SMTP simulados.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  decodeMailAccount,
  decodeMailAccountCheckResult,
  decodeMailAccountList,
  decodeMailBotAccess,
  decodeMailBotAccessList,
} from "../../../../packages/contracts/src/bots/mail.ts";
import { createApp } from "../app.ts";
import { verifyAuditChain } from "../audit/chain.ts";
import { AttemptLimiter } from "../auth/limiter.ts";
import { hashToken, newSessionToken } from "../auth/session.ts";
import type { SqlClient } from "../db/client.ts";
import { loadMigrations, migrate } from "../db/migrate.ts";
import { PairingCodeHasher } from "../devices/pairing.ts";
import { RealtimeHub } from "../events/hub.ts";
import type { DnsResolve } from "../net/guarded-fetch.ts";
import { captureLogs, login, ORIGIN, pairDevice, setupDatabase } from "../testing/devices.ts";
import { testHasher } from "../testing/hasher.ts";
import {
  type FakeProxy,
  type FakeServer,
  makeTestCertificate,
  startFakeImap,
  startFakeProxy,
  startFakeSmtp,
  type TestCertificate,
} from "../testing/mail.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import type { VaultSocket } from "../vault/client.ts";
import { createMailChecker } from "./adapter.ts";
import { mailAccessFor } from "./store.ts";

const TIMEOUT = 60_000;
// Senhas sentinela: nunca podem aparecer em resposta, evento, auditoria, log ou tabela fora do Vault.
const PASSWORD = `sentinela-senha-de-app-${crypto.randomUUID()}`;
const WRONG = `sentinela-senha-errada-${crypto.randomUUID()}`;
const VAULT_TEXT = `sentinela-erro-do-vault-${crypto.randomUUID()}`;
const SENTINELS = [PASSWORD, WRONG, VAULT_TEXT];
const FACE = JSON.stringify({ color: "violet", accessory: "none" });
const BRAIN = JSON.stringify({ kind: "claude", model: "claude-sonnet-5-5" });

// ---------------------------------------------------------------------------------------------------------------
// Vault falso: guarda o valor fora do banco; o ciphertext é um envelope aleatório.

const envelopes = new Map<string, string>();
let vaultDown = false;
const socket: VaultSocket = async (op, id, type, data) => {
  if (vaultDown) throw new Error(VAULT_TEXT);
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
// Internet simulada: os servidores IMAP e SMTP ficam atrás de um proxy CONNECT falso.

const IMAP_IP = "142.250.79.42";
const SMTP_IP = "142.250.79.43";
const SILENT_IP = "142.250.79.50";
const resolve: DnsResolve = async (host) => {
  if (host === "imap.servico.com") return [{ address: IMAP_IP, family: 4 }];
  if (host === "smtp.servico.com") return [{ address: SMTP_IP, family: 4 }];
  if (host === "lento.servico.com") return [{ address: SILENT_IP, family: 4 }];
  if (host === "privado.servico.com") return [{ address: "10.0.0.7", family: 4 }];
  return [];
};

let certificate: TestCertificate;
let imap: FakeServer;
let silentImap: FakeServer;
let smtps: FakeServer;
let proxy: FakeProxy;

let sql: SqlClient;
let app: ReturnType<typeof createApp>;
let token: string;
let ws: string;
let project: string;
let otherProject: string;
let botA: string;
let botB: string;
let otherToken: string;
let otherBot: string;
const hub = new RealtimeHub();
const responses: string[] = [];
let logs: ReturnType<typeof captureLogs>;

async function api(
  method: string,
  path: string,
  body?: unknown,
  options: { key?: string | null; bearer?: string } = {},
) {
  const key = options.key === undefined ? crypto.randomUUID() : options.key;
  const headers: Record<string, string> = { authorization: `Bearer ${options.bearer ?? token}` };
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

/** Grava a senha de app no Vault pelo cartão de chave (finalidade `connector`, concessão ao projeto). */
async function storePassword(value: string, projectIds: string[] = [project]): Promise<string> {
  const res = await api("POST", "/secrets", {
    name: `senha ${crypto.randomUUID().slice(0, 8)}`,
    value,
    type: "custom",
    purpose: "connector",
    access: { projectIds },
  });
  if (res.status !== 201) throw new Error(`secret ${res.status} ${res.text}`);
  return res.json().id as string;
}

const accountBody = (secretId: string, overrides: Record<string, unknown> = {}) => ({
  label: "Caixa do dono",
  address: `Dono.${crypto.randomUUID().slice(0, 8)}@Servico.com`,
  imapHost: "imap.servico.com",
  smtpHost: "smtp.servico.com",
  smtpPort: 465,
  username: "dono@servico.com",
  secretId,
  ...overrides,
});

async function createAccount(overrides: Record<string, unknown> = {}, projectId = project) {
  const secretId = await storePassword(PASSWORD, [projectId]);
  const res = await api("POST", `/projects/${projectId}/mail-accounts`, accountBody(secretId, overrides));
  if (res.status !== 201) throw new Error(`account ${res.status} ${res.text}`);
  return { account: decodeMailAccount(res.json()), secretId };
}

async function auditActions(): Promise<string[]> {
  const rows = await sql.query<{ action: string }>(
    "SELECT action FROM audit_log WHERE workspace_id = $1 ORDER BY seq",
    [ws],
  );
  return rows.map((r) => r.action);
}

async function seedBot(workspaceId: string, name: string, projectId?: string): Promise<string> {
  const [bot] = await sql.query<{ id: string }>(
    "INSERT INTO bot (workspace_id, name, face, brain) VALUES ($1, $2, $3::jsonb, $4::jsonb) RETURNING id",
    [workspaceId, name, FACE, BRAIN],
  );
  if (!bot) throw new Error("bot");
  if (projectId)
    await sql.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [
      workspaceId,
      bot.id,
      projectId,
    ]);
  return bot.id;
}

beforeAll(async () => {
  certificate = makeTestCertificate(["imap.servico.com", "smtp.servico.com", "lento.servico.com"]);
  imap = await startFakeImap({ certificate, password: PASSWORD });
  silentImap = await startFakeImap({ certificate, password: PASSWORD, silent: true });
  smtps = await startFakeSmtp({ certificate, password: PASSWORD, mode: "implicit" });
  proxy = await startFakeProxy();
  proxy.route(`${IMAP_IP}:993`, imap.port);
  proxy.route(`${SILENT_IP}:993`, silentImap.port);
  proxy.route(`${SMTP_IP}:465`, smtps.port);

  ({ client: sql } = await setupDatabase());
  const limiter = new AttemptLimiter();
  app = createApp({
    isReady: async () => true,
    auth: { client: sql, hasher: testHasher, webOrigin: ORIGIN, limiter },
    devices: { client: sql, hub, webOrigin: ORIGIN, limiter, codeHasher: new PairingCodeHasher() },
    vault: { client: sql, webOrigin: ORIGIN, socket },
    mail: {
      client: sql,
      webOrigin: ORIGIN,
      socket,
      hub,
      checker: createMailChecker({ proxy: proxy.url, resolve, ca: certificate.cert, timeoutMs: 1_500 }),
    },
  });
  ({ token } = await pairDevice(app, await login(app)));
  const [row] = await sql.query<{ workspace_id: string; id: string }>(
    "SELECT workspace_id, id FROM project WHERE personal",
  );
  if (!row) throw new Error("Pessoal");
  ws = row.workspace_id;
  project = row.id;
  const [second] = await sql.query<{ id: string }>(
    "INSERT INTO project (workspace_id, name) VALUES ($1, 'Outro projeto') RETURNING id",
    [ws],
  );
  if (!second) throw new Error("projeto");
  otherProject = second.id;
  botA = await seedBot(ws, "Ana", project);
  botB = await seedBot(ws, "Bia", otherProject);

  // Outro workspace, com dispositivo, projeto e bot próprios.
  const [other] = await sql.query<{ id: string }>("INSERT INTO workspace (name) VALUES ('Vizinho') RETURNING id");
  if (!other) throw new Error("workspace");
  const [member] = await sql.query<{ id: string }>(
    "INSERT INTO member (workspace_id, email, role) VALUES ($1, 'vizinho@exemplo.test', 'owner') RETURNING id",
    [other.id],
  );
  const [otherProj] = await sql.query<{ id: string }>(
    "INSERT INTO project (workspace_id, name, personal) VALUES ($1, 'Pessoal', true) RETURNING id",
    [other.id],
  );
  otherBot = await seedBot(other.id, "Vizinho", otherProj?.id);
  otherToken = newSessionToken();
  await sql.query(
    "INSERT INTO device (workspace_id, member_id, label, kind, token_hash) VALUES ($1, $2, 'PC', 'desktop', $3)",
    [other.id, member?.id, hashToken(otherToken)],
  );
  logs = captureLogs();
}, TIMEOUT);

afterAll(async () => {
  logs?.restore();
  await Promise.all([imap, silentImap, smtps, proxy].map((s) => s?.close()));
  await sql?.close();
});

// ---------------------------------------------------------------------------------------------------------------

describe("contas", () => {
  test("cria a conta com o segredo do Vault; a resposta não traz senha nem secretId", async () => {
    const secretId = await storePassword(PASSWORD);
    const res = await api(
      "POST",
      `/projects/${project}/mail-accounts`,
      accountBody(secretId, { address: "  Contato@Servico.COM " }),
    );
    expect(res.status).toBe(201);
    const account = decodeMailAccount(res.json());
    expect(account).toMatchObject({
      projectId: project,
      address: "contato@servico.com",
      imapPort: 993,
      smtpPort: 465,
      state: "unchecked",
      version: 1,
    });
    expect(res.text).not.toContain(secretId);
    expect(res.text).not.toContain("secret");

    const list = decodeMailAccountList((await api("GET", `/projects/${project}/mail-accounts`)).json());
    expect(list.items.map((a) => a.id)).toContain(account.id);
    const [event] = await sql.query<{ data: Record<string, unknown> }>(
      "SELECT data FROM workspace_event WHERE workspace_id = $1 AND type = 'mail-account.changed' ORDER BY seq DESC",
      [ws],
    );
    expect(event?.data).toEqual({ accountId: account.id, projectId: project, state: "unchecked" });
    expect((await auditActions()).at(-1)).toBe("mail.account.created");
  });

  test("host privado, segredo sem concessão ao projeto, de outra finalidade e projeto desconhecido são recusados", async () => {
    const secretId = await storePassword(PASSWORD);
    for (const host of ["10.0.0.7", "localhost", "mail.internal", "100.101.102.103", "169.254.169.254", "imap.x:143"]) {
      expect(
        (await api("POST", `/projects/${project}/mail-accounts`, accountBody(secretId, { imapHost: host }))).status,
      ).toBe(400);
      expect(
        (await api("POST", `/projects/${project}/mail-accounts`, accountBody(secretId, { smtpHost: host }))).status,
      ).toBe(400);
    }
    expect(
      (await api("POST", `/projects/${project}/mail-accounts`, accountBody(secretId, { smtpPort: 25 }))).status,
    ).toBe(400);
    // Concessão a outro projeto.
    const elsewhere = await storePassword(PASSWORD, [otherProject]);
    expect((await api("POST", `/projects/${project}/mail-accounts`, accountBody(elsewhere))).status).toBe(400);
    // Segredo comum (sem finalidade `connector`).
    const plain = await api("POST", "/secrets", {
      name: "comum",
      value: PASSWORD,
      type: "custom",
      access: { projectIds: [project] },
    });
    expect(plain.status).toBe(201);
    expect(
      (await api("POST", `/projects/${project}/mail-accounts`, accountBody(plain.json().id as string))).status,
    ).toBe(400);
    // Projeto inexistente.
    expect((await api("POST", `/projects/${crypto.randomUUID()}/mail-accounts`, accountBody(secretId))).status).toBe(
      404,
    );
    // Endereço repetido no projeto.
    const body = accountBody(secretId);
    expect((await api("POST", `/projects/${project}/mail-accounts`, body)).status).toBe(201);
    expect(
      (await api("POST", `/projects/${project}/mail-accounts`, { ...body, address: body.address.toUpperCase() }))
        .status,
    ).toBe(409);
  });

  test("idempotência: a mesma chave devolve a mesma resposta; corpo diferente na mesma chave dá 409", async () => {
    const secretId = await storePassword(PASSWORD);
    const key = crypto.randomUUID();
    const body = accountBody(secretId);
    const first = await api("POST", `/projects/${project}/mail-accounts`, body, { key });
    const again = await api("POST", `/projects/${project}/mail-accounts`, body, { key });
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(JSON.parse(again.text)).toEqual(JSON.parse(first.text));
    const [count] = await sql.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM mail_account WHERE workspace_id = $1 AND address = $2",
      [ws, body.address.toLowerCase()],
    );
    expect(count?.n).toBe(1);
    expect((await api("POST", `/projects/${project}/mail-accounts`, { ...body, label: "Outra" }, { key })).status).toBe(
      409,
    );
    expect((await api("POST", `/projects/${project}/mail-accounts`, body, { key: null })).status).toBe(400);
  });

  test("PATCH com versão velha dá 409; mudar a conexão volta para unchecked; desligar bloqueia o teste", async () => {
    const { account } = await createAccount();
    const renamed = await api("PATCH", `/mail-accounts/${account.id}`, { version: 1, label: "Novo nome" });
    expect(renamed.status).toBe(200);
    expect(decodeMailAccount(renamed.json())).toMatchObject({ label: "Novo nome", version: 2 });
    expect((await api("PATCH", `/mail-accounts/${account.id}`, { version: 1, label: "Velho" })).status).toBe(409);
    expect((await api("PATCH", `/mail-accounts/${account.id}`, { version: 2, imapHost: "10.0.0.7" })).status).toBe(400);
    expect((await api("PATCH", `/mail-accounts/${account.id}`, { version: 2 })).status).toBe(400);

    expect(decodeMailAccountCheckResult((await api("POST", `/mail-accounts/${account.id}/check`)).json()).state).toBe(
      "ok",
    );
    const moved = decodeMailAccount(
      (await api("PATCH", `/mail-accounts/${account.id}`, { version: 3, smtpPort: 587 })).json(),
    );
    expect(moved).toMatchObject({ state: "unchecked", smtpPort: 587 });

    const off = decodeMailAccount(
      (await api("PATCH", `/mail-accounts/${account.id}`, { version: moved.version, enabled: false })).json(),
    );
    expect(off.state).toBe("disabled");
    expect((await api("POST", `/mail-accounts/${account.id}/check`)).status).toBe(409);
    const on = decodeMailAccount(
      (await api("PATCH", `/mail-accounts/${account.id}`, { version: off.version, enabled: true })).json(),
    );
    expect(on.state).toBe("unchecked");
    const actions = await auditActions();
    expect(actions).toContain("mail.account.disabled");
    expect(actions).toContain("mail.account.enabled");
  });

  test("DELETE remove a conta e o acesso dos bots; a senha continua no Vault", async () => {
    const { account, secretId } = await createAccount();
    expect(
      (
        await api("PUT", `/mail-accounts/${account.id}/bots/${botA}`, {
          version: 0,
          canRead: true,
          canSend: false,
          recipients: [],
        })
      ).status,
    ).toBe(200);
    expect((await api("DELETE", `/mail-accounts/${account.id}`)).status).toBe(204);
    expect((await api("GET", `/mail-accounts/${account.id}`)).status).toBe(404);
    expect((await api("POST", `/mail-accounts/${account.id}/check`)).status).toBe(404);
    const [access] = await sql.query("SELECT 1 FROM mail_bot_access WHERE account_id = $1", [account.id]);
    expect(access).toBeUndefined();
    const [secret] = await sql.query<{ revoked_at: Date | null }>("SELECT revoked_at FROM vault_secret WHERE id = $1", [
      secretId,
    ]);
    expect(secret?.revoked_at).toBeNull();
    expect((await auditActions()).at(-1)).toBe("mail.account.removed");
  });
});

describe("teste de conexão", () => {
  test("sucesso: abre a senha no Vault com auditoria, fala com IMAP e SMTP simulados e grava ok", async () => {
    const { account } = await createAccount();
    imap.commands.length = 0;
    const res = await api("POST", `/mail-accounts/${account.id}/check`, {});
    expect(res.status).toBe(200);
    const result = decodeMailAccountCheckResult(res.json());
    expect(result).toMatchObject({ state: "ok", version: 2 });
    expect(result.errorCode).toBeUndefined();
    expect(imap.commands.some((c) => c.includes(" EXAMINE "))).toBe(true);
    expect(imap.commands.some((c) => c.includes(" SELECT "))).toBe(false);
    const actions = await auditActions();
    expect(actions.slice(-2)).toEqual(["vault.read", "mail.account.checked"]);
    const [audit] = await sql.query<{ purpose: string; result: string }>(
      "SELECT purpose, result FROM audit_log WHERE workspace_id = $1 ORDER BY seq DESC LIMIT 1",
      [ws],
    );
    expect(audit).toEqual({ purpose: "check.ok", result: "succeeded" });
    const fresh = decodeMailAccount((await api("GET", `/mail-accounts/${account.id}`)).json());
    expect(fresh).toMatchObject({ state: "ok", version: 2 });
    expect(fresh.lastCheckedAt).toBeDefined();
  });

  test("credencial errada: invalid com auth_failed", async () => {
    const secretId = await storePassword(WRONG);
    const res = await api("POST", `/projects/${project}/mail-accounts`, accountBody(secretId));
    const account = decodeMailAccount(res.json());
    const result = decodeMailAccountCheckResult((await api("POST", `/mail-accounts/${account.id}/check`)).json());
    expect(result).toMatchObject({ state: "invalid", errorCode: "auth_failed" });
    const [audit] = await sql.query<{ purpose: string; result: string }>(
      "SELECT purpose, result FROM audit_log WHERE workspace_id = $1 ORDER BY seq DESC LIMIT 1",
      [ws],
    );
    expect(audit).toEqual({ purpose: "check.auth_failed", result: "failed" });
  });

  test("timeout: servidor que não responde dá unavailable com timeout", async () => {
    const { account } = await createAccount({ imapHost: "lento.servico.com" });
    const result = decodeMailAccountCheckResult((await api("POST", `/mail-accounts/${account.id}/check`)).json());
    expect(result).toMatchObject({ state: "unavailable", errorCode: "timeout" });
  }, 15_000);

  test("host que resolve para endereço privado é bloqueado sem conexão", async () => {
    const { account } = await createAccount({ smtpHost: "privado.servico.com" });
    proxy.targets.length = 0;
    const result = decodeMailAccountCheckResult((await api("POST", `/mail-accounts/${account.id}/check`)).json());
    expect(result).toMatchObject({ state: "unavailable", errorCode: "blocked" });
    expect(proxy.targets).toEqual([]);
  });

  test("segredo revogado dá auth_failed; Vault fora do ar dá 503 sem vazar o erro", async () => {
    const { account, secretId } = await createAccount();
    vaultDown = true;
    const down = await api("POST", `/mail-accounts/${account.id}/check`);
    vaultDown = false;
    expect(down.status).toBe(503);
    expect(down.text).not.toContain(VAULT_TEXT);
    expect((await api("DELETE", `/secrets/${secretId}`)).status).toBe(204);
    const result = decodeMailAccountCheckResult((await api("POST", `/mail-accounts/${account.id}/check`)).json());
    expect(result).toMatchObject({ state: "invalid", errorCode: "auth_failed" });
  });

  test("repetir a chave do teste devolve o mesmo resultado sem conectar de novo", async () => {
    const { account } = await createAccount();
    const key = crypto.randomUUID();
    const first = await api("POST", `/mail-accounts/${account.id}/check`, undefined, { key });
    proxy.targets.length = 0;
    const again = await api("POST", `/mail-accounts/${account.id}/check`, undefined, { key });
    expect(again.status).toBe(200);
    expect(JSON.parse(again.text)).toEqual(JSON.parse(first.text));
    expect(proxy.targets).toEqual([]);
  });
});

describe("acesso dos bots", () => {
  test("grava com versão 0, recusa versão velha e destinatário inválido, lista só bots com vínculo ativo", async () => {
    const { account } = await createAccount();
    const empty = decodeMailBotAccessList((await api("GET", `/mail-accounts/${account.id}/bots`)).json());
    expect(empty.items).toEqual([{ botId: botA, canRead: false, canSend: false, recipients: [], version: 0 }]);

    const put = await api("PUT", `/mail-accounts/${account.id}/bots/${botA}`, {
      version: 0,
      canRead: true,
      canSend: true,
      recipients: ["Cliente@Exemplo.com", "@fornecedor.com.br", "cliente@exemplo.com"],
    });
    expect(put.status).toBe(200);
    expect(decodeMailBotAccess(put.json())).toEqual({
      botId: botA,
      canRead: true,
      canSend: true,
      recipients: ["@fornecedor.com.br", "cliente@exemplo.com"],
      version: 1,
    });
    const [audit] = await sql.query<{ action: string; purpose: string; bot_id: string }>(
      "SELECT action, purpose, bot_id FROM audit_log WHERE workspace_id = $1 ORDER BY seq DESC LIMIT 1",
      [ws],
    );
    expect(audit).toEqual({ action: "mail.access.updated", purpose: "read.send.r2", bot_id: botA });
    expect(
      (
        await api("PUT", `/mail-accounts/${account.id}/bots/${botA}`, {
          version: 0,
          canRead: true,
          canSend: false,
          recipients: [],
        })
      ).status,
    ).toBe(409);
    for (const bad of ["@*.exemplo.com", "*.exemplo.com", "sem-arroba", "a@b", "a b@exemplo.com"])
      expect(
        (
          await api("PUT", `/mail-accounts/${account.id}/bots/${botA}`, {
            version: 1,
            canRead: true,
            canSend: true,
            recipients: [bad],
          })
        ).status,
      ).toBe(400);

    const effective = await mailAccessFor(sql, {
      workspaceId: ws,
      accountId: account.id,
      botId: botA,
      projectId: project,
    });
    expect(effective).toMatchObject({
      canRead: true,
      canSend: true,
      recipients: ["@fornecedor.com.br", "cliente@exemplo.com"],
    });
  });

  test("bot de outro projeto ou de outro workspace não recebe acesso", async () => {
    const { account } = await createAccount();
    // Bia só está no outro projeto.
    expect(
      (
        await api("PUT", `/mail-accounts/${account.id}/bots/${botB}`, {
          version: 0,
          canRead: true,
          canSend: false,
          recipients: [],
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api("PUT", `/mail-accounts/${account.id}/bots/${otherBot}`, {
          version: 0,
          canRead: true,
          canSend: false,
          recipients: [],
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api("PUT", `/mail-accounts/${account.id}/bots/${crypto.randomUUID()}`, {
          version: 0,
          canRead: true,
          canSend: false,
          recipients: [],
        })
      ).status,
    ).toBe(404);
    expect(
      await mailAccessFor(sql, { workspaceId: ws, accountId: account.id, botId: botB, projectId: otherProject }),
    ).toBeNull();
  });

  test("vínculo removido: o bot some da lista, perde o acesso efetivo e não pode ser regravado", async () => {
    const { account } = await createAccount();
    const carla = await seedBot(ws, "Carla", project);
    expect(
      (
        await api("PUT", `/mail-accounts/${account.id}/bots/${carla}`, {
          version: 0,
          canRead: true,
          canSend: false,
          recipients: [],
        })
      ).status,
    ).toBe(200);
    expect(
      await mailAccessFor(sql, { workspaceId: ws, accountId: account.id, botId: carla, projectId: project }),
    ).not.toBeNull();
    // A conta não vale fora do projeto dela.
    expect(
      await mailAccessFor(sql, { workspaceId: ws, accountId: account.id, botId: carla, projectId: otherProject }),
    ).toBeNull();

    await sql.query(
      "UPDATE bot_project SET removed_at = now() WHERE workspace_id = $1 AND bot_id = $2 AND project_id = $3",
      [ws, carla, project],
    );
    const list = decodeMailBotAccessList((await api("GET", `/mail-accounts/${account.id}/bots`)).json());
    expect(list.items.map((i) => i.botId)).not.toContain(carla);
    expect(
      await mailAccessFor(sql, { workspaceId: ws, accountId: account.id, botId: carla, projectId: project }),
    ).toBeNull();
    expect(
      (
        await api("PUT", `/mail-accounts/${account.id}/bots/${carla}`, {
          version: 1,
          canRead: true,
          canSend: true,
          recipients: [],
        })
      ).status,
    ).toBe(404);
  });
});

describe("isolamento e segredo", () => {
  test("outro workspace não vê, não muda, não testa e não lista as contas deste", async () => {
    const { account } = await createAccount();
    const as = { bearer: otherToken };
    expect((await api("GET", `/mail-accounts/${account.id}`, undefined, as)).status).toBe(404);
    expect((await api("PATCH", `/mail-accounts/${account.id}`, { version: 1, label: "x" }, as)).status).toBe(404);
    expect((await api("POST", `/mail-accounts/${account.id}/check`, undefined, as)).status).toBe(404);
    expect((await api("GET", `/mail-accounts/${account.id}/bots`, undefined, as)).status).toBe(404);
    expect((await api("DELETE", `/mail-accounts/${account.id}`, undefined, as)).status).toBe(404);
    expect((await api("GET", `/projects/${project}/mail-accounts`, undefined, as)).status).toBe(404);
    const secretId = await storePassword(PASSWORD);
    expect((await api("POST", `/projects/${project}/mail-accounts`, accountBody(secretId), as)).status).toBe(404);
    // Sem dispositivo.
    expect((await api("GET", `/mail-accounts/${account.id}`, undefined, { bearer: "x" })).status).toBe(401);
  });

  test("conta de um projeto não aparece na lista do outro", async () => {
    const { account } = await createAccount({}, otherProject);
    const list = decodeMailAccountList((await api("GET", `/projects/${project}/mail-accounts`)).json());
    expect(list.items.map((a) => a.id)).not.toContain(account.id);
  });

  test("a cadeia de auditoria fecha e nenhuma senha aparece em resposta, evento, auditoria, log ou tabela", async () => {
    expect((await verifyAuditChain(sql, ws)).ok).toBe(true);
    const tables = await sql.query<{ dump: string }>(
      `SELECT (SELECT coalesce(string_agg(to_jsonb(a)::text, ''), '') FROM mail_account a)
           || (SELECT coalesce(string_agg(to_jsonb(e)::text, ''), '') FROM workspace_event e)
           || (SELECT coalesce(string_agg(to_jsonb(l)::text, ''), '') FROM audit_log l)
           || (SELECT coalesce(string_agg(to_jsonb(v)::text, ''), '') FROM vault_secret v) AS dump`,
    );
    const haystacks = [...responses, ...logs.lines, tables[0]?.dump ?? ""];
    for (const sentinel of SENTINELS) for (const text of haystacks) expect(text).not.toContain(sentinel);
    for (const text of responses) expect(text).not.toMatch(/"secretId"/);
  });
});

describe("migração 0020_email", () => {
  test(
    "é aditiva, aplica sobre a imagem anterior, guarda as restrições e tolera rollback",
    async () => {
      const { client } = await createPgliteClient();
      try {
        const all = loadMigrations();
        const previous = all.filter((m) => m.id !== "0020_email");
        await migrate(client, previous);
        expect(await migrate(client, all)).toEqual(["0020_email"]);
        const [w] = await client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ('w') RETURNING id");
        const [p] = await client.query<{ id: string }>(
          "INSERT INTO project (workspace_id, name) VALUES ($1, 'p') RETURNING id",
          [w?.id],
        );
        const insert = (address: string, port = 993, smtpPort = 465) =>
          client.query<{ id: string; state: string; version: number }>(
            `INSERT INTO mail_account (workspace_id, project_id, label, address, imap_host, imap_port, smtp_host,
               smtp_port, username, secret_id)
             VALUES ($1, $2, 'c', $3, 'imap.servico.com', $4, 'smtp.servico.com', $5, 'u', $6)
             RETURNING id, state, version`,
            [w?.id, p?.id, address, port, smtpPort, crypto.randomUUID()],
          );
        const [row] = await insert("dono@servico.com");
        expect(row).toMatchObject({ state: "unchecked", version: 1 });
        // Maiúsculas, IMAP sem TLS implícito, SMTP fora de 465/587 e endereço repetido são recusados.
        await expect(insert("Dono2@servico.com")).rejects.toThrow();
        await expect(insert("dono3@servico.com", 143)).rejects.toThrow();
        await expect(insert("dono4@servico.com", 993, 25)).rejects.toThrow();
        await expect(insert("dono@servico.com")).rejects.toThrow();
        // Removida libera o endereço.
        await client.query("UPDATE mail_account SET removed_at = now() WHERE id = $1", [row?.id]);
        await insert("dono@servico.com");

        // Acesso só com vínculo do bot no projeto; padrão de destinatário sem curinga.
        const [b] = await client.query<{ id: string }>(
          "INSERT INTO bot (workspace_id, name, face, brain) VALUES ($1, 'b', $2::jsonb, $3::jsonb) RETURNING id",
          [w?.id, FACE, BRAIN],
        );
        const grant = () =>
          client.query(
            "INSERT INTO mail_bot_access (workspace_id, account_id, bot_id, project_id) VALUES ($1, $2, $3, $4)",
            [w?.id, row?.id, b?.id, p?.id],
          );
        await expect(grant()).rejects.toThrow();
        await client.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [
          w?.id,
          b?.id,
          p?.id,
        ]);
        await grant();
        const scope = (pattern: string) =>
          client.query(
            "INSERT INTO mail_recipient_scope (workspace_id, account_id, bot_id, pattern) VALUES ($1, $2, $3, $4)",
            [w?.id, row?.id, b?.id, pattern],
          );
        await scope("@exemplo.com");
        await scope("cliente@exemplo.com");
        await expect(scope("@*.exemplo.com")).rejects.toThrow();
        await expect(scope("*.exemplo.com")).rejects.toThrow();
        await expect(scope("cliente@Exemplo.com")).rejects.toThrow();

        // As colunas novas do rascunho são opcionais.
        const [cols] = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM information_schema.columns
            WHERE table_name = 'decision_draft' AND column_name IN ('account_id', 'in_reply_to') AND is_nullable = 'YES'`,
        );
        expect(cols?.n).toBe(2);

        // Rollback para a imagem anterior: as tabelas novas são ignoradas.
        expect(await migrate(client, previous)).toEqual([]);
        expect(await migrate(client, all)).toEqual([]);
        for (const table of [
          "mail_account",
          "mail_bot_access",
          "mail_recipient_scope",
          "mail_watch",
          "mail_seen",
          "mail_outbox",
        ]) {
          const [exists] = await client.query<{ exists: boolean }>("SELECT to_regclass($1) IS NOT NULL AS exists", [
            `public.${table}`,
          ]);
          expect(exists?.exists).toBe(true);
        }
      } finally {
        await client.close();
      }
    },
    TIMEOUT,
  );
});
