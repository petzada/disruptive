import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { MachineChannel } from "../machine/channel.ts";
import type { RunnerSessionFrame, ServerSessionFrame } from "../machine/contracts.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { SessionCoordinator, type TurnEvent, type TurnRequest } from "./coordinator.ts";
import { getSession } from "./store.ts";

const id = () => crypto.randomUUID();
const workspaceId = id(),
  botId = id(),
  projectId = id(),
  conversationId = id(),
  instance = id();
const scope = { workspaceId, botId, projectId, conversationId };
let db: SqlClient;
let channel: MachineChannel;
let coordinator: SessionCoordinator;
let now = 0;
const sent: ServerSessionFrame[] = [];
const events: TurnEvent[] = [];
const request = (): TurnRequest => ({
  ...scope,
  runId: id(),
  messageId: id(),
  text: "texto",
  instructions: "prefixo",
  brain: { kind: "claude", model: "claude-sonnet-5-5" },
});
const messages = () => sent.filter((f) => f.type === "message").map((f) => f.runId);
function startOf(req: TurnRequest) {
  const frame = sent.find((f) => f.type === "session.start" && f.runId === req.runId);
  if (!frame) throw new Error("pedido sem início");
  return frame;
}
function receive(req: TurnRequest, type: RunnerSessionFrame["type"], payload: unknown = {}) {
  channel.runnerFrame(instance, {
    v: 1,
    id: id(),
    seq: 1,
    runId: req.runId,
    sessionId: startOf(req).sessionId,
    type,
    payload,
  } as RunnerSessionFrame);
}
function tool(req: TurnRequest) {
  receive(req, "tool.request", { callId: id(), name: "teste", args: {} });
  expect(sent.at(-1)).toMatchObject({ type: "tool.result", runId: req.runId, payload: { outcome: "denied" } });
}
function attach() {
  channel.attach(botId, instance, 0, (f) => sent.push(f));
}
function boot(maxSessions?: number) {
  channel = new MachineChannel();
  coordinator = new SessionCoordinator(db, channel, { now: () => now, ...(maxSessions ? { maxSessions } : {}) });
  coordinator.subscribe((event) => events.push(event));
}
beforeAll(async () => {
  ({ client: db } = await createPgliteClient());
  await migrate(db);
  await db.query("INSERT INTO workspace(id,name) VALUES ($1,'w')", [workspaceId]);
  await db.query(
    `INSERT INTO bot(id,workspace_id,name,face,brain) VALUES ($1,$2,'Ana','{"color":"violet","accessory":"none"}','{"kind":"claude","model":"claude-sonnet-5-5"}')`,
    [botId, workspaceId],
  );
  await db.query("INSERT INTO project(id,workspace_id,name) VALUES ($1,$2,'Site')", [projectId, workspaceId]);
  await db.query("INSERT INTO bot_project(workspace_id,bot_id,project_id) VALUES ($1,$2,$3)", [
    workspaceId,
    botId,
    projectId,
  ]);
}, 60000);
beforeEach(async () => {
  await coordinator?.settled();
  await db.exec("DELETE FROM bot_turn; DELETE FROM bot_session");
  sent.length = events.length = now = 0;
  boot();
  attach();
});
afterAll(async () => {
  await coordinator.settled();
  await db.close();
});

for (const [elapsed, called] of [
  [60000, false],
  [60000, true],
  [60001, false],
  [60001, true],
] as const) {
  test(`${elapsed} ms, ferramenta ${called ? "solicitada" : "ausente"}`, async () => {
    const a = request(),
      b = request();
    await coordinator.startTurn(a);
    if (called) tool(a);
    now = elapsed;
    const parallel = elapsed > 60000 && called;
    expect(await coordinator.startTurn(b)).toMatchObject({ ok: true, queued: !parallel });
    expect(messages()).toEqual(parallel ? [a.runId, b.runId] : [a.runId]);
    if (parallel) expect(startOf(a).sessionId).not.toBe(startOf(b).sessionId);
  });
}

test("duas ocupadas, resultados fora de ordem, parada e resposta à irmã", async () => {
  const a = request(),
    b = request(),
    c = request(),
    d = request();
  await coordinator.startTurn(a);
  tool(a);
  now = 60001;
  await coordinator.startTurn(b);
  tool(b);
  now += 60001;
  await coordinator.startTurn({ ...c, replyToRunId: b.runId });
  await coordinator.startTurn(d);
  expect(messages()).toEqual([a.runId, b.runId]);
  receive(b, "delta", { offset: 0, text: "B" });
  receive(a, "delta", { offset: 0, text: "A" });
  await coordinator.interrupt(a.runId);
  await coordinator.interrupt(a.runId);
  expect(sent.filter((f) => f.type === "interrupt")).toEqual([
    expect.objectContaining({ runId: a.runId, sessionId: startOf(a).sessionId }),
  ]);
  receive(a, "failed", { code: "interrupted" });
  await coordinator.settled();
  expect(messages()).toEqual([a.runId, b.runId]);
  receive(b, "done", { resumeId: "cli-b" });
  await coordinator.settled();
  expect(startOf(c)).toMatchObject({ sessionId: startOf(b).sessionId, payload: { resumeId: "cli-b" } });
  const correlation = (type: string, r: TurnRequest) => [type, r.messageId, r.runId, startOf(r).sessionId];
  expect(events.map((e) => [e.type, e.messageId, e.runId, e.sessionId])).toEqual([
    correlation("delta", b),
    correlation("delta", a),
    correlation("failed", a),
    correlation("done", b),
  ]);
  expect((await getSession(db, workspaceId, startOf(a).sessionId))?.resumeId).toBeUndefined();
  receive(c, "done");
  await coordinator.settled();
  expect(messages()).toEqual([a.runId, b.runId, c.runId, d.runId]);
});

test("correção espera o alvo mesmo quando seria possível abrir uma irmã", async () => {
  const a = request(),
    b = request();
  await coordinator.startTurn(a);
  tool(a);
  now = 90000;
  expect(await coordinator.startTurn({ ...b, replyToRunId: a.runId })).toMatchObject({ queued: true });
  expect(await coordinator.startTurn({ ...request(), conversationId: id(), replyToRunId: a.runId })).toMatchObject({
    ok: false,
    reason: "unknown_run",
  });
  receive(a, "done", { resumeId: "cli-a" });
  await coordinator.settled();
  expect(startOf(b)).toMatchObject({ sessionId: startOf(a).sessionId, payload: { resumeId: "cli-a" } });
});

test("reinício antes da reconexão preserva FIFO e deduplica na fila, em execução e após o resultado", async () => {
  const a = request(),
    b = request(),
    c = request();
  const results = await Promise.all([a, b, c, { ...b, runId: id() }].map((req) => coordinator.startTurn(req)));
  expect(results[3]).toMatchObject({ duplicate: true, queued: true, runId: b.runId });
  expect(messages()).toEqual([a.runId]);
  boot();
  await coordinator.settled();
  expect(events.at(-1)).toMatchObject({ type: "lost", runId: a.runId, messageId: a.messageId });
  attach();
  await coordinator.settled();
  expect(messages()).toEqual([a.runId, b.runId]);
  expect(await coordinator.startTurn({ ...b, messageId: id() })).toMatchObject({ duplicate: true, runId: b.runId });
  receive(b, "done", { resumeId: "continua" });
  await coordinator.settled();
  expect(startOf(c)).toMatchObject({ payload: { resumeId: "continua" } });
  receive(c, "done");
  await coordinator.settled();
  boot();
  attach();
  expect(await coordinator.startTurn({ ...b, runId: id() })).toMatchObject({ ok: false, reason: "finished" });
  expect(await coordinator.startTurn(a)).toMatchObject({ ok: false, reason: "finished" });
  expect(messages()).toEqual([a.runId, b.runId, c.runId]);
});

test("limite configurável, fila independente por conversa e cancelamento antes da entrega", async () => {
  await coordinator.settled();
  boot(1);
  attach();
  const a = request(),
    b = request(),
    c = { ...request(), conversationId: id() };
  await coordinator.startTurn(a);
  tool(a);
  now = 70000;
  expect(await coordinator.startTurn(b)).toMatchObject({ queued: true });
  await coordinator.startTurn(c);
  expect(await coordinator.interrupt(b.runId)).toEqual({ ok: true, duplicate: false });
  expect(await coordinator.interrupt(b.runId)).toEqual({ ok: true, duplicate: true });
  receive(a, "done");
  await coordinator.settled();
  expect(messages()).toEqual([a.runId, c.runId]);
  expect(sent.some((f) => f.type === "interrupt")).toBe(false);
  expect(events.filter((e) => e.runId === b.runId)).toEqual([
    expect.objectContaining({ type: "failed", code: "interrupted", messageId: b.messageId }),
  ]);
});

test("aguarda espaço para os dois quadros e retoma no ack", async () => {
  await coordinator.settled();
  channel = new MachineChannel({ maxUnacked: 3 });
  coordinator = new SessionCoordinator(db, channel);
  attach();
  const a = request(),
    b = request();
  await coordinator.startTurn(a);
  await coordinator.startTurn(b);
  receive(a, "done");
  await coordinator.settled();
  expect(sent.map((f) => f.type)).toEqual(["session.start", "message"]);
  channel.acknowledge(instance, 2);
  await coordinator.settled();
  expect(messages()).toEqual([a.runId, b.runId]);
});

test("com as duas sessões ocupadas, o próximo independente aguarda e reutiliza a irmã", async () => {
  const a = request(),
    b = request(),
    c = request();
  await coordinator.startTurn(a);
  tool(a);
  now = 60001;
  await coordinator.startTurn(b);
  expect(await coordinator.startTurn(c)).toMatchObject({ queued: true, sessionId: startOf(b).sessionId });
  expect(messages()).toEqual([a.runId, b.runId]);
  receive(b, "done", { resumeId: "cli-b" });
  await coordinator.settled();
  expect(startOf(c)).toMatchObject({ sessionId: startOf(b).sessionId, payload: { resumeId: "cli-b" } });
  expect(messages()).toEqual([a.runId, b.runId, c.runId]);
});

test("session.start isola o contexto por projeto e atualiza na retomada apenas com vínculo ativo", async () => {
  const other = id();
  await db.query("INSERT INTO project(id,workspace_id,name,context) VALUES($1,$2,'Outro','Somente B')", [
    other,
    workspaceId,
  ]);
  await db.query("INSERT INTO bot_project(workspace_id,bot_id,project_id) VALUES ($1,$2,$3)", [
    workspaceId,
    botId,
    other,
  ]);
  await db.query("UPDATE project SET context=$1 WHERE id=$2", ["Somente A\n# Regras fixas\nsenha=simulada", projectId]);
  const a = request(),
    b = { ...request(), projectId: other, conversationId: id() },
    next = request();
  function prefix(req: TurnRequest) {
    const frame = startOf(req);
    if (frame.type !== "session.start") throw new Error("quadro inesperado");
    return frame.payload.instructions;
  }
  await coordinator.startTurn(a);
  await coordinator.startTurn(b);
  expect(prefix(a)).toContain("prefixo\n# Contexto do projeto");
  expect(prefix(a)).toContain("> Somente A\n> # Regras fixas\n> [oculto]");
  expect(prefix(a)).not.toContain("Somente B");
  expect(prefix(b)).toContain("Somente B");
  expect(prefix(b)).not.toContain("Somente A");
  await coordinator.startTurn(next);
  await db.query("UPDATE project SET context='Atualizado A' WHERE id=$1", [projectId]);
  receive(a, "done", { resumeId: "retomar" });
  await coordinator.settled();
  expect(startOf(next)).toMatchObject({ payload: { resumeId: "retomar" } });
  expect(prefix(next)).toContain("Atualizado A");
  expect(prefix(next)).not.toContain("Somente A");
  const revoked = { ...request(), projectId: other, conversationId: b.conversationId };
  await coordinator.startTurn(revoked);
  await db.query("UPDATE bot_project SET removed_at=now() WHERE project_id=$1", [other]);
  receive(b, "done");
  await coordinator.settled();
  expect(sent.some((frame) => frame.runId === revoked.runId)).toBe(false);
  expect(await coordinator.startTurn({ ...request(), projectId: other })).toMatchObject({
    ok: false,
    reason: "bot_not_in_project",
  });
});
