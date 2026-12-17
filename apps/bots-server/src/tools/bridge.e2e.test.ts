// Ponta a ponta da base de ferramentas (spec M4-01 §Critérios de aceite; issue #282), sem Docker nem rede externa:
// coordenador com Postgres (PGlite), gateway real com concessões do banco, canal tipado no WebSocket real e o host de
// sessões real do runner com um cérebro simulado. O cérebro só recebe as ferramentas de `session.start.tools`, e cada
// chamada vira `tool.request`, passa pelo gateway e volta como `tool.result`.
import { afterAll, beforeAll, expect, test } from "bun:test";

import { RunnerConnection, webSocketDial } from "../../../runner/src/connection.ts";
import {
  type BrainDriver,
  type RunInfo,
  type RunIO,
  SessionHost,
  type ToolSettlement,
} from "../../../runner/src/sessions.ts";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { MachineChannel } from "../machine/channel.ts";
import { CredentialStore } from "../machine/credentials.ts";
import { createMachineSocket, type MachineSocketData } from "../machine/socket.ts";
import { SessionCoordinator, type TurnEvent } from "../sessions/coordinator.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { createToolGateway } from "./gateway.ts";
import { putToolGrants, resolveGrantRules } from "./grants.ts";

const CONVERSATION = "c0000000-0000-4000-8000-0000000000a1";
const BRAIN = { kind: "api" as const, model: "anthropic/modelo-de-teste" };

let client: SqlClient;
let ws: string;
let bot: string;
let projectA: string;
let projectB: string;
const events: TurnEvent[] = [];
const stops: (() => void | Promise<void>)[] = [];
let coordinator: SessionCoordinator;
let counter = 0;
const uuid = (prefix: string) => `${prefix}0000000-0000-4000-8000-${(++counter).toString(16).padStart(12, "0")}`;

/** Cérebro simulado: guarda o run e, a cada mensagem, pede as ferramentas da fila e termina. */
class ScriptedBrain implements BrainDriver {
  readonly runs: RunInfo[] = [];
  readonly settlements: ToolSettlement[] = [];
  calls: { name: string; args: Record<string, unknown> }[] = [];
  private readonly io = new Map<string, RunIO>();
  start(run: RunInfo, io: RunIO): void {
    this.runs.push(run);
    this.io.set(run.runId, io);
  }
  message(runId: string): void {
    const io = this.io.get(runId);
    if (!io) return;
    void (async () => {
      for (const call of this.calls) this.settlements.push(await io.requestTool(call.name, call.args));
      io.delta("ok");
      io.done();
    })();
  }
}

async function waitFor<T>(probe: () => T | undefined | false, ms = 5_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > until) throw new Error("timeout");
    await Bun.sleep(5);
  }
}

async function one(sql: string, params: unknown[]): Promise<string> {
  const [row] = await client.query<{ id: string }>(sql, params);
  if (!row) throw new Error("no row");
  return row.id;
}

const brain = new ScriptedBrain();

beforeAll(async () => {
  ({ client } = await createPgliteClient());
  await migrate(client);
  ws = await one("INSERT INTO workspace (name) VALUES ('w') RETURNING id", []);
  bot = await one(
    `INSERT INTO bot (workspace_id, name, face, brain) VALUES ($1, 'Ana', '{"color":"violet","accessory":"none"}',
      '{"kind":"api","model":"anthropic/modelo-de-teste"}') RETURNING id`,
    [ws],
  );
  projectA = await one("INSERT INTO project (workspace_id, name, personal) VALUES ($1, 'Pessoal', true) RETURNING id", [
    ws,
  ]);
  projectB = await one("INSERT INTO project (workspace_id, name) VALUES ($1, 'Site') RETURNING id", [ws]);
  for (const p of [projectA, projectB])
    await client.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [ws, bot, p]);
  // Só o projeto A concede leitura do quadro.
  await client.transaction((tx) =>
    putToolGrants(tx, { workspaceId: ws, botId: bot, projectId: projectA }, { version: 0, rules: ["issues:read"] }),
  );

  const gateway = createToolGateway({
    sql: client,
    resolvePolicy: async (scope) => ({ grants: await resolveGrantRules(client, scope) }),
  });
  const store = new CredentialStore();
  const channel = new MachineChannel({ decideTool: gateway.asToolDecider() });
  const socket = createMachineSocket({ store, heartbeatMs: 5_000, channel });
  const server = Bun.serve<MachineSocketData>({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, srv) => socket.upgrade(req, srv) ?? new Response(null, { status: 404 }),
    websocket: socket.websocket,
  });
  stops.push(() => void server.stop(true));
  coordinator = new SessionCoordinator(client, channel, { toolsFor: (run) => gateway.offeredTools(run) });
  coordinator.subscribe((e) => void events.push(e));

  const issued = store.issue(bot);
  store.activate(issued.instanceId, "127.0.0.1");
  const host = new SessionHost({ drivers: { api: brain } });
  const connection = new RunnerConnection({
    url: `ws://127.0.0.1:${server.port}/api/machines/connect`,
    instanceId: issued.instanceId,
    botId: bot,
    credential: issued.credential,
    onSessionFrame: (frame) => host.handle(frame),
    onPoisonFrame: (frame) => host.poison(frame),
    dial: webSocketDial,
  });
  host.attach(connection);
  void connection.run();
  stops.push(() => {
    host.abortAll();
    connection.stop();
  });
  await waitFor(() => channel.available(bot));
}, 60_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop();
  await client.close();
});

const turn = (projectId: string, text: string) => ({
  workspaceId: ws,
  botId: bot,
  projectId,
  conversationId: CONVERSATION,
  runId: uuid("a"),
  messageId: uuid("b"),
  text,
  brain: BRAIN,
  instructions: "Você é Ana.\n",
});

test("o cérebro recebe só as ferramentas concedidas e a chamada passa pelo gateway", async () => {
  brain.calls = [
    { name: "issues.list", args: { limit: 5 } },
    { name: "issues.update", args: { taskId: crypto.randomUUID(), version: 1, note: "x" } },
  ];
  const first = turn(projectA, "liste as tarefas");
  expect(await coordinator.startTurn(first)).toMatchObject({ ok: true });
  await waitFor(() => events.some((e) => e.runId === first.runId && e.type === "done"));
  const run = brain.runs.find((r) => r.runId === first.runId);
  const offered = (run?.tools ?? []).map((t) => t.name);
  expect(offered).toContain("issues.list");
  expect(offered).not.toContain("issues.update");
  // issues.list foi ao servidor e voltou (sem quadro aberto, o gateway nega com motivo de escopo, auditado);
  // issues.update nem saiu do runner.
  expect(brain.settlements[0]?.outcome).not.toBe("blocked");
  expect(brain.settlements[1]).toEqual({ outcome: "blocked", reason: "not_in_policy" });
  const audits = await client.query<{ target: string }>(
    "SELECT target FROM audit_log WHERE workspace_id=$1 AND target LIKE 'tool:%' ORDER BY seq",
    [ws],
  );
  expect(audits.map((a) => a.target)).toEqual(["tool:issues.list"]);
});

test("outro projeto do mesmo bot não herda as concessões", async () => {
  brain.calls = [{ name: "issues.list", args: {} }];
  brain.settlements.length = 0;
  const other = turn(projectB, "liste");
  await coordinator.startTurn(other);
  await waitFor(() => events.some((e) => e.runId === other.runId && e.type === "done"));
  const run = brain.runs.find((r) => r.runId === other.runId);
  expect((run?.tools ?? []).map((t) => t.name)).not.toContain("issues.list");
  expect(brain.settlements).toEqual([{ outcome: "blocked", reason: "not_in_policy" }]);
});

test("vault.list chega ao cérebro em session.start.tools e devolve só metadados (#358)", async () => {
  const secretValue = `valor-sentinela-${crypto.randomUUID()}`;
  const secretId = crypto.randomUUID();
  await client.query(
    "INSERT INTO vault_secret (id, workspace_id, name, type, purpose, ciphertext) VALUES ($1,$2,'TESTE_VAULT','api_key','environment',$3)",
    [secretId, ws, secretValue],
  );
  await client.query(
    "INSERT INTO vault_grant (workspace_id, secret_id, purpose, project_id) VALUES ($1,$2,'environment',$3)",
    [ws, secretId, projectA],
  );
  brain.calls = [{ name: "vault.list", args: {} }];
  brain.settlements.length = 0;
  const t = turn(projectA, "confirme que você tem a chave TESTE_VAULT");
  await coordinator.startTurn(t);
  await waitFor(() => events.some((e) => e.runId === t.runId && e.type === "done"));
  const run = brain.runs.find((r) => r.runId === t.runId);
  expect((run?.tools ?? []).map((tool) => tool.name)).toContain("vault.list");
  expect(brain.settlements).toHaveLength(1);
  const settled = JSON.stringify(brain.settlements[0]);
  expect(settled).toContain("TESTE_VAULT");
  expect(settled).not.toContain(secretValue);
  expect(JSON.stringify(events)).not.toContain(secretValue);
});
