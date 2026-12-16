import { afterAll, beforeAll, expect, test } from "bun:test";
import { createApp } from "../app.ts";
import { verifyAuditChain } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import { CredentialStore } from "../machine/credentials.ts";
import { captureLogs, login, makeDeviceApp, ORIGIN, pairDevice, setupDatabase } from "../testing/devices.ts";
import type { VaultSocket } from "./client.ts";
import { vaultResolver } from "./resolve.ts";

const sentinel = crypto.randomUUID();
const credentials = new CredentialStore();
const envelopes = new Map<string, string>();
let broken = false;
const socket: VaultSocket = async (op, id, type, data) => {
  if (broken) throw new Error(sentinel);
  if (op === "seal") {
    const envelope = crypto.randomUUID();
    envelopes.set(id + type + envelope, data);
    return envelope;
  }
  const value = envelopes.get(id + type + data);
  if (!value) throw new Error("aad");
  return value;
};
let client: SqlClient, app: ReturnType<typeof createApp>, token: string, workspace: string, project: string;
let vault: ReturnType<typeof vaultResolver>;
async function machine() {
  const bot = crypto.randomUUID(),
    sessionId = crypto.randomUUID(),
    runId = crypto.randomUUID(),
    conversation = crypto.randomUUID();
  await client.query(
    `INSERT INTO bot(id,workspace_id,name,face,brain) VALUES($1,$2,$3,'{"color":"blue","accessory":"none"}','{"kind":"claude","model":"test"}')`,
    [bot, workspace, bot],
  );
  await client.query("INSERT INTO bot_project(workspace_id,bot_id,project_id) VALUES($1,$2,$3)", [
    workspace,
    bot,
    project,
  ]);
  await client.query(
    `INSERT INTO bot_session(workspace_id,bot_id,project_id,conversation_id,id,brain_kind)
  VALUES($1,$2,$3,$4,$5,'claude')`,
    [workspace, bot, project, conversation, sessionId],
  );
  await client.query(
    `INSERT INTO bot_turn(workspace_id,bot_id,project_id,conversation_id,session_id,run_id,message_id,slot,state)
  VALUES($1,$2,$3,$4,$5,$6,gen_random_uuid(),0,'running')`,
    [workspace, bot, project, conversation, sessionId, runId],
  );
  const auth = credentials.issue(bot);
  credentials.activate(auth.instanceId, "test");
  return { bot, caller: { kind: "machine" as const, ...auth, sessionId, runId } };
}
let a: Awaited<ReturnType<typeof machine>>, b: typeof a;
beforeAll(async () => {
  ({ client } = await setupDatabase());
  const devices = makeDeviceApp(client).app;
  token = (await pairDevice(devices, await login(devices))).token;
  const [row] = await client.query<{ id: string; workspace_id: string }>("SELECT * FROM project WHERE personal");
  if (!row) throw new Error("project");
  workspace = row.workspace_id;
  project = row.id;
  a = await machine();
  b = await machine();
  vault = vaultResolver(client, socket, credentials);
  app = createApp({ isReady: async () => true, vault: { client, socket, webOrigin: ORIGIN } });
}, 60000);
afterAll(async () => client.close());

function request(method: string, path = "", body?: unknown, key: string = crypto.randomUUID()) {
  return app.request(`/api/v1/secrets${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "Idempotency-Key": key },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function create(access: unknown, type = "api_key", name = "test") {
  const res = await request("POST", "", { name, type, access, value: sentinel });
  expect(res.status).toBe(201);
  const data = (await res.json()) as { id: string };
  expect(JSON.stringify(data)).not.toContain(sentinel);
  return data.id;
}
test("concessões alternativas, identidade e finalidade conferidas a cada uso", async () => {
  const ade = { kind: "ade" as const, token };
  const inject = vault.resolveForInjection;
  const id = await create({ botIds: [a.bot] });
  expect(await inject(a.caller, id, "environment")).toEqual({ value: sentinel, version: 1 });
  expect(await inject(b.caller, id, "environment")).toBeNull();
  expect(await inject({ ...a.caller, credential: b.caller.credential }, id, "environment")).toBeNull();
  expect(await inject({ ...a.caller, runId: b.caller.runId }, id, "environment")).toBeNull();
  expect(await inject(a.caller, id, "oauth")).toBeNull();
  expect(await inject(ade, id, "environment")).toBeNull();
  const desktop = await create({ ade: true });
  expect(await inject(a.caller, desktop, "environment")).toBeNull();
  expect((await inject(ade, desktop, "environment"))?.value).toBe(sentinel);
  expect(await inject(a.caller, await create({}), "environment")).toBeNull();
  const shared = await create({ allBots: true });
  expect((await inject(b.caller, shared, "environment"))?.value).toBe(sentinel);
  expect(await inject(ade, shared, "environment")).toBeNull();
  const inactive = crypto.randomUUID();
  await client.query("INSERT INTO project(id,workspace_id,name) VALUES($1,$2,'Outro')", [inactive, workspace]);
  const otherProject = await create({ projectIds: [inactive] });
  expect(await inject(a.caller, otherProject, "environment")).toBeNull();
  await client.query("INSERT INTO bot_project(workspace_id,bot_id,project_id) VALUES($1,$2,$3)", [
    workspace,
    a.bot,
    inactive,
  ]);
  expect(await inject(a.caller, otherProject, "environment")).toBeNull();
  const scoped = await create({ projectIds: [project] });
  const revoked = await machine();
  credentials.revoke(revoked.caller.instanceId);
  expect(await inject(revoked.caller, shared, "environment")).toBeNull();
  const third = await machine();
  expect((await inject(third.caller, scoped, "environment"))?.value).toBe(sentinel);
  await client.query("DELETE FROM bot_project WHERE bot_id=$1", [third.bot]);
  expect(await inject(third.caller, scoped, "environment")).toBeNull();
  expect(await inject(third.caller, shared, "environment")).toBeNull();
});
test("rotação preserva o AAD, versão obsoleta conflita e revogação é imediata", async () => {
  const id = await create({ allBots: true }, "env_bundle");
  const value = crypto.randomUUID();
  expect((await request("PATCH", `/${id}`, { version: 1, value })).status).toBe(200);
  expect((await request("PATCH", `/${id}`, { version: 1, value: sentinel })).status).toBe(409);
  expect(await vault.resolveForInjection(a.caller, id, "environment")).toEqual({ value, version: 2 });
  expect((await request("PATCH", `/${id}`, { version: 2, access: { botIds: [b.bot] } })).status).toBe(200);
  expect(await vault.resolveForInjection(a.caller, id, "environment")).toBeNull();
  expect((await vault.resolveForInjection(b.caller, id, "environment"))?.value).toBe(value);
  expect((await request("DELETE", `/${id}`)).status).toBe(204);
  expect(await vault.resolveForInjection(b.caller, id, "environment")).toBeNull();
  expect(await (await request("GET")).text()).not.toContain(id);
});
test("masters só no proxy inclusive após renomear e rotacionar", async () => {
  for (const [type, purpose] of [
    ["github_token", "github_master"],
    ["api_key", "cloudflare_master"],
  ] as const) {
    const id = await create({ allBots: true }, type, purpose);
    expect((await request("PATCH", `/${id}`, { version: 1, name: "outro", value: sentinel })).status).toBe(200);
    expect(await vault.resolveForInjection(a.caller, id, purpose)).toBeNull();
    expect(await vault.resolveForInjection(a.caller, id, "environment")).toBeNull();
    expect((await vault.resolveForProxy(a.caller, id, purpose))?.value).toBe(sentinel);
  }
});
test("audita cada leitura e injeção, falha fechada se a segunda gravação falhar", async () => {
  const id = await create({ allBots: true }, "oauth");
  await vault.resolveForProxy(a.caller, id, "oauth");
  await vault.resolveForInjection(a.caller, id, "oauth");
  const rows = await client.query("SELECT action FROM audit_log WHERE target=$1 ORDER BY seq", [`secret:${id}`]);
  expect(rows.map((row) => row.action)).toEqual(["vault.create", "vault.read", "vault.read", "vault.inject"]);
  expect((await verifyAuditChain(client, workspace)).ok).toBe(true);
  await client.exec("ALTER TABLE audit_log ADD CONSTRAINT reject_inject CHECK(action <> 'vault.inject') NOT VALID");
  try {
    await expect(vault.resolveForInjection(a.caller, id, "oauth")).rejects.toThrow("vault_unavailable");
  } finally {
    await client.exec("ALTER TABLE audit_log DROP CONSTRAINT reject_inject");
  }
});
test("HTTP exige autenticação, valida alvos e pagina metadados sem repetir o efeito", async () => {
  expect((await app.request("/api/v1/secrets")).status).toBe(401);
  const key = crypto.randomUUID();
  const body = {
    name: "item",
    type: "custom",
    value: sentinel,
    access: { botIds: [a.bot], projectIds: [project], ade: true, allBots: false },
  };
  const first = await request("POST", "", body, key);
  expect(first.status).toBe(201);
  const item = (await first.json()) as { access: unknown };
  expect(item.access).toEqual(body.access);
  expect(Object.keys(item).sort()).toEqual(["access", "id", "name", "type", "updatedAt", "version"]);
  expect(await (await request("POST", "", body, key)).json()).toEqual(item);
  expect((await request("POST", "", { ...body, value: crypto.randomUUID() }, key)).status).toBe(409);
  expect((await request("POST", "", { ...body, purpose: "environment" })).status).toBe(400);
  expect((await request("POST", "", { ...body, access: { botIds: [crypto.randomUUID()] } })).status).toBe(400);
  await create({});
  const page = (await (await request("GET", "?limit=1")).json()) as { items: unknown[]; nextCursor: string };
  expect(page.items).toHaveLength(1);
  const next = (await (await request("GET", `?limit=1&after=${page.nextCursor}`)).json()) as { items: unknown[] };
  expect(next.items).toHaveLength(1);
  expect(next.items).not.toEqual(page.items);
});

test("sentinela ausente de respostas, erros, logs, eventos, idempotência e auditoria", async () => {
  const logs = captureLogs();
  try {
    const id = await create({ allBots: true }, "custom");
    broken = true;
    expect(await vault.resolveForInjection(a.caller, id, "environment")).toBeNull();
    const error = await request("PATCH", `/${id}`, { version: 1, value: sentinel });
    expect(error.status).toBe(503);
    expect(await error.text()).not.toContain(sentinel);
    const list = await request("GET");
    expect(list.status).toBe(200);
    expect(list.headers.get("cache-control")).toBe("no-store");
    expect(await list.text()).not.toContain(sentinel);
    for (const table of ["workspace_event", "idempotency_key", "audit_log", "vault_secret"]) {
      expect(JSON.stringify(await client.query(`SELECT * FROM ${table}`))).not.toContain(sentinel);
    }
    expect(logs.lines.join(" ")).not.toContain(sentinel);
  } finally {
    broken = false;
    logs.restore();
  }
});
