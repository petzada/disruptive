import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  decodeBotGitPermissions,
  decodeProjectRepo,
  decodeProjectRepoList,
} from "../../../../packages/contracts/src/bots/git.ts";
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
import { authorizedProjectRepo } from "./repos-store.ts";

let client: SqlClient, app: TestApp, token: string, workspaceId: string, personal: string;
const projectId: string = crypto.randomUUID(),
  botId = crypto.randomUUID(),
  otherWorkspace = crypto.randomUUID(),
  otherProject = crypto.randomUUID(),
  otherBot = crypto.randomUUID();
const repos = (id: string) => `/api/v1/projects/${id}/repos`;
const permissions = (id: string) => `/api/v1/bots/${id}/permissions`;
const path = repos(projectId),
  bot = permissions(botId);
beforeAll(async () => {
  ({ client } = await setupDatabase());
  ({ app } = makeDeviceApp(client));
  ({ token } = await pairDevice(app, await login(app)));
  const [row] = await client.query<{ id: string; workspace_id: string }>(
    "SELECT id,workspace_id FROM project WHERE personal",
  );
  if (!row) throw new Error("Pessoal");
  personal = row.id;
  workspaceId = row.workspace_id;
  await client.query("INSERT INTO workspace (id,name) VALUES ($1,'Outro')", [otherWorkspace]);
  for (const [ws, p, b] of [
    [workspaceId, projectId, botId],
    [otherWorkspace, otherProject, otherBot],
  ]) {
    await client.query("INSERT INTO project (workspace_id,id,name) VALUES ($1,$2,'Projeto')", [ws, p]);
    await client.query(
      `INSERT INTO bot (workspace_id,id,name,face,brain) VALUES ($1,$2,'Bot','{"color":"blue","accessory":"none"}','{"kind":"claude","model":"test"}')`,
      [ws, b],
    );
    await client.query("INSERT INTO bot_project (workspace_id,project_id,bot_id) VALUES ($1,$2,$3)", [ws, p, b]);
  }
}, 60000);
afterAll(async () => {
  await client.close();
});

function request(method: string, url: string, body?: unknown, key: string = crypto.randomUUID()) {
  return app.request(url, {
    method,
    headers: { authorization: `Bearer ${token}`, "idempotency-key": key, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("imagem anterior ignora 0011 e mantém o Pessoal", async () => {
  expect(
    await migrate(
      client,
      loadMigrations().filter((m) => m.id < "0011"),
    ),
  ).toEqual([]);
  expect((await request("GET", repos(personal))).status).toBe(200);
});

test("autenticação, origem, chaves e isolamento de workspace", async () => {
  for (const [method, url] of [
    ["GET", path],
    ["POST", path],
    ["DELETE", `${path}/${crypto.randomUUID()}`],
    ["GET", bot],
    ["PATCH", bot],
  ] as const) {
    expect((await call(app, method, url)).status).toBe(401);
    expect((await call(app, method, url, { bearer: token, origin: EVIL_ORIGIN })).status).toBe(403);
    if (method !== "GET") expect((await call(app, method, url, { bearer: token })).status).toBe(400);
  }
  expect((await request("GET", repos(otherProject))).status).toBe(404);
  expect((await request("POST", repos(otherProject), { repo: "a/b" })).status).toBe(404);
  expect((await request("GET", permissions(otherBot))).status).toBe(404);
  expect((await request("PATCH", permissions(otherBot), { allowDeploy: true })).status).toBe(404);
  expect((await request("GET", repos("x"))).status).toBe(400);
});

test("recusa URL, sufixo .git, traversal, campos desconhecidos e flags inválidas", async () => {
  for (const repo of [
    "a",
    "a/b/c",
    "a/b.GIT",
    "a/..",
    "../b",
    "a/.",
    "./b",
    "a//b",
    "https://github.com/a/b",
    "a/%2e",
    "a/b c",
    "a\\b",
    "a/b..c",
    null,
  ]) {
    expect((await request("POST", path, { repo })).status).toBe(400);
  }
  expect((await request("POST", path, { repo: "a/b", workspaceId })).status).toBe(400);
  for (const patch of [{}, { allowMerge: 1 }, { gitWrite: true, gitRead: false }, { gitRead: true, extra: true }]) {
    expect((await request("PATCH", bot, patch)).status).toBe(400);
  }
});

test("repositórios normalizados, paginação por projeto e repetição sem novo efeito", async () => {
  const pageProject = crypto.randomUUID();
  await client.query("INSERT INTO project (workspace_id, id, name) VALUES ($1, $2, 'Paginação')", [
    workspaceId,
    pageProject,
  ]);
  const url = repos(pageProject);
  const key = crypto.randomUUID();
  const body = { repo: "Org/A_B.C-1" };
  const created = await request("POST", url, body, key);
  expect(created.status).toBe(201);
  const repo = decodeProjectRepo(await created.json());
  expect(repo.repo).toBe("org/a_b.c-1");
  expect(await (await request("POST", url, body, key)).json()).toEqual(repo);
  expect((await request("POST", url, { repo: "a/b" }, key)).status).toBe(409);
  expect((await request("POST", url, { repo: repo.repo })).status).toBe(409);
  expect((await request("POST", url, { repo: "a/b" })).status).toBe(201);
  const first = decodeProjectRepoList(await (await request("GET", `${url}?limit=1`)).json());
  expect(first.items).toEqual([repo]);
  const cursor = `?after=${first.nextCursor}`;
  expect((await request("GET", path + cursor)).status).toBe(400);
  const second = decodeProjectRepoList(await (await request("GET", url + cursor)).json());
  expect(second.items[0]?.repo).toBe("a/b");
  expect(second.nextCursor).toBeNull();
  expect((await request("DELETE", `${path}/${repo.id}`)).status).toBe(404);
  for (let i = 0; i < 2; i++) expect((await request("DELETE", `${url}/${repo.id}`, undefined, key)).status).toBe(204);
  expect((await request("DELETE", `${url}/${repo.id}`)).status).toBe(404);
  expect(
    await client.query("SELECT action FROM audit_log WHERE target=$1 ORDER BY seq", [`project_repo:${repo.id}`]),
  ).toEqual([{ action: "project.repo.added" }, { action: "project.repo.removed" }]);
});

test("permissões parciais, bot vinculado, leitura e escrita só no projeto ativo", async () => {
  const info = decodeBotGitPermissions(await (await request("GET", bot)).json());
  expect(info).toMatchObject({ gitRead: false, gitWrite: false, allowMerge: false, allowDeploy: false });
  const repo = "Org/Repo";
  const scope = { workspaceId, projectId, botId, repo };
  const check = (access: "read" | "write", override: Partial<typeof scope> = {}) =>
    authorizedProjectRepo(client, { ...scope, ...override, access });
  expect((await request("POST", path, { repo })).status).toBe(201);
  expect(await check("read")).toBeUndefined();
  expect((await request("PATCH", bot, { gitWrite: true })).status).toBe(400);
  const key = crypto.randomUUID();
  const read = await request("PATCH", bot, { gitRead: true }, key);
  expect(read.status).toBe(200);
  expect(await check("read")).toMatchObject({ repo: "org/repo" });
  expect(await check("write")).toBeUndefined();
  expect((await request("PATCH", bot, { gitWrite: true, allowMerge: true })).status).toBe(200);
  expect(await check("write")).toBeDefined();
  expect((await request("PATCH", bot, { gitRead: false })).status).toBe(400);
  expect(await (await request("PATCH", bot, { gitRead: true }, key)).json()).toEqual(await read.json());
  expect(await (await request("GET", bot)).json()).toMatchObject({
    gitRead: true,
    gitWrite: true,
    allowMerge: true,
    allowDeploy: false,
  });
  expect(await check("read", { repo: "org/outro" })).toBeUndefined();
  expect(await check("read", { workspaceId: otherWorkspace })).toBeUndefined();
  expect((await request("POST", repos(personal), { repo })).status).toBe(201);
  expect(await check("read", { projectId: personal })).toBeUndefined();
  await client.query("INSERT INTO bot_project (workspace_id,bot_id,project_id) VALUES ($1,$2,$3)", [
    workspaceId,
    botId,
    personal,
  ]);
  expect(await check("read", { projectId: personal })).toBeDefined();
  expect(await client.query("SELECT action FROM audit_log WHERE bot_id=$1", [botId])).toHaveLength(2);
  expect((await verifyAuditChain(client, workspaceId)).ok).toBe(true);
});

test("falha da auditoria reverte a mutação e a chave", async () => {
  const key = crypto.randomUUID();
  await client.exec("ALTER TABLE audit_log ADD CONSTRAINT force_failure CHECK (false) NOT VALID");
  try {
    expect((await request("PATCH", bot, { allowDeploy: true }, key)).status).toBe(503);
    expect((await request("POST", path, { repo: "org/falha" })).status).toBe(503);
    expect(await client.query("SELECT id FROM project_repo WHERE repo='org/falha'")).toEqual([]);
    expect(await (await request("GET", bot)).json()).toMatchObject({ allowDeploy: false });
    expect(await client.query("SELECT key FROM idempotency_key WHERE key=$1", [key])).toEqual([]);
  } finally {
    await client.exec("ALTER TABLE audit_log DROP CONSTRAINT force_failure");
  }
});
