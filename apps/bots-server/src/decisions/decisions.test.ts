import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { decisionKinds, decodeDecisionList } from "../../../../packages/contracts/src/bots/decisions.ts";
import { verifyAuditChain } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import { loadMigrations, migrate } from "../db/migrate.ts";
import { login, makeDeviceApp, ORIGIN, pairDevice, setupDatabase, type TestApp } from "../testing/devices.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { createToolGateway } from "../tools/gateway.ts";

let client: SqlClient, app: TestApp, token: string, workspaceId: string, projectId: string;
const botId = crypto.randomUUID(),
  conversationId = crypto.randomUUID(),
  sessionId = crypto.randomUUID(),
  runId = crypto.randomUUID(),
  messageId = crypto.randomUUID();
const turn = { botId, conversationId, sessionId, runId };
const memory = { scope: "global", proposedContent: "Método ghp_sintetico" };
const draft = { channelKind: "email", target: "caixa", body: "Resposta" };
beforeAll(async () => {
  ({ client } = await setupDatabase());
  ({ app } = makeDeviceApp(client));
  ({ token } = await pairDevice(app, await login(app)));
  const [p] = await client.query<{ id: string; workspace_id: string }>(
    "SELECT id,workspace_id FROM project WHERE personal",
  );
  if (!p) throw new Error("projeto");
  workspaceId = p.workspace_id;
  projectId = p.id;
  await client.query(
    `INSERT INTO bot(workspace_id,id,name,face,brain) VALUES($1,$2,'Bot','{"color":"blue","accessory":"none"}','{"kind":"claude","model":"test"}')`,
    [workspaceId, botId],
  );
  const ids = [workspaceId, botId, projectId, conversationId];
  await client.query("INSERT INTO bot_project(workspace_id,bot_id,project_id) VALUES($1,$2,$3)", ids.slice(0, 3));
  await client.query("INSERT INTO conversation(workspace_id,bot_id,project_id,id) VALUES($1,$2,$3,$4)", ids);
  await client.query(
    "INSERT INTO bot_session(workspace_id,bot_id,project_id,conversation_id,id,slot,brain_kind) VALUES($1,$2,$3,$4,$5,0,'claude')",
    [...ids, sessionId],
  );
  await client.query(
    "INSERT INTO message(workspace_id,conversation_id,id,run_id,role,text) VALUES($1,$2,$3,$4,'owner','teste')",
    [workspaceId, conversationId, messageId, runId],
  );
  await client.query(
    "INSERT INTO bot_turn(workspace_id,bot_id,project_id,conversation_id,session_id,run_id,message_id,slot,state) VALUES($1,$2,$3,$4,$5,$6,$7,0,'running')",
    [...ids, sessionId, runId, messageId],
  );
}, 60000);
beforeEach(async () => {
  await client.exec(`UPDATE bot_project SET removed_at=NULL; UPDATE message SET source=NULL,untrusted=false;
 DELETE FROM memory_proposal; DELETE FROM decision_draft; DELETE FROM bot_memory; DELETE FROM project_memory;
 DELETE FROM routine_proposal; DELETE FROM bot_feedback; DELETE FROM key_request; DELETE FROM tool_approval;`);
});
afterAll(async () => client.close());

function request(path: string, body?: unknown, key: string = crypto.randomUUID()) {
  return app.request(`/api/v1/${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${token}`,
      origin: ORIGIN,
      "idempotency-key": key,
      "content-type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
async function feed(query = "") {
  const res = await request(`decisions${query}`);
  expect(res.status).toBe(200);
  return decodeDecisionList(await res.json());
}
async function propose(args: Record<string, unknown>, callId: string = crypto.randomUUID()) {
  const result = await createToolGateway({ sql: client }).evaluate({
    ...turn,
    callId,
    name: "scope" in args ? "memory.propose" : "draft.create",
    args,
  });
  if (result.status !== "allowed") throw new Error(JSON.stringify(result));
  return (result.result as { id: string }).id;
}

test("0017 sobre 0015 sem 0016, reaplicação e imagem anterior", async () => {
  const { client: db } = await createPgliteClient();
  try {
    const all = loadMigrations(),
      previous = all.filter((m) => m.id < "0016");
    expect(previous.at(-1)?.id).toBe("0015_rotinas");
    await migrate(db, previous);
    const next = [...previous, ...all.filter((m) => m.id === "0017_decisoes")];
    expect(await migrate(db, next)).toEqual(["0017_decisoes"]);
    expect(await migrate(db, next)).toEqual([]);
    expect(await migrate(db, previous)).toEqual([]);
  } finally {
    await db.close();
  }
}, 60000);

test("seis fontes, desempate, filtros, contagem global e projeção segura", async () => {
  const ids = [workspaceId, botId, projectId, conversationId, runId];
  await client.query(
    `INSERT INTO tool_approval(workspace_id,bot_id,project_id,conversation_id,run_id,session_id,call_id,tool,tool_class,action,target,risk,approval_reason,origin_kind,args_hash,expires_at)
 VALUES($1,$2,$3,$4,$5,$6,'interno','test','sensitive','Revisar','alvo','high','sensitive_action','owner',repeat('a',64),now()+interval '1 day')`,
    [...ids, sessionId],
  );
  await client.query(
    `INSERT INTO key_request(workspace_id,bot_id,project_id,conversation_id,run_id,session_id,call_id,purpose,secret_name,requested_secret_id,expires_at)
 VALUES($1,$2,$3,$4,$5,$6,'interno','environment','CHAVE',gen_random_uuid(),now()+interval '1 day')`,
    [...ids, sessionId],
  );
  await client.query(
    `WITH feedback AS (INSERT INTO bot_feedback(workspace_id,bot_id,project_id,conversation_id,run_id,message_id,kind,text) VALUES($1,$2,$3,$4,$5,$6,'correction','teste') RETURNING id)
 INSERT INTO instruction_proposal(workspace_id,bot_id,project_id,conversation_id,run_id,message_id,feedback_id,kind,before_instructions,after_instructions,base_version)
 SELECT $1,$2,$3,$4,$5,$6,id,'correction','','novo',1 FROM feedback`,
    [...ids, messageId],
  );
  await client.query(
    `INSERT INTO routine_proposal(workspace_id,bot_id,project_id,conversation_id,run_id,call_id,draft)
 VALUES($1,$2,$3,$4,$5,'interno','{"name":"Resumo","prompt":"teste","triggerKind":"cron","triggerConfig":{"secret":"interno"}}')`,
    ids,
  );
  const id = await propose(memory);
  await propose(draft);
  await client.exec(
    "UPDATE memory_proposal SET created_at='2026-01-01T00:00:00.123456Z'; UPDATE decision_draft SET created_at='2026-01-01T00:00:00.123456Z',id=(SELECT id FROM memory_proposal)",
  );
  const all = await feed();
  expect(all.counts.pending).toBe(6);
  for (const k of decisionKinds) expect(all.counts.byKind[k]).toBe(1);
  const items = [];
  let page = await feed("?limit=1");
  for (let i = 0; i < 6; i++) {
    items.push(...page.items);
    if (!page.nextCursor) break;
    expect(page.nextCursor).toMatch(/^[\w-]+$/);
    page = await feed(`?limit=1&after=${page.nextCursor}`);
  }
  expect(items).toEqual([...all.items]);
  expect(items).toHaveLength(6);
  expect(JSON.stringify(all)).not.toMatch(/interno|sintetico|args_hash|requestedSecret|a{64}/);
  expect((await feed(`?kind=memory_proposal&botId=${botId}&projectId=${projectId}`)).items[0]?.id).toBe(id);
  for (const key of ["botId", "projectId"])
    expect((await feed(`?${key}=${crypto.randomUUID()}`)).items).toHaveLength(0);
  for (const q of ["limit=0", "after=abc", "kind=unknown", "state=accepted"])
    expect((await request(`decisions?${q}`)).status).toBe(400);
  expect(
    (
      await client.query(
        "SELECT data->>'pendingCount' AS total FROM workspace_event WHERE type='decision.changed' ORDER BY seq DESC LIMIT 1",
      )
    )[0]?.total,
  ).toBe("6");
});
test("aceite global único, versão, edição redigida e auditoria", async () => {
  const callId = crypto.randomUUID(),
    id = await propose(memory, callId);
  expect(await propose(memory, callId)).toBe(id);
  expect(await client.query("SELECT proposed_content FROM memory_proposal")).toEqual([
    { proposed_content: "Método [oculto]" },
  ]);
  expect(await client.query("SELECT id FROM bot_memory")).toHaveLength(0);
  const path = `memory-proposals/${id}/decision`,
    key = crypto.randomUUID(),
    body = { version: 1, decision: "accept", editedContent: "Novo token=sentinela" };
  expect((await request(path, { ...body, version: 2 })).status).toBe(409);
  for (const k of [key, key, crypto.randomUUID()]) expect((await request(path, body, k)).status).toBe(200);
  expect((await request(path, { version: 1, decision: "reject" }, key)).status).toBe(409);
  expect((await request(path, { version: 1, decision: "reject" })).status).toBe(409);
  expect(await client.query("SELECT project_id,content FROM bot_memory")).toEqual([
    { project_id: null, content: "Novo [oculto]" },
  ]);
  expect((await feed("?state=resolved")).items[0]?.version).toBe(2);
  expect(
    await client.query("SELECT id FROM audit_log WHERE action='memory_proposal.accepted' AND target=$1", [
      `memory_proposal:${id}`,
    ]),
  ).toHaveLength(1);
  expect((await verifyAuditChain(client, workspaceId)).ok).toBe(true);
  await client.exec("UPDATE bot_project SET removed_at=now()");
  expect((await request(path, body, key)).status).toBe(404);
});

test("origem externa impede memória global e marca fatos e rascunhos sem enviar", async () => {
  await client.exec("UPDATE message SET source='email',untrusted=true");
  const gateway = createToolGateway({ sql: client });
  expect(
    await gateway.evaluate({ ...turn, name: "memory.propose", callId: crypto.randomUUID(), args: memory }),
  ).toMatchObject({ status: "denied", reason: "external_untrusted" });
  const id = await propose({ ...memory, scope: "project" }),
    draftId = await propose(draft);
  const list = await feed();
  expect(list.items).toHaveLength(2);
  expect(list.items.every((i) => i.external && i.state === "pending")).toBe(true);
  expect((await request(`memory-proposals/${id}/decision`, { version: 1, decision: "accept" })).status).toBe(200);
  expect(await client.query("SELECT author_bot_id,external,content FROM project_memory")).toEqual([
    { author_bot_id: botId, external: true, content: "Método [oculto]" },
  ]);
  const path = `drafts/${draftId}/decision`,
    body = { version: 1, decision: "approve", editedBody: "Revisado" },
    key = crypto.randomUUID();
  for (let i = 0; i < 2; i++) expect((await request(path, body, key)).status).toBe(200);
  expect(await client.query("SELECT body,state FROM decision_draft")).toEqual([
    { body: "Revisado", state: "approved" },
  ]);
  expect((await feed()).counts.pending).toBe(0);
});

test("recusa e descarte idempotentes, sem edição ou gravação de memória", async () => {
  for (const [path, decision, action] of [
    [`memory-proposals/${await propose(memory)}/decision`, "reject", "memory_proposal.rejected"],
    [`drafts/${await propose(draft)}/decision`, "discard", "decision_draft.discarded"],
  ] as const) {
    const key = crypto.randomUUID(),
      body = { version: 1, decision };
    expect((await request(path, { ...body, editedBody: "alterado" })).status).toBe(400);
    for (let i = 0; i < 2; i++) expect((await request(path, body, key)).status).toBe(200);
    expect(await client.query("SELECT id FROM audit_log WHERE action=$1", [action])).toHaveLength(1);
  }
  expect(await client.query("SELECT id FROM bot_memory")).toHaveLength(0);
});

test("falha da auditoria reverte cartão, evento e memória, desvínculo bloqueia decisão", async () => {
  const [before] = await client.query("SELECT count(*) AS total FROM workspace_event");
  const path = `memory-proposals/${await propose(memory)}/decision`,
    body = { version: 1, decision: "accept" };
  await client.exec(
    "ALTER TABLE audit_log ADD CONSTRAINT fail_decision CHECK (action <> 'memory_proposal.accepted') NOT VALID",
  );
  try {
    expect((await request(path, body)).status).toBe(503);
  } finally {
    await client.exec("ALTER TABLE audit_log DROP CONSTRAINT fail_decision");
  }
  expect(await client.query("SELECT id FROM bot_memory")).toHaveLength(0);
  expect((await feed()).counts.pending).toBe(1);
  expect(Number((await client.query("SELECT count(*) AS total FROM workspace_event"))[0]?.total)).toBe(
    Number(before?.total) + 1,
  );
  await client.exec("UPDATE bot_project SET removed_at=now()");
  expect((await request(path, body)).status).toBe(404);
  expect((await feed()).counts.pending).toBe(0);
  expect(await client.query("SELECT state FROM memory_proposal")).toEqual([{ state: "pending" }]);
});
