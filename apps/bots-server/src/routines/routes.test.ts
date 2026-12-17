import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  decodeRoutine,
  decodeRoutineList,
  decodeRoutineProposalList,
  decodeRoutineRunList,
} from "../../../../packages/contracts/src/bots/routines.ts";
import { createApp } from "../app.ts";
import { verifyAuditChain } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import { loadMigrations, migrate } from "../db/migrate.ts";
import { login, makeDeviceApp, ORIGIN, pairDevice, setupDatabase, type TestApp } from "../testing/devices.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { nextCron } from "./store.ts";

let client: SqlClient;
let app: TestApp;
let token: string;
let workspaceId: string;
let projectId: string;
const botId = crypto.randomUUID(),
  conversationId = crypto.randomUUID();
const draft = {
  name: "Resumo",
  prompt: "Resumir",
  triggerKind: "cron",
  triggerConfig: { expression: "0 9 * * *", timezone: "America/Sao_Paulo" },
  preapprovals: [],
};
const input = () => ({ ...draft, botId, projectId, conversationId });
beforeAll(async () => {
  ({ client } = await setupDatabase());
  const owner = makeDeviceApp(client);
  ({ token } = await pairDevice(owner.app, await login(owner.app)));
  app = createApp({
    isReady: async () => true,
    devices: owner.devices,
    vault: { client, webOrigin: ORIGIN, socket: async () => "cifrado" },
  });
  const [project] = await client.query<{ id: string; workspace_id: string }>(
    "SELECT id,workspace_id FROM project WHERE personal",
  );
  if (!project) throw new Error("Projeto ausente");
  projectId = project.id;
  workspaceId = project.workspace_id;
  await client.query(
    `INSERT INTO bot(workspace_id,id,name,face,brain) VALUES($1,$2,'Bot','{"color":"blue","accessory":"none"}','{"kind":"claude","model":"test"}')`,
    [workspaceId, botId],
  );
  await client.query("INSERT INTO bot_project(workspace_id,bot_id,project_id) VALUES($1,$2,$3)", [
    workspaceId,
    botId,
    projectId,
  ]);
  await client.query("INSERT INTO conversation(workspace_id,bot_id,project_id,id) VALUES($1,$2,$3,$4)", [
    workspaceId,
    botId,
    projectId,
    conversationId,
  ]);
}, 60000);
afterAll(async () => client.close());
function request(method: string, path: string, body?: unknown, key: string = crypto.randomUUID()) {
  return app.request(`/api/v1/${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "idempotency-key": key,
      origin: ORIGIN,
      "content-type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

test("0015 sobre 0014 e rollback da imagem anterior", async () => {
  const { client: db } = await createPgliteClient();
  try {
    const migrations = loadMigrations();
    const before = migrations.filter((m) => m.id < "0015");
    expect(before.at(-1)?.id).toBe("0014_projetos_bots");
    await migrate(db, before);
    expect(
      await migrate(
        db,
        migrations.filter((m) => m.id < "0016"),
      ),
    ).toEqual(["0015_rotinas"]);
    expect(await migrate(db, before)).toEqual([]);
  } finally {
    await db.close();
  }
}, 60000);

test("cron usa fuso IANA e verifica inclusive o intervalo na virada da hora", () => {
  expect(nextCron("0 9 * * *", "America/Sao_Paulo", new Date("2026-01-01T09:00:00Z"))).toBe("2026-01-01T12:00:00.000Z");
  for (const expression of ["*/4 * * * *", "0,59 * * * *", "* * * * *"])
    expect(() => nextCron(expression, "UTC")).toThrow();
  expect(() => nextCron("0 9 * * *", "Fuso/Inexistente")).toThrow();
});

test("CRUD autenticado, versão, idempotência, histórico, cursor e auditoria", async () => {
  expect((await app.request("/api/v1/routines")).status).toBe(401);
  expect((await request("POST", "routines", input(), "inválida")).status).toBe(400);
  // Gatilho de e-mail (#287): forma inválida é 400; conta inexistente ou sem `canRead` do bot é 503.
  expect((await request("POST", "routines", { ...input(), triggerKind: "email", triggerConfig: {} })).status).toBe(400);
  expect(
    (
      await request("POST", "routines", {
        ...input(),
        triggerKind: "email",
        triggerConfig: { accountId: crypto.randomUUID() },
      })
    ).status,
  ).toBe(503);
  expect(
    (await request("POST", "routines", { ...input(), preapprovals: [{ tool: "git.merge_pr", targetPattern: "*" }] }))
      .status,
  ).toBe(400);
  const key = crypto.randomUUID();
  const created = await request("POST", "routines", input(), key);
  expect(created.status).toBe(201);
  const r = decodeRoutine(await created.json());
  expect(r.nextRunAt).toBeDefined();
  expect(await (await request("POST", "routines", input(), key)).json()).toEqual(r);
  expect((await request("POST", "routines", { ...input(), name: "Outra" }, key)).status).toBe(409);
  const path = `routines/${r.id}`;
  expect((await request("PATCH", path, { version: 1, state: "paused" })).status).toBe(200);
  expect((await request("PATCH", path, { version: 1, state: "active" })).status).toBe(409);
  expect((await request("PATCH", path, { version: 2, state: "active" })).status).toBe(200);
  expect((await request("POST", `${path}/run`)).status).toBe(202);
  expect((await request("POST", `${path}/run`)).status).toBe(409);
  expect(decodeRoutineRunList(await (await request("GET", `${path}/runs`)).json()).items).toHaveLength(1);
  const second = decodeRoutine(await (await request("POST", "routines", input())).json());
  const page = async (after = "") => decodeRoutineList(await (await request("GET", `routines?limit=1${after}`)).json());
  const first = await page();
  expect(first.nextCursor).toBeTruthy();
  const next = await page(`&after=${first.nextCursor}`);
  expect(new Set([...first.items, ...next.items].map((i) => i.id))).toEqual(new Set([r.id, second.id]));
  await client.query("UPDATE bot_project SET removed_at=now() WHERE bot_id=$1", [botId]);
  try {
    expect((await request("GET", path)).status).toBe(404);
    expect((await request("POST", "routines", input(), key)).status).toBe(404);
    expect((await request("DELETE", path)).status).toBe(404);
    expect((await page()).items).toEqual([]);
  } finally {
    await client.query("UPDATE bot_project SET removed_at=NULL WHERE bot_id=$1", [botId]);
  }
  expect((await request("DELETE", path)).status).toBe(204);
  expect(await client.query("SELECT action FROM audit_log WHERE target=$1 ORDER BY seq", [`routine:${r.id}`])).toEqual(
    ["created", "paused", "resumed", "queued", "deleted"].map((s) => ({ action: `routine.${s}` })),
  );
  expect((await verifyAuditChain(client, workspaceId)).ok).toBe(true);
});

test("aceitar cria uma única rotina, rejeitar mantém a proposta sem rotina", async () => {
  for (const decision of ["reject", "accept"]) {
    const id = crypto.randomUUID();
    await client.query(
      `INSERT INTO routine_proposal(id,workspace_id,bot_id,project_id,conversation_id,run_id,call_id,draft)
 VALUES($1,$2,$3,$4,$5,gen_random_uuid(),'teste',$6::text::jsonb)`,
      [id, workspaceId, botId, projectId, conversationId, JSON.stringify(draft)],
    );
    const pending = decodeRoutineProposalList(await (await request("GET", "routine-proposals?state=pending")).json());
    expect(pending.items.some((p) => p.id === id)).toBe(true);
    const path = `routine-proposals/${id}/decision`;
    const body = { version: 1, decision, ...(decision === "accept" ? { overrides: { name: "Aprovada" } } : {}) };
    const result = await request("POST", path, body);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject(
      decision === "accept" ? { state: "accepted", routine: { name: "Aprovada" } } : { state: "rejected" },
    );
    expect((await request("POST", path, body)).status).toBe(409);
  }
  expect(await client.query("SELECT id FROM routine WHERE name='Aprovada'")).toHaveLength(1);
});

test("segredo de webhook só na primeira resposta, inclusive após rotação", async () => {
  const payload = { ...input(), triggerKind: "webhook", triggerConfig: {} };
  const key = crypto.randomUUID();
  const created = await request("POST", "routines", payload, key);
  expect(created.status).toBe(201);
  const { id, secret } = (await created.json()) as { id: string; secret: string };
  expect(secret).toHaveLength(43);
  expect(await (await request("POST", "routines", payload, key)).text()).not.toContain(secret);
  expect(await (await request("GET", `routines/${id}`)).text()).not.toContain(secret);
  const rotated = await request("POST", `routines/${id}/rotate-webhook-secret`);
  expect(rotated.status).toBe(200);
  expect(((await rotated.json()) as { secret: string }).secret).not.toBe(secret);
  expect((await request("DELETE", `routines/${id}`)).status).toBe(204);
});
