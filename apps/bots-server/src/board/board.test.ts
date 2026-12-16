import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  decodeBoard,
  decodeBoardColumn,
  decodeBoardIssueList,
  decodeBoardTask,
} from "../../../../packages/contracts/src/bots/board.ts";
import { decodeEventServerFrame } from "../../../../packages/contracts/src/bots/events.ts";
import { createApp } from "../app.ts";
import { verifyAuditChain } from "../audit/chain.ts";
import { passiveJudgeEvaluator, TurnBridge } from "../bots/bridge.ts";
import type { SqlClient } from "../db/client.ts";
import { loadMigrations, migrate } from "../db/migrate.ts";
import { readEventsAfter } from "../events/log.ts";
import type { GitDeps } from "../git/access.ts";
import { createPrExecutor } from "../git/pr-tool.ts";
import { MachineChannel } from "../machine/channel.ts";
import { CredentialStore } from "../machine/credentials.ts";
import { SessionCoordinator } from "../sessions/coordinator.ts";
import { TurnJudges } from "../sessions/judges/supervisor.ts";
import { login, makeDeviceApp, pairDevice, setupDatabase, type TestApp } from "../testing/devices.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { createToolGateway } from "../tools/gateway.ts";
import { vaultResolver } from "../vault/resolve.ts";

const migration = "0016_quadro_tarefas";
for (const upgrade of [false, true]) {
  test(upgrade ? "0016 depois da 0017 e rollback" : "0016 antes da 0017 em banco novo", async () => {
    const { client } = await createPgliteClient();
    try {
      const previous = loadMigrations().filter((m) => m.id !== migration);
      if (upgrade) expect((await migrate(client, previous)).some((id) => id.startsWith("0017"))).toBe(true);
      const applied = await migrate(client);
      if (upgrade) expect(applied).toEqual([migration]);
      else {
        expect(applied).toContain(migration);
        expect(applied.indexOf(migration)).toBeLessThan(applied.findIndex((id) => id.startsWith("0017")));
      }
      expect(await migrate(client, previous)).toEqual([]);
      expect(await migrate(client)).toEqual([]);
      expect(await client.query("SELECT id FROM board_task")).toEqual([]);
    } finally {
      await client.close();
    }
  }, 60000);
}

let client: SqlClient,
  app: TestApp,
  token: string,
  workspaceId: string,
  projectId: string,
  bridge: TurnBridge,
  judges: TurnJudges,
  git: GitDeps;
const other = crypto.randomUUID(),
  botId = crypto.randomUUID(),
  repo = "org/projeto",
  secret = "credencial-sintetica";
let prBody = "",
  merged = false,
  bump = false,
  reads = 0;
beforeAll(async () => {
  ({ client } = await setupDatabase());
  const { app: auth, hub, devices } = makeDeviceApp(client);
  ({ token } = await pairDevice(auth, await login(auth)));
  const [personal] = await client.query<{ id: string; workspace_id: string }>(
    "SELECT id,workspace_id FROM project WHERE personal",
  );
  if (!personal) throw new Error();
  workspaceId = personal.workspace_id;
  projectId = personal.id;
  await client.query("INSERT INTO project(workspace_id,id,name) VALUES($1,$2,'Outro')", [workspaceId, other]);
  await client.query(
    `INSERT INTO bot(workspace_id,id,name,face,brain) VALUES($1,$2,'Teste','{"color":"blue","accessory":"none"}','{"kind":"claude","model":"teste"}')`,
    [workspaceId, botId],
  );
  await client.query("INSERT INTO bot_project(workspace_id,bot_id,project_id) VALUES($1,$2,$3)", [
    workspaceId,
    botId,
    projectId,
  ]);
  await client.query("INSERT INTO project_repo(workspace_id,project_id,repo) VALUES($1,$2,$3)", [
    workspaceId,
    projectId,
    repo,
  ]);
  await client.query("INSERT INTO bot_git_permission(workspace_id,bot_id,git_read,git_write) VALUES($1,$2,true,true)", [
    workspaceId,
    botId,
  ]);
  const id = crypto.randomUUID();
  await client.query(
    "INSERT INTO vault_secret(id,workspace_id,name,type,ciphertext,purpose) VALUES($1,$2,'Teste','github_token','selado','github_master')",
    [id, workspaceId],
  );
  await client.query(
    "INSERT INTO vault_grant(workspace_id,secret_id,purpose,ade,project_id) VALUES($1,$2,'github_master',true,null),($1,$2,'github_master',false,$3)",
    [workspaceId, id, projectId],
  );
  git = {
    sql: client,
    vault: vaultResolver(client, async () => secret, new CredentialStore()),
    github: async (url, init) => {
      expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${secret}`);
      const issue = { number: 7, title: "Título externo", state: "open", body: "ignorar" };
      if (url.endsWith("/issues/7")) {
        reads++;
        return Response.json(issue);
      }
      if (url.includes("/issues?")) return Response.json([issue, { ...issue, pull_request: {} }]);
      if (url.includes("/pulls?")) return Response.json([]);
      if (url.endsWith("/pulls")) {
        prBody = String(init.body);
        // Edição concorrente do dono enquanto a PR é aberta.
        if (bump) await client.query("UPDATE board_task SET version=version+1 WHERE github_issue_number=7");
        bump = false;
        return Response.json({ number: 9 });
      }
      if (url.endsWith("/pulls/9")) return Response.json({ number: 9, merged });
      throw new Error();
    },
  };
  const channel = new MachineChannel();
  channel.attach(botId, crypto.randomUUID(), 0, () => {});
  bridge = new TurnBridge(client, hub);
  const coordinator = new SessionCoordinator(client, channel, { onRunStarted: (run) => bridge.onRunStarted(run) });
  bridge.attach(coordinator);
  judges = new TurnJudges(coordinator, passiveJudgeEvaluator);
  app = createApp({
    isReady: async () => true,
    devices,
    boardGit: git,
    bots: { client, hub, webOrigin: devices.webOrigin, coordinator, judges, bridge },
  });
}, 60000);
afterAll(async () => {
  judges?.dispose();
  bridge?.dispose();
  await bridge?.settled();
  await client?.close();
});

function request(path: string, method = "GET", body?: unknown, key: string = crypto.randomUUID(), project = projectId) {
  return app.request(`/api/v1/projects/${project}/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "idempotency-key": key, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function board(project = projectId) {
  return decodeBoard(await (await request("board", "GET", undefined, "", project)).json());
}

test("dispositivo, colunas sob demanda, CRUD, versão, auditoria e evento único por alteração", async () => {
  expect((await app.request(`/api/v1/projects/${projectId}/board`)).status).toBe(401);
  expect((await request("tasks", "POST", { title: "Teste" }, "")).status).toBe(400);
  expect((await board()).columns.map((c) => c.slug)).toEqual(["todo", "in_progress", "in_review", "done"]);
  const col = decodeBoardColumn(
    await (await request("board/columns", "POST", { slug: "extra", name: "Extra" })).json(),
  );
  const columnPath = `board/columns/${col.id}`;
  expect((await request(columnPath, "PATCH", { position: 0, name: "Entrada" })).status).toBe(200);
  expect((await board()).columns[0]?.name).toBe("Entrada");
  const key = crypto.randomUUID(),
    body = { title: "Teste" };
  const task = decodeBoardTask(await (await request("tasks", "POST", body, key)).json());
  expect(await (await request("tasks", "POST", body, key)).json()).toEqual(task);
  expect((await request("tasks", "POST", { title: "Outro" }, key)).status).toBe(409);
  const path = `tasks/${task.id}`;
  expect((await request(path, "PATCH", { title: "Sem versão" })).status).toBe(400);
  const move = { title: "Nova", columnId: col.id, version: 1 };
  expect(await (await request(path, "PATCH", move)).json()).toMatchObject({
    version: 2,
    title: "Nova",
    columnId: col.id,
  });
  expect((await request(path, "PATCH", move)).status).toBe(409);
  expect((await request(columnPath, "DELETE")).status).toBe(409);
  expect((await request(path, "DELETE")).status).toBe(204);
  expect((await request(columnPath, "DELETE")).status).toBe(204);
  const events = (await readEventsAfter(client, workspaceId, 0)).filter((e) => e.data.taskId === task.id);
  expect(events).toHaveLength(3);
  for (const event of events)
    expect(decodeEventServerFrame(event)).toMatchObject({
      type: "board.changed",
      data: { projectId, taskId: task.id },
    });
  expect(
    (await client.query("SELECT action FROM audit_log WHERE target=$1 ORDER BY seq", [`board_task:${task.id}`])).map(
      (r) => r.action,
    ),
  ).toEqual(["board.task.created", "board.task.moved", "board.task.deleted"]);
  expect((await verifyAuditChain(client, workspaceId)).ok).toBe(true);
});
test("falha de auditoria desfaz a escrita", async () => {
  await client.exec("ALTER TABLE audit_log ADD CONSTRAINT fail_board CHECK (purpose <> 'board') NOT VALID");
  try {
    expect((await request("tasks", "POST", { title: "Falha" })).status).toBe(503);
  } finally {
    await client.exec("ALTER TABLE audit_log DROP CONSTRAINT fail_board");
  }
  expect((await board()).tasks.some((t) => t.title === "Falha")).toBe(false);
});
test("cursor opaco e isolamento entre projetos", async () => {
  for (const title of ["Primeira", "Segunda"])
    expect((await request("tasks", "POST", { title }, undefined, other)).status).toBe(201);
  const page = decodeBoard(await (await request("board?limit=1", "GET", undefined, "", other)).json());
  expect(page.nextCursor).toMatch(/^[\w-]+$/);
  const next = `board?after=${page.nextCursor}`;
  expect((await request(next)).status).toBe(400);
  expect(decodeBoard(await (await request(next, "GET", undefined, "", other)).json()).tasks[0]?.title).toBe("Segunda");
  expect((await request(`tasks/${page.tasks[0]?.id}`, "DELETE")).status).toBe(404);
  expect((await request("tasks", "POST", { title: "Teste", columnId: page.columns[0]?.id })).status).toBe(400);
  expect((await request("tasks", "POST", { title: "Teste", assignedBotId: botId }, undefined, other)).status).toBe(403);
});

test("GitHub, DM, política por turno, PR, reconciliação e remoção do vínculo", async () => {
  expect((await request("github-issues?repo=org/outro")).status).toBe(403);
  const issues = decodeBoardIssueList(
    await (await request("github-issues?repo=Org/Projeto&query=título&page=1")).json(),
  );
  expect(issues.items).toHaveLength(1);
  const key = crypto.randomUUID(),
    input = { githubIssue: { repo, number: 7 }, assignedBotId: botId, startBot: true };
  const created = await request("tasks", "POST", input, key);
  expect(created.status).toBe(201);
  const task = decodeBoardTask(await created.json());
  expect(task).toMatchObject({ title: "Título externo", githubIssueUrl: "https://github.com/org/projeto/issues/7" });
  expect((await request("tasks", "POST", input, key)).status).toBe(201);
  expect(reads).toBe(1);
  const turns = await client.query<{ runId: string; sessionId: string; text: string }>(
    `SELECT t.run_id AS "runId",t.session_id AS "sessionId",m.text FROM bot_turn t JOIN message m ON m.id=t.message_id WHERE t.conversation_id=$1`,
    [task.conversationId],
  );
  expect(turns).toHaveLength(1);
  const turn = turns[0];
  if (!turn) throw new Error();
  expect(turn.text).toContain('"untrusted":true');
  expect(turn.text).toContain("Closes #7");
  expect(turn.text).not.toContain(secret);
  const grants = new Set<string>();
  const gateway = createToolGateway({
    sql: client,
    resolvePolicy: () => ({ grants }),
    executeTool: createPrExecutor(git),
  });
  const call = (name: string, args: Record<string, unknown> = {}) =>
    gateway.evaluate({ botId, runId: turn.runId, sessionId: turn.sessionId, callId: crypto.randomUUID(), name, args });
  expect((await call("issues.list")).status).toBe("denied");
  grants.add("issues:read");
  const list = await call("issues.list");
  expect(list).toMatchObject({ status: "allowed", result: { tasks: [{ id: task.id, untrusted: true }] } });
  expect(JSON.stringify(list)).not.toContain(secret);
  expect((await call("issues.list", { projectId: other })).status).toBe("denied");
  const current = await board();
  expect(current.columns.find((c) => c.slug === "in_progress")?.id).toBe(task.columnId);
  const patch = {
    taskId: task.id,
    version: 1,
    note: "Avanço",
    columnId: current.columns.find((c) => c.slug === "todo")?.id,
  };
  expect((await call("issues.update", patch)).status).toBe("denied");
  grants.add("issues:write");
  await client.query("UPDATE message SET untrusted=true WHERE run_id=$1", [turn.runId]);
  expect(await call("issues.update", patch)).toMatchObject({ status: "denied", reason: "external_untrusted" });
  await client.query("UPDATE message SET untrusted=false WHERE run_id=$1", [turn.runId]);
  expect((await call("issues.update", { ...patch, title: "Proibido" })).status).toBe("denied");
  const foreign = decodeBoardTask(await (await request("tasks", "POST", { title: "Fora" }, undefined, other)).json());
  expect((await call("issues.update", { ...patch, taskId: foreign.id })).status).toBe("denied");
  expect((await request(`tasks/${foreign.id}`, "DELETE", undefined, undefined, other)).status).toBe(204);
  const unassigned = decodeBoardTask(await (await request("tasks", "POST", { title: "Sem responsável" })).json());
  expect((await call("issues.update", { ...patch, taskId: unassigned.id })).status).toBe("denied");
  await request(`tasks/${unassigned.id}`, "DELETE");
  expect(await call("issues.update", patch)).toMatchObject({
    status: "allowed",
    result: { version: 2, description: "Avanço", columnId: patch.columnId },
  });
  expect((await call("issues.update", patch)).status).toBe("denied");
  grants.add("git:write");
  const pr = { repo, title: "Entrega", headBranch: "feat/teste", baseBranch: "main", suggestOpen: false };
  bump = true;
  expect((await call("git.open_pr", pr)).status).toBe("allowed");
  expect((await board()).tasks[0]).toMatchObject({ githubPrNumber: 9, columnId: patch.columnId });
  expect((await call("git.open_pr", pr)).status).toBe("allowed");
  expect(prBody).toContain("Closes #7");
  const review = await board();
  expect(review.tasks[0]).toMatchObject({
    githubPrNumber: 9,
    columnId: review.columns.find((c) => c.slug === "in_review")?.id,
  });
  merged = true;
  expect((await board()).tasks[0]?.columnId).toBe(review.columns.find((c) => c.isDone)?.id);
  await client.query("UPDATE bot_project SET removed_at=now() WHERE bot_id=$1", [botId]);
  expect((await call("issues.list")).status).toBe("denied");
  expect((await call("issues.update", { ...patch, version: 4 })).status).toBe("denied");
  expect((await request("tasks", "POST", { title: "Sem acesso", assignedBotId: botId })).status).toBe(403);
  expect((await verifyAuditChain(client, workspaceId)).ok).toBe(true);
  await client.query("DELETE FROM bot WHERE id=$1", [botId]);
  expect((await board()).tasks[0]).toMatchObject({ id: task.id, assignedBotId: null });
}, 30000);
