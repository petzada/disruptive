// Testes obrigatórios de escopos do WhatsApp (CLAUDE.md; spec M4-03 §Testes obrigatórios 1 e 2; issue #289).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { decodeWhatsAppChatScopeList } from "../../../../packages/contracts/src/bots/whatsapp.ts";
import { verifyAuditChain } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import { loadMigrations, migrate } from "../db/migrate.ts";
import {
  call,
  EVIL_ORIGIN,
  login,
  makeDeviceApp,
  pairDevice,
  setupDatabase,
  type TestApp,
} from "../testing/devices.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { DEFAULT_TOOL_CATALOG } from "../tools/catalog.ts";
import { createToolGateway } from "../tools/gateway.ts";
import { type BotToolPolicy, type CallOrigin, evaluateToolPolicy, OWNER_ORIGIN } from "../tools/policy.ts";
import { linkedBots, resolveLevel, resolveLevels, type WhatsAppLevel } from "./scopes.ts";
import { ensureChat, putDefault } from "./store.ts";

const CHECK_VIOLATION = "23514";
const UNIQUE_VIOLATION = "23505";

async function sqlState(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    return (err as { code?: string }).code;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Política de envio por nível (pura).
// ---------------------------------------------------------------------------------------------------------------

const send = DEFAULT_TOOL_CATALOG.tools.get("whatsapp.send");
if (!send) throw new Error("whatsapp.send");
const CHAT = "6f1c2a8e-1b7e-4a63-9a43-0d7a4ab1c001";
const OTHER = "6f1c2a8e-1b7e-4a63-9a43-0d7a4ab1c002";
const ROUTINE: CallOrigin = { kind: "routine", untrusted: false };
const FROM_WA: CallOrigin = { kind: "whatsapp", untrusted: true };

function sendVerdict(
  levels: Record<string, WhatsAppLevel>,
  opts: { origin?: CallOrigin; to?: string | null; rules?: string[]; preapproved?: boolean; allowList?: boolean } = {},
) {
  if (!send) throw new Error("whatsapp.send");
  const to = opts.to === undefined ? CHAT : opts.to;
  const args: Record<string, unknown> = to === null ? {} : { chatId: to, text: "oi" };
  const policy: BotToolPolicy = {
    grants: new Set(opts.rules ?? ["whatsapp:send"]),
    whatsappLevels: new Map(Object.entries(levels)),
    ...(opts.allowList ? { allowedExternalTargets: new Map([["whatsapp.send", new Set([CHAT])]]) } : {}),
  };
  return evaluateToolPolicy({
    tool: send,
    args,
    policy,
    origin: opts.origin ?? OWNER_ORIGIN,
    ...(opts.preapproved && to ? { preapproval: { tool: "whatsapp.send", target: to } } : {}),
  });
}

describe("política de envio por nível", () => {
  test("blocked e conversa sem nível: negado, mesmo na lista de destinos e com pré-aprovação", () => {
    expect(sendVerdict({})).toMatchObject({ action: "deny", reason: "whatsapp_blocked" });
    expect(sendVerdict({ [CHAT]: "blocked" })).toMatchObject({ action: "deny", reason: "whatsapp_blocked" });
    // `allowedExternalTargets` não vale para WhatsApp.
    expect(sendVerdict({}, { allowList: true })).toMatchObject({ action: "deny", reason: "whatsapp_blocked" });
    expect(sendVerdict({ [CHAT]: "blocked" }, { origin: ROUTINE, preapproved: true })).toMatchObject({
      action: "deny",
      reason: "whatsapp_blocked",
    });
  });

  test("draft: decisão do dono; só pré-aprovação de rotina com alvo exato libera", () => {
    expect(sendVerdict({ [CHAT]: "draft" })).toMatchObject({ action: "require_decision" });
    expect(sendVerdict({ [CHAT]: "draft" }, { allowList: true }).action).toBe("require_decision");
    expect(sendVerdict({ [CHAT]: "draft" }, { origin: FROM_WA }).action).toBe("require_decision");
    expect(sendVerdict({ [CHAT]: "draft" }, { origin: ROUTINE }).action).toBe("require_decision");
    expect(sendVerdict({ [CHAT]: "draft" }, { origin: ROUTINE, preapproved: true }).action).toBe("allow");
  });

  test("auto: o dono envia sem pedir; conteúdo externo e rotina sem pré-aprovação pedem decisão", () => {
    expect(sendVerdict({ [CHAT]: "auto" })).toEqual({ action: "allow", toolClass: "external_send" });
    expect(sendVerdict({ [CHAT]: "auto" }, { origin: FROM_WA }).action).toBe("require_decision");
    expect(sendVerdict({ [CHAT]: "auto" }, { origin: { kind: "owner", untrusted: true } }).action).toBe(
      "require_decision",
    );
    expect(sendVerdict({ [CHAT]: "auto" }, { origin: ROUTINE }).action).toBe("require_decision");
    expect(sendVerdict({ [CHAT]: "auto" }, { origin: ROUTINE, preapproved: true }).action).toBe("allow");
    // O nível é por conversa: `auto` numa não vale para outra.
    expect(sendVerdict({ [CHAT]: "auto" }, { to: OTHER }).action).toBe("deny");
  });

  test("auto num turno de terceiro: o alvo fica fixado na conversa de origem (#291)", () => {
    const fromChat: CallOrigin = { kind: "whatsapp", untrusted: true, whatsappChatId: CHAT };
    const levels = { [CHAT]: "auto", [OTHER]: "auto" } as const;
    expect(sendVerdict(levels, { origin: fromChat })).toEqual({ action: "allow", toolClass: "external_send" });
    // Outra conversa, mesmo `auto`, a partir de conteúdo externo: decisão.
    expect(sendVerdict(levels, { origin: fromChat, to: OTHER }).action).toBe("require_decision");
    // A conversa de origem em `draft` continua pedindo decisão.
    expect(sendVerdict({ [CHAT]: "draft" }, { origin: fromChat }).action).toBe("require_decision");
    // Dono confirmado pelo WhatsApp: pode enviar a qualquer conversa `auto`.
    const ownerWa: CallOrigin = { kind: "owner", untrusted: false, whatsappChatId: OTHER };
    expect(sendVerdict(levels, { origin: ownerWa }).action).toBe("allow");
  });

  test("escopo e negativas continuam valendo antes do nível; sem alvo, nada sai sem decisão", () => {
    expect(sendVerdict({ [CHAT]: "auto" }, { rules: [] })).toMatchObject({ action: "deny", reason: "missing_scope" });
    expect(sendVerdict({ [CHAT]: "auto" }, { rules: ["*"] })).toMatchObject({
      action: "deny",
      reason: "missing_scope",
    });
    expect(sendVerdict({ [CHAT]: "auto" }, { rules: ["whatsapp:send", "deny:whatsapp.send"] })).toMatchObject({
      action: "deny",
      reason: "explicit_deny",
    });
    expect(sendVerdict({ [CHAT]: "auto" }, { to: null }).action).toBe("require_decision");
  });

  test("e-mail continua usando a lista de destinos", () => {
    const MAIL_ACCOUNT = "11111111-1111-4111-8111-111111111111";
    const email = DEFAULT_TOOL_CATALOG.tools.get("email.send");
    if (!email) throw new Error("email.send");
    const verdict = evaluateToolPolicy({
      tool: email,
      args: { accountId: MAIL_ACCOUNT, to: ["time@empresa.test"], subject: "Oi", body: "Corpo" },
      policy: {
        grants: new Set(["email:send"]),
        mailAccounts: new Map([[MAIL_ACCOUNT, { canRead: false, canSend: true }]]),
        allowedExternalTargets: new Map([["email.send", new Set([`${MAIL_ACCOUNT}:time@empresa.test`])]]),
      },
      origin: OWNER_ORIGIN,
    });
    expect(verdict.action).toBe("allow");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Banco: resolução de nível, materialização do padrão e rotas.
// ---------------------------------------------------------------------------------------------------------------

let sql: SqlClient, app: TestApp, token: string, ws: string, personal: string, account: string;
const projectB = crypto.randomUUID();
let jidSeq = 0;

async function newBot(projects: readonly string[], workspaceId = ws) {
  const id = crypto.randomUUID();
  await sql.query(
    `INSERT INTO bot (workspace_id,id,name,face,brain) VALUES ($1,$2,$3,'{"color":"blue","accessory":"none"}','{"kind":"claude","model":"test"}')`,
    [workspaceId, id, `Bot-${id.slice(0, 8)}`],
  );
  for (const p of projects)
    await sql.query("INSERT INTO bot_project (workspace_id,project_id,bot_id) VALUES ($1,$2,$3)", [workspaceId, p, id]);
  return id;
}

async function newAccount(workspaceId: string, state = "connected") {
  const [row] = await sql.query<{ id: string }>(
    `INSERT INTO whatsapp_account (workspace_id, api_secret_id, webhook_secret_id, webhook_token_hash, state)
     VALUES ($1, gen_random_uuid(), gen_random_uuid(), $2, $3) RETURNING id`,
    [workspaceId, crypto.getRandomValues(new Uint8Array(32)), state],
  );
  if (!row) throw new Error("account");
  return row.id;
}

function newChat(
  kind: "self" | "direct" | "group" = "direct",
  ownerOnly = false,
  workspaceId = ws,
  accountId = account,
) {
  jidSeq += 1;
  return sql.transaction(
    async (tx) =>
      (
        await ensureChat(tx, {
          workspaceId,
          accountId,
          jid: `5511900000${String(jidSeq).padStart(3, "0")}@s.whatsapp.net`,
          kind,
          name: "Contato sintético",
          ownerOnly,
        })
      ).id,
  );
}

function setDefault(botId: string, projectId: string, level: "blocked" | "draft", version: number) {
  return sql.transaction((tx) => putDefault(tx, { workspaceId: ws, botId, projectId, level, version }));
}

const level = (botId: string, projectId: string, chatId: string, workspaceId = ws) =>
  resolveLevel(sql, { workspaceId, projectId, botId, chatId });

function mutation(method: string, path: string, body?: unknown, key: string = crypto.randomUUID()) {
  return app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "idempotency-key": key,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const put = (path: string, body: unknown, key?: string) => mutation("PUT", path, body, key);
const del = (path: string, key?: string) => mutation("DELETE", path, undefined, key);
const get = (path: string) => app.request(path, { headers: { authorization: `Bearer ${token}` } });
const scopePath = (chat: string, bot?: string) => `/api/v1/whatsapp/chats/${chat}/scopes${bot ? `/${bot}` : ""}`;
const defaultsPath = (bot: string, p?: string) => `/api/v1/bots/${bot}/whatsapp-defaults${p ? `/${p}` : ""}`;
const linkPath = (chat: string, bot: string) => `/api/v1/whatsapp/links/${chat}/${bot}`;

async function auditCount(action: string) {
  const [row] = await sql.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM audit_log WHERE workspace_id = $1 AND action = $2",
    [ws, action],
  );
  return row?.n ?? 0;
}

// Segundo workspace, com conta, bot e conversa próprios.
let wsB: string, projectOfB: string, botOfB: string, chatOfB: string;

beforeAll(async () => {
  ({ client: sql } = await setupDatabase());
  ({ app } = makeDeviceApp(sql));
  ({ token } = await pairDevice(app, await login(app)));
  const [row] = await sql.query<{ workspace_id: string; id: string }>(
    "SELECT workspace_id,id FROM project WHERE personal",
  );
  if (!row) throw new Error("Pessoal");
  ws = row.workspace_id;
  personal = row.id;
  await sql.query("INSERT INTO project (workspace_id,id,name) VALUES ($1,$2,'Projeto B')", [ws, projectB]);
  account = await newAccount(ws);

  const [other] = await sql.query<{ id: string }>("INSERT INTO workspace (name) VALUES ('Outro') RETURNING id");
  if (!other) throw new Error("workspace");
  wsB = other.id;
  projectOfB = crypto.randomUUID();
  await sql.query("INSERT INTO project (workspace_id,id,name,personal) VALUES ($1,$2,'Pessoal',true)", [
    wsB,
    projectOfB,
  ]);
  botOfB = await newBot([projectOfB], wsB);
  chatOfB = await newChat("direct", false, wsB, await newAccount(wsB));
}, 60_000);
afterAll(() => sql.close());

describe("resolveLevel (bot × conversa × padrão)", () => {
  test("sem linha: blocked; linha explícita: o nível dela, só no projeto dela", async () => {
    const bot = await newBot([personal, projectB]);
    const chat = await newChat();
    expect(await level(bot, personal, chat)).toBe("blocked");
    await sql.query(
      "INSERT INTO whatsapp_scope (workspace_id,project_id,bot_id,chat_id,level) VALUES ($1,$2,$3,$4,'draft')",
      [ws, personal, bot, chat],
    );
    expect(await level(bot, personal, chat)).toBe("draft");
    // Outro projeto do mesmo bot não herda o nível.
    expect(await level(bot, projectB, chat)).toBe("blocked");
    expect([...(await resolveLevels(sql, { workspaceId: ws, projectId: personal, botId: bot }))]).toEqual([
      [chat, "draft"],
    ]);
    expect((await resolveLevels(sql, { workspaceId: ws, projectId: projectB, botId: bot })).size).toBe(0);
  });

  test("padrão draft é materializado na chegada; mudar o padrão depois não altera a conversa", async () => {
    const bot = await newBot([personal]);
    expect(await setDefault(bot, personal, "draft", 0)).toMatchObject({ level: "draft", version: 1 });
    const early = await newChat();
    expect(await level(bot, personal, early)).toBe("draft");
    // Chegar de novo (mesmo jid) não muda nada.
    const [{ jid } = { jid: "" }] = await sql.query<{ jid: string }>("SELECT jid FROM whatsapp_chat WHERE id = $1", [
      early,
    ]);
    const again = await sql.transaction((tx) =>
      ensureChat(tx, { workspaceId: ws, accountId: account, jid, kind: "direct" }),
    );
    expect(again).toEqual({ id: early, created: false });

    expect(await setDefault(bot, personal, "blocked", 1)).toMatchObject({ level: "blocked", version: 2 });
    expect(await level(bot, personal, early)).toBe("draft");
    const late = await newChat();
    expect(await level(bot, personal, late)).toBe("blocked");

    // Voltar o padrão a draft também não mexe na conversa que chegou bloqueada.
    await setDefault(bot, personal, "draft", 2);
    expect(await level(bot, personal, late)).toBe("blocked");
  });

  test("padrão não vale para conversa do dono nem para bot adicionado depois", async () => {
    const bot = await newBot([personal]);
    await setDefault(bot, personal, "draft", 0);
    const self = await newChat("self");
    const ownerGroup = await newChat("group", true);
    const group = await newChat("group");
    const rows = await sql.query("SELECT chat_id FROM whatsapp_scope WHERE bot_id = $1 AND chat_id = ANY($2::uuid[])", [
      bot,
      [self, ownerGroup],
    ]);
    expect(rows).toEqual([]);
    expect(await level(bot, personal, group)).toBe("draft");
    // Bot que entra no projeto depois fica blocked nas conversas antigas.
    const later = await newBot([personal]);
    expect(await level(later, personal, group)).toBe("blocked");
  });

  test("conversa do dono, vínculo removido, conta desconectada e outro workspace: blocked", async () => {
    const bot = await newBot([personal]);
    const chat = await newChat();
    await sql.query(
      "INSERT INTO whatsapp_scope (workspace_id,project_id,bot_id,chat_id,level) VALUES ($1,$2,$3,$4,'auto')",
      [ws, personal, bot, chat],
    );
    expect(await level(bot, personal, chat)).toBe("auto");

    await sql.query("UPDATE whatsapp_account SET state = 'logged_out' WHERE id = $1", [account]);
    expect(await level(bot, personal, chat)).toBe("blocked");
    await sql.query("UPDATE whatsapp_account SET state = 'connected' WHERE id = $1", [account]);
    expect(await level(bot, personal, chat)).toBe("auto");

    // O mesmo bot e conversa vistos de outro workspace não existem.
    expect(await level(bot, personal, chat, wsB)).toBe("blocked");
    expect(await level(botOfB, projectOfB, chat, wsB)).toBe("blocked");

    // Um grupo que passou a ser só do dono deixa de ser de terceiros.
    await sql.query("UPDATE whatsapp_chat SET kind = 'group', owner_only = true WHERE id = $1", [chat]);
    expect(await level(bot, personal, chat)).toBe("blocked");
    await sql.query("UPDATE whatsapp_chat SET kind = 'direct', owner_only = false WHERE id = $1", [chat]);

    await sql.query("UPDATE bot_project SET removed_at = now() WHERE bot_id = $1", [bot]);
    expect(await level(bot, personal, chat)).toBe("blocked");
    expect((await resolveLevels(sql, { workspaceId: ws, projectId: personal, botId: bot })).size).toBe(0);
    // Limpa a linha auto para não atrapalhar outros testes na mesma conversa.
    await sql.query("DELETE FROM whatsapp_scope WHERE bot_id = $1", [bot]);
  });

  test("o banco recusa padrão auto e segundo bot auto na conversa", async () => {
    const a = await newBot([personal]);
    const b = await newBot([personal]);
    const chat = await newChat();
    expect(
      await sqlState(
        sql.query(
          "INSERT INTO whatsapp_default (workspace_id,project_id,bot_id,account_id,level) VALUES ($1,$2,$3,$4,'auto')",
          [ws, personal, a, account],
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    await sql.query(
      "INSERT INTO whatsapp_scope (workspace_id,project_id,bot_id,chat_id,level) VALUES ($1,$2,$3,$4,'auto')",
      [ws, personal, a, chat],
    );
    expect(
      await sqlState(
        sql.query(
          "INSERT INTO whatsapp_scope (workspace_id,project_id,bot_id,chat_id,level) VALUES ($1,$2,$3,$4,'auto')",
          [ws, personal, b, chat],
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
    expect(
      await sqlState(
        sql.query(
          "INSERT INTO whatsapp_chat (workspace_id,account_id,jid,kind,owner_only) VALUES ($1,$2,'x@s.whatsapp.net','direct',true)",
          [ws, account],
        ),
      ),
    ).toBe(CHECK_VIOLATION);
  });
});

describe("rotas de níveis", () => {
  test("autenticação, origem, chave de idempotência, corpo e ids", async () => {
    const bot = await newBot([personal]);
    const chat = await newChat();
    const url = scopePath(chat, bot);
    expect((await call(app, "GET", scopePath(chat))).status).toBe(401);
    expect((await call(app, "GET", scopePath(chat), { bearer: token, origin: EVIL_ORIGIN })).status).toBe(403);
    expect(
      (await call(app, "PUT", url, { bearer: token, body: { projectId: personal, level: "draft", version: 0 } }))
        .status,
    ).toBe(400);
    expect((await put(url, { projectId: personal, level: "sozinho", version: 0 })).status).toBe(400);
    expect((await put(url, { projectId: personal, level: "draft", version: 0, extra: 1 })).status).toBe(400);
    expect((await put(url, { projectId: "nao-uuid", level: "draft", version: 0 })).status).toBe(400);
    expect((await get(scopePath("nao-uuid"))).status).toBe(400);
    expect((await get(`${scopePath(chat)}?x=1`)).status).toBe(400);
  });

  test("GET lista um item por vínculo ativo, com blocked e versão 0 sem linha", async () => {
    const bot = await newBot([personal, projectB]);
    const chat = await newChat();
    const res = await get(scopePath(chat));
    expect(res.status).toBe(200);
    const items = decodeWhatsAppChatScopeList(await res.json()).filter((item) => item.botId === bot);
    expect(items).toEqual([
      { botId: bot, projectId: personal, level: "blocked", version: 0 },
      { botId: bot, projectId: projectB, level: "blocked", version: 0 },
    ]);
    // Conversa do dono não tem níveis.
    expect(await (await get(scopePath(await newChat("self")))).json()).toEqual([]);
  });

  test("PUT troca o nível com versão otimista, idempotência e auditoria sem dados da conversa", async () => {
    const bot = await newBot([personal]);
    const chat = await newChat();
    const before = await auditCount("whatsapp.scope.updated");
    const key = crypto.randomUUID();
    const first = await put(scopePath(chat, bot), { projectId: personal, level: "draft", version: 0 }, key);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ botId: bot, projectId: personal, level: "draft", version: 1 });
    // Repetir a mesma chave devolve a mesma resposta sem gravar de novo.
    const repeat = await put(scopePath(chat, bot), { projectId: personal, level: "draft", version: 0 }, key);
    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toEqual({ botId: bot, projectId: personal, level: "draft", version: 1 });
    // A mesma chave com outro corpo é conflito.
    expect((await put(scopePath(chat, bot), { projectId: personal, level: "auto", version: 0 }, key)).status).toBe(409);
    expect(await auditCount("whatsapp.scope.updated")).toBe(before + 1);

    // Versão velha: 409.
    expect((await put(scopePath(chat, bot), { projectId: personal, level: "auto", version: 0 })).status).toBe(409);
    const auto = await put(scopePath(chat, bot), { projectId: personal, level: "auto", version: 1 });
    expect(await auto.json()).toMatchObject({ level: "auto", version: 2 });
    expect(await level(bot, personal, chat)).toBe("auto");
    const blocked = await put(scopePath(chat, bot), { projectId: personal, level: "blocked", version: 2 });
    expect(await blocked.json()).toMatchObject({ level: "blocked", version: 3 });
    expect(await level(bot, personal, chat)).toBe("blocked");

    const [row] = await sql.query<{ target: string; purpose: string; bot_id: string }>(
      "SELECT target, purpose, bot_id FROM audit_log WHERE action = 'whatsapp.scope.updated' ORDER BY seq DESC LIMIT 1",
    );
    expect(row).toEqual({ target: `whatsapp_chat:${chat}`, purpose: `level.blocked.project.${personal}`, bot_id: bot });
    expect((await verifyAuditChain(sql, ws)).ok).toBe(true);
  });

  test("409 ao pôr um segundo bot auto na conversa, inclusive de outro projeto", async () => {
    const a = await newBot([personal]);
    const b = await newBot([projectB]);
    const chat = await newChat();
    expect((await put(scopePath(chat, a), { projectId: personal, level: "auto", version: 0 })).status).toBe(200);
    expect((await put(scopePath(chat, b), { projectId: projectB, level: "auto", version: 0 })).status).toBe(409);
    // draft continua permitido para o outro bot, e o próprio bot auto pode se regravar.
    expect((await put(scopePath(chat, b), { projectId: projectB, level: "draft", version: 0 })).status).toBe(200);
    expect((await put(scopePath(chat, a), { projectId: personal, level: "auto", version: 1 })).status).toBe(200);
    // Liberado o auto, o outro bot pode assumir.
    expect((await put(scopePath(chat, a), { projectId: personal, level: "draft", version: 2 })).status).toBe(200);
    expect((await put(scopePath(chat, b), { projectId: projectB, level: "auto", version: 1 })).status).toBe(200);
  });

  test("conversa do dono: 409; isolamento por workspace e projeto e vínculo removido: 404", async () => {
    const bot = await newBot([personal]);
    const chat = await newChat();
    expect(
      (await put(scopePath(await newChat("self"), bot), { projectId: personal, level: "draft", version: 0 })).status,
    ).toBe(409);
    expect(
      (await put(scopePath(await newChat("group", true), bot), { projectId: personal, level: "draft", version: 0 }))
        .status,
    ).toBe(409);
    // Bot fora do projeto pedido.
    expect((await put(scopePath(chat, bot), { projectId: projectB, level: "draft", version: 0 })).status).toBe(404);
    // Conversa e bot de outro workspace.
    expect((await get(scopePath(chatOfB))).status).toBe(404);
    expect((await put(scopePath(chatOfB, bot), { projectId: personal, level: "draft", version: 0 })).status).toBe(404);
    expect((await put(scopePath(chat, botOfB), { projectId: projectOfB, level: "draft", version: 0 })).status).toBe(
      404,
    );
    expect((await get(scopePath(crypto.randomUUID()))).status).toBe(404);
    // Vínculo removido.
    await sql.query("UPDATE bot_project SET removed_at = now() WHERE bot_id = $1", [bot]);
    expect((await put(scopePath(chat, bot), { projectId: personal, level: "draft", version: 0 })).status).toBe(404);
    const listed = decodeWhatsAppChatScopeList(await (await get(scopePath(chat))).json());
    expect(listed.some((item) => item.botId === bot)).toBe(false);
  });
});

describe("rotas de padrões", () => {
  test("GET por projeto ativo; PUT com versão; auto recusado; isolamento", async () => {
    const bot = await newBot([personal, projectB]);
    const listed = await get(defaultsPath(bot));
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual([
      { projectId: projectB, level: "blocked", version: 0 },
      { projectId: personal, level: "blocked", version: 0 },
    ]);
    expect((await put(defaultsPath(bot, personal), { level: "auto", version: 0 })).status).toBe(400);
    const before = await auditCount("whatsapp.default.updated");
    const key = crypto.randomUUID();
    const ok = await put(defaultsPath(bot, personal), { level: "draft", version: 0 }, key);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ projectId: personal, level: "draft", version: 1 });
    expect((await put(defaultsPath(bot, personal), { level: "draft", version: 0 }, key)).status).toBe(200);
    expect(await auditCount("whatsapp.default.updated")).toBe(before + 1);
    expect((await put(defaultsPath(bot, personal), { level: "blocked", version: 0 })).status).toBe(409);
    expect(await (await get(defaultsPath(bot))).json()).toContainEqual({
      projectId: personal,
      level: "draft",
      version: 1,
    });

    // Isolamento: bot de outro workspace, projeto fora do bot, vínculo removido.
    expect((await get(defaultsPath(botOfB))).status).toBe(404);
    expect((await put(defaultsPath(botOfB, projectOfB), { level: "draft", version: 0 })).status).toBe(404);
    const solo = await newBot([personal]);
    expect((await put(defaultsPath(solo, projectB), { level: "draft", version: 0 })).status).toBe(404);
    await sql.query("UPDATE bot_project SET removed_at = now() WHERE bot_id = $1 AND project_id = $2", [bot, projectB]);
    expect(await (await get(defaultsPath(bot))).json()).toEqual([{ projectId: personal, level: "draft", version: 1 }]);
    expect((await put(defaultsPath(bot, projectB), { level: "draft", version: 0 })).status).toBe(404);
  });
});

describe("rotas de ligações do dono", () => {
  test("só conversa self ou grupo ownerOnly; um grupo liga um bot; self liga vários", async () => {
    const tess = await newBot([personal]);
    const leo = await newBot([projectB]);
    const self = await newChat("self");
    const ownerGroup = await newChat("group", true);
    expect((await put(linkPath(await newChat("direct"), tess), { projectId: personal })).status).toBe(409);
    expect((await put(linkPath(await newChat("group"), tess), { projectId: personal })).status).toBe(409);

    const before = await auditCount("whatsapp.link.updated");
    const key = crypto.randomUUID();
    const first = await put(linkPath(self, tess), { projectId: personal }, key);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ chatId: self, botId: tess, projectId: personal, chatKind: "self" });
    expect((await put(linkPath(self, tess), { projectId: personal }, key)).status).toBe(200);
    expect(await auditCount("whatsapp.link.updated")).toBe(before + 1);
    expect((await put(linkPath(self, leo), { projectId: projectB })).status).toBe(200);

    expect((await put(linkPath(ownerGroup, tess), { projectId: personal })).status).toBe(200);
    expect((await put(linkPath(ownerGroup, leo), { projectId: projectB })).status).toBe(409);

    const links = (await (await get("/api/v1/whatsapp/links")).json()) as { chatId: string; botId: string }[];
    expect(links.filter((l) => [self, ownerGroup].includes(l.chatId)).map((l) => `${l.chatId}/${l.botId}`)).toEqual([
      `${self}/${tess}`,
      `${self}/${leo}`,
      `${ownerGroup}/${tess}`,
    ]);
    expect(await linkedBots(sql, { workspaceId: ws, chatId: self })).toEqual([
      { botId: tess, projectId: personal },
      { botId: leo, projectId: projectB },
    ]);
    // Grupo que deixa de ser só do dono não liga mais ninguém.
    await sql.query("UPDATE whatsapp_chat SET owner_only = false WHERE id = $1", [ownerGroup]);
    expect(await linkedBots(sql, { workspaceId: ws, chatId: ownerGroup })).toEqual([]);
    await sql.query("UPDATE whatsapp_chat SET owner_only = true WHERE id = $1", [ownerGroup]);

    // DELETE: 204, idempotente pela chave, 404 depois.
    const delKey = crypto.randomUUID();
    expect((await del(linkPath(self, leo), delKey)).status).toBe(204);
    expect((await del(linkPath(self, leo), delKey)).status).toBe(204);
    expect((await del(linkPath(self, leo))).status).toBe(404);
    expect(await auditCount("whatsapp.link.removed")).toBe(1);
    // Com o vínculo do grupo desfeito, outro bot pode ser ligado.
    expect((await del(linkPath(ownerGroup, tess))).status).toBe(204);
    expect((await put(linkPath(ownerGroup, leo), { projectId: projectB })).status).toBe(200);
    expect((await verifyAuditChain(sql, ws)).ok).toBe(true);
  });

  test("isolamento por workspace e projeto e vínculo removido", async () => {
    const bot = await newBot([personal]);
    const self = await newChat("self");
    expect((await put(linkPath(self, bot), { projectId: projectB })).status).toBe(404);
    expect((await put(linkPath(self, botOfB), { projectId: projectOfB })).status).toBe(404);
    expect((await put(linkPath(chatOfB, bot), { projectId: personal })).status).toBe(404);
    expect((await put(linkPath(self, bot), { projectId: personal })).status).toBe(200);
    await sql.query("UPDATE bot_project SET removed_at = now() WHERE bot_id = $1", [bot]);
    const links = (await (await get("/api/v1/whatsapp/links")).json()) as { botId: string }[];
    expect(links.some((l) => l.botId === bot)).toBe(false);
    expect(await linkedBots(sql, { workspaceId: ws, chatId: self })).not.toContainEqual({
      botId: bot,
      projectId: personal,
    });
  });
});

describe("gateway decide whatsapp.send pelo nível gravado", () => {
  test("blocked nega, draft retém, auto envia a partir do dono e retém a partir do WhatsApp", async () => {
    const bot = await newBot([personal]);
    const conv = crypto.randomUUID(),
      session = crypto.randomUUID();
    await sql.query("INSERT INTO conversation(id,workspace_id,bot_id,project_id) VALUES ($1,$2,$3,$4)", [
      conv,
      ws,
      bot,
      personal,
    ]);
    await sql.query(
      "INSERT INTO bot_session(id,workspace_id,bot_id,project_id,conversation_id,slot,brain_kind) VALUES ($1,$2,$3,$4,$5,0,'claude')",
      [session, ws, bot, personal, conv],
    );
    async function seedTurn(source: string | null) {
      const msg = crypto.randomUUID(),
        run = crypto.randomUUID();
      await sql.query("UPDATE bot_turn SET state = 'completed' WHERE session_id = $1", [session]);
      await sql.query(
        "INSERT INTO message(id,workspace_id,conversation_id,role,text,run_id,source,untrusted) VALUES ($1,$2,$3,'owner','Oi',$4,$5,$6)",
        [msg, ws, conv, run, source, source !== null],
      );
      await sql.query(
        `INSERT INTO bot_turn(workspace_id,bot_id,project_id,conversation_id,run_id,message_id,slot,session_id,state)
         VALUES ($1,$2,$3,$4,$5,$6,0,$7,'running')`,
        [ws, bot, personal, conv, run, msg, session],
      );
      return { botId: bot, runId: run, sessionId: session };
    }
    let executed = 0;
    const gateway = createToolGateway({
      sql,
      resolvePolicy: () => ({ grants: new Set(["whatsapp:send"]) }),
      executeTool: () => {
        executed += 1;
        return { ok: true };
      },
    });
    const blocked = await newChat();
    const draft = await newChat();
    const auto = await newChat();
    await put(scopePath(draft, bot), { projectId: personal, level: "draft", version: 0 });
    await put(scopePath(auto, bot), { projectId: personal, level: "auto", version: 0 });

    const owner = await seedTurn(null);
    const sendTo = (turn: { botId: string; runId: string; sessionId: string }, to: string) =>
      gateway.evaluate({
        ...turn,
        callId: crypto.randomUUID(),
        name: "whatsapp.send",
        args: { chatId: to, text: "Oi" },
      });

    expect(await sendTo(owner, blocked)).toMatchObject({ status: "denied", reason: "whatsapp_blocked" });
    expect((await sendTo(owner, draft)).status).toBe("pending");
    expect(await sendTo(owner, auto)).toMatchObject({ status: "allowed" });
    expect(executed).toBe(1);

    const fromWhatsApp = await seedTurn("whatsapp");
    expect((await sendTo(fromWhatsApp, auto)).status).toBe("pending");
    expect(await sendTo(fromWhatsApp, blocked)).toMatchObject({ status: "denied", reason: "whatsapp_blocked" });

    // Mudar o nível vale na próxima chamada.
    await put(scopePath(auto, bot), { projectId: personal, level: "blocked", version: 1 });
    expect(await sendTo(await seedTurn(null), auto)).toMatchObject({ status: "denied", reason: "whatsapp_blocked" });
    expect(executed).toBe(1);
  });
});

describe("migração 0021", () => {
  test("é aditiva e permite voltar à imagem anterior", async () => {
    const { client } = await createPgliteClient();
    try {
      const all = loadMigrations();
      const before = all.filter((m) => m.id !== "0021_whatsapp");
      await migrate(client, before);
      expect(await migrate(client, all)).toEqual(["0021_whatsapp"]);
      // Rollback para a imagem anterior (sem 0021) é tolerado sem erro.
      expect(await migrate(client, before)).toEqual([]);
      for (const table of [
        "whatsapp_account",
        "whatsapp_chat",
        "whatsapp_message",
        "whatsapp_link",
        "whatsapp_scope",
        "whatsapp_default",
        "whatsapp_outbox",
        "whatsapp_prompt",
      ])
        expect(await client.query(`SELECT * FROM ${table}`)).toEqual([]);
    } finally {
      await client.close();
    }
  }, 60_000);
});
