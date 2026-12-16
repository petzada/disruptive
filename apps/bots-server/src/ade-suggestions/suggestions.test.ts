import { afterAll, beforeAll, expect, test } from "bun:test";
import { decodeAdeSuggestionList } from "../../../../packages/contracts/src/bots/ade-suggestions.ts";
import { decodeEventServerFrame } from "../../../../packages/contracts/src/bots/events.ts";
import { verifyAuditChain } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import { readEventsAfter } from "../events/log.ts";
import { login, makeDeviceApp, pairDevice, setupDatabase, type TestApp } from "../testing/devices.ts";
import { createToolGateway } from "../tools/gateway.ts";

let sql: SqlClient, app: TestApp, token: string, workspaceId: string;
const repo = "org/repo";
const args = { kind: "pr", repo, branch: "feature/test", baseBranch: "main", title: "Revisar mudança", prNumber: 7 };
async function seed(ws: string, project: string) {
  const bot = crypto.randomUUID(),
    conv = crypto.randomUUID(),
    session = crypto.randomUUID(),
    msg = crypto.randomUUID(),
    run = crypto.randomUUID();
  await sql.exec(`
 INSERT INTO bot(id,workspace_id,name,face,brain) VALUES ('${bot}','${ws}','Bot-${bot.slice(0, 8)}','{"color":"blue","accessory":"none"}','{"kind":"claude","model":"test"}');
 INSERT INTO bot_project(workspace_id,bot_id,project_id) VALUES ('${ws}','${bot}','${project}');
 INSERT INTO conversation(id,workspace_id,bot_id,project_id) VALUES ('${conv}','${ws}','${bot}','${project}');
 INSERT INTO bot_session(id,workspace_id,bot_id,project_id,conversation_id,slot,brain_kind) VALUES ('${session}','${ws}','${bot}','${project}','${conv}',0,'claude');
 INSERT INTO message(id,workspace_id,conversation_id,role,text,run_id) VALUES ('${msg}','${ws}','${conv}','owner','Revisar','${run}');
 INSERT INTO bot_turn(workspace_id,bot_id,project_id,conversation_id,run_id,message_id,slot,session_id,state)
 VALUES ('${ws}','${bot}','${project}','${conv}','${run}','${msg}',0,'${session}','running');
 INSERT INTO project_repo(workspace_id,project_id,repo) VALUES ('${ws}','${project}','org/repo');`);
  return {
    conversationId: conv,
    request: {
      botId: bot,
      runId: run,
      sessionId: session,
      callId: crypto.randomUUID(),
      name: "ade.suggest_open",
      args,
    },
  };
}
let turn: Awaited<ReturnType<typeof seed>>, other: typeof turn;
const policy = () => ({ grants: new Set(["ade:suggest"]) });
beforeAll(async () => {
  ({ client: sql } = await setupDatabase());
  ({ app } = makeDeviceApp(sql));
  ({ token } = await pairDevice(app, await login(app)));
  const [p] = await sql.query<{ workspace_id: string; id: string }>(
    "SELECT workspace_id,id FROM project WHERE personal",
  );
  if (!p) throw new Error();
  workspaceId = p.workspace_id;
  turn = await seed(workspaceId, p.id);
  const ws = crypto.randomUUID(),
    project = crypto.randomUUID();
  await sql.query("INSERT INTO workspace(id,name) VALUES ($1,'Outro')", [ws]);
  await sql.query("INSERT INTO project(id,workspace_id,name) VALUES ($1,$2,'Outro')", [project, ws]);
  other = await seed(ws, project);
}, 60000);
afterAll(() => sql.close());

test("gateway recusa escopo ausente, alvo inválido, bot de fora e origem externa", async () => {
  const req = turn.request;
  expect(await createToolGateway({ sql }).evaluate(req)).toMatchObject({ status: "denied", reason: "missing_scope" });
  const gateway = createToolGateway({ sql, resolvePolicy: policy });
  const outside = { ...req, args: { ...args, repo: "org/outro" } };
  expect(await gateway.evaluate(outside)).toMatchObject({ status: "denied", reason: "repo_not_in_project" });
  expect(await gateway.revalidate(outside)).toMatchObject({ ok: false, reason: "repo_not_in_project" });
  for (const patch of [
    { repo: "../repo" },
    { branch: "-a" },
    { branch: "a\nb" },
    { baseBranch: "-b" },
    { url: "https://github.com.evil.test/org/repo/pull/7" },
    { url: "https://github.com/org/repo/pull/8" },
    { prNumber: 0 },
    { prNumber: 1.2 },
    { prNumber: 2147483648 },
    { projectId: crypto.randomUUID() },
  ]) {
    expect(await gateway.evaluate({ ...req, args: { ...args, ...patch } })).toMatchObject({ status: "denied" });
  }
  expect(await gateway.evaluate({ ...req, botId: other.request.botId })).toMatchObject({
    status: "denied",
    reason: "run_bot_mismatch",
  });
  for (const source of ["email", "web", "whatsapp", null]) {
    await sql.query("UPDATE message SET source=$1,untrusted=$2 WHERE run_id=$3", [source, source === null, req.runId]);
    expect(await gateway.evaluate(req)).toMatchObject({ status: "denied", reason: "external_untrusted" });
  }
  await sql.query("UPDATE message SET untrusted=false WHERE run_id=$1", [req.runId]);
  expect(await sql.query("SELECT id FROM ade_suggestion WHERE run_id=$1", [req.runId])).toHaveLength(0);
});

function opened(id: string, key: string = crypto.randomUUID(), body = "") {
  return app.request(`/api/v1/ade-suggestions/${id}/opened`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "idempotency-key": key },
    body,
  });
}
const list = (id: string, query = "") =>
  app.request(`/api/v1/conversations/${id}/suggestions${query}`, { headers: { authorization: `Bearer ${token}` } });

test("cartão, evento durável, paginação e abertura idempotente por dispositivo e workspace", async () => {
  const notified: string[] = [];
  const gateway = createToolGateway({ sql, resolvePolicy: policy, hub: { notify: (ws) => notified.push(ws) } });
  expect(await gateway.evaluate({ ...turn.request, args: { ...args, repo: "Org/Repo" } })).toMatchObject({
    status: "allowed",
  });
  expect(notified).toEqual([workspaceId]);
  const [event] = (await readEventsAfter(sql, workspaceId, 0)).filter((e) => e.type === "ade-suggestion.created");
  expect(decodeEventServerFrame(event)).toMatchObject({
    data: { repo, prNumber: 7, conversationId: turn.conversationId },
  });
  expect(
    await gateway.evaluate({
      ...turn.request,
      callId: crypto.randomUUID(),
      args: { kind: "task", repo, title: "Tarefa" },
    }),
  ).toMatchObject({ status: "allowed" });
  const page = decodeAdeSuggestionList(await (await list(turn.conversationId, "?limit=1")).json());
  const card = page.items[0];
  if (!card || !page.nextCursor) throw new Error();
  expect(card).toMatchObject({ ...args, id: event?.data.id, url: "https://github.com/org/repo/pull/7" });
  expect(
    decodeAdeSuggestionList(await (await list(turn.conversationId, `?after=${page.nextCursor}`)).json()).items[0]?.kind,
  ).toBe("task");
  expect((await app.request(`/api/v1/conversations/${turn.conversationId}/suggestions`)).status).toBe(401);
  expect((await app.request(`/api/v1/ade-suggestions/${card.id}/opened`, { method: "POST" })).status).toBe(401);
  expect((await opened(card.id, "")).status).toBe(400);
  const key = crypto.randomUUID();
  const first = await opened(card.id, key);
  expect(first.status).toBe(200);
  const response = await first.json();
  expect(await (await opened(card.id, key)).json()).toEqual(response);
  expect(await (await opened(card.id)).json()).toEqual(response);
  expect((await opened(card.id, key, "{}")).status).toBe(409);
  expect(
    await sql.query("SELECT action FROM audit_log WHERE target=$1 ORDER BY seq", [`ade_suggestion:${card.id}`]),
  ).toEqual([{ action: "ade_suggestion.created" }, { action: "ade_suggestion.opened" }]);
  expect((await verifyAuditChain(sql, workspaceId)).ok).toBe(true);
  expect(await gateway.evaluate(other.request)).toMatchObject({ status: "allowed" });
  const [foreign] = await sql.query<{ id: string }>("SELECT id FROM ade_suggestion WHERE run_id=$1", [
    other.request.runId,
  ]);
  if (!foreign) throw new Error();
  expect((await list(other.conversationId)).status).toBe(404);
  expect((await opened(foreign.id)).status).toBe(404);
});

test("falha de auditoria reverte cartão e evento", async () => {
  const before = await readEventsAfter(sql, workspaceId, 0);
  const gateway = createToolGateway({
    sql,
    resolvePolicy: policy,
    recordAudit: async () => {
      throw new Error();
    },
  });
  expect(
    await gateway.evaluate({ ...turn.request, args: { kind: "branch", branch: "rollback", title: "Teste", repo } }),
  ).toMatchObject({ status: "denied", reason: "audit_failed" });
  expect(await sql.query("SELECT id FROM ade_suggestion WHERE branch='rollback'")).toHaveLength(0);
  expect(await readEventsAfter(sql, workspaceId, 0)).toEqual(before);
});

test("desvínculo impede criar, listar e abrir cartões, inclusive durante a autorização", async () => {
  const project = crypto.randomUUID();
  await sql.query("INSERT INTO project(id,workspace_id,name) VALUES ($1,$2,'Temporário')", [project, workspaceId]);
  const { request, conversationId } = await seed(workspaceId, project);
  const gateway = createToolGateway({ sql, resolvePolicy: policy });
  expect(await gateway.evaluate(request)).toMatchObject({ status: "allowed" });
  const [card] = decodeAdeSuggestionList(await (await list(conversationId)).json()).items;
  if (!card) throw new Error();
  const key = crypto.randomUUID();
  expect((await opened(card.id, key)).status).toBe(200);

  const concurrent = createToolGateway({
    sql,
    resolvePolicy: async () => {
      await sql.query("UPDATE bot_project SET removed_at=now() WHERE workspace_id=$1 AND bot_id=$2 AND project_id=$3", [
        workspaceId,
        request.botId,
        project,
      ]);
      return policy();
    },
  });
  expect(await concurrent.evaluate({ ...request, callId: crypto.randomUUID() })).toMatchObject({ status: "denied" });
  expect(await gateway.evaluate({ ...request, callId: crypto.randomUUID() })).toMatchObject({
    status: "denied",
    reason: "bot_not_in_project",
  });
  expect(await sql.query("SELECT id FROM ade_suggestion WHERE run_id=$1", [request.runId])).toEqual([{ id: card.id }]);
  expect((await list(conversationId)).status).toBe(404);
  expect((await opened(card.id, key)).status).toBe(404);
  expect((await opened(card.id)).status).toBe(404);
});
