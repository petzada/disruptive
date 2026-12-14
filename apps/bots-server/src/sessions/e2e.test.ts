// Ponta a ponta do M2-04 (#164) sem Docker, sem login real e sem rede externa: coordenador com Postgres (PGlite),
// canal tipado no WebSocket real de /api/machines/connect, runner real (conexão, host de sessões e driver do Claude
// Code) e uma CLI simulada no lugar do `claude`.
import { afterAll, beforeAll, expect, test } from "bun:test";

import { ClaudeCodeDriver } from "../../../runner/src/claude/driver.ts";
import { SessionJournal } from "../../../runner/src/claude/journal.ts";
import { projectDir } from "../../../runner/src/claude/launch.ts";
import { RunnerConnection, webSocketDial } from "../../../runner/src/connection.ts";
import { SessionHost } from "../../../runner/src/sessions.ts";
import { FakeClaude, type FakeCli, tempHome } from "../../../runner/src/testing/claude.ts";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { MachineChannel } from "../machine/channel.ts";
import { CredentialStore } from "../machine/credentials.ts";
import { createMachineSocket, type MachineSocketData } from "../machine/socket.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { SessionCoordinator, type TurnEvent } from "./coordinator.ts";
import { getSession } from "./store.ts";

const CONVERSATION = "c0000000-0000-4000-8000-000000000001";
const CLI_A = "aaaaaaaa-0000-4000-8000-000000000001";
const CLI_B = "bbbbbbbb-0000-4000-8000-000000000002";
const BRAIN = { kind: "claude" as const, model: "claude-sonnet-5-5" };

let client: SqlClient;
let ws: string;
let bot: string;
let projectA: string;
let projectB: string;
let instanceId: string;
const events: TurnEvent[] = [];
const claude = new FakeClaude();
let coordinator: SessionCoordinator;
let channel: MachineChannel;
let control: ReturnType<typeof createMachineSocket>["control"];
const stops: (() => void | Promise<void>)[] = [];
let home: ReturnType<typeof tempHome>;
let counter = 0;
const uuid = (prefix: string) => `${prefix}0000000-0000-4000-8000-${(++counter).toString(16).padStart(12, "0")}`;

async function waitFor<T>(probe: () => T | undefined, ms = 3_000): Promise<T> {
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

beforeAll(async () => {
  ({ client } = await createPgliteClient());
  await migrate(client);
  ws = await one("INSERT INTO workspace (name) VALUES ('w') RETURNING id", []);
  bot = await one(
    `INSERT INTO bot (workspace_id, name, face, brain) VALUES ($1, 'Ana', '{"color":"violet","accessory":"none"}',
      '{"kind":"claude","model":"claude-sonnet-5-5"}') RETURNING id`,
    [ws],
  );
  projectA = await one("INSERT INTO project (workspace_id, name, personal) VALUES ($1, 'Pessoal', true) RETURNING id", [
    ws,
  ]);
  projectB = await one("INSERT INTO project (workspace_id, name) VALUES ($1, 'Site') RETURNING id", [ws]);
  for (const p of [projectA, projectB])
    await client.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [ws, bot, p]);

  const store = new CredentialStore();
  channel = new MachineChannel();
  const socket = createMachineSocket({ store, heartbeatMs: 5_000, channel });
  control = socket.control;
  const server = Bun.serve<MachineSocketData>({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, srv) => socket.upgrade(req, srv) ?? new Response(null, { status: 404 }),
    websocket: socket.websocket,
  });
  stops.push(() => void server.stop(true));
  coordinator = new SessionCoordinator(client, channel);
  coordinator.subscribe((e) => void events.push(e));

  const issued = store.issue(bot);
  store.activate(issued.instanceId, "127.0.0.1");
  instanceId = issued.instanceId;
  home = tempHome();
  // The CLI sessions the runner's journal makes, in order (the CLI keeps the id it is started with).
  const clis = [CLI_A, CLI_B];
  const nextCli = () => clis.shift() ?? crypto.randomUUID();
  const driver = new ClaudeCodeDriver({
    paths: home.paths,
    journal: SessionJournal.inMemory(undefined, nextCli),
    spawn: claude.spawn,
  });
  const host = new SessionHost({ drivers: { claude: driver } });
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
    driver.close();
    connection.stop();
  });
  await waitFor(() => channel.available(bot));
}, 60_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop();
  home.cleanup();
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
  instructions: "Você é Ana. Seja breve.\n",
});

const eventsOf = (runId: string) => events.filter((e) => e.runId === runId);
const written = (cli: FakeCli, n: number) => waitFor(() => cli.writes.length >= n);

test("turno com streaming grava o resumeId; o próximo turno retoma e manda só a mensagem nova", async () => {
  const first = turn(projectA, "Oi, Ana");
  const started = await coordinator.startTurn(first);
  expect(started).toMatchObject({ ok: true, resumed: false, duplicate: false });
  const cli = await waitFor(() => claude.spawned[0]);
  await written(cli, 1);
  cli.init(CLI_A);
  cli.delta("Olá");
  cli.delta("!");
  cli.result(CLI_A);
  await waitFor(() => eventsOf(first.runId).some((e) => e.type === "done"));
  await coordinator.settled();
  expect(eventsOf(first.runId).map((e) => e.type)).toEqual(["delta", "delta", "usage", "done"]);
  const sessionId = started.ok ? started.sessionId : "";
  expect((await getSession(client, ws, sessionId))?.resumeId).toBe(CLI_A);

  // O mesmo pedido de novo (reenvio da API) não gera efeito novo.
  expect(await coordinator.startTurn(first)).toMatchObject({ ok: false, reason: "finished" });

  const second = turn(projectA, "E agora?");
  expect(await coordinator.startTurn(second)).toMatchObject({ ok: true, resumed: true, sessionId });
  await written(cli, 2);
  expect(claude.spawned).toHaveLength(1);
  expect(cli.messages).toEqual(["Oi, Ana", "E agora?"]);
  cli.result(CLI_A);
  await waitFor(() => eventsOf(second.runId).some((e) => e.type === "done"));
});

test("trocar de projeto abre outra sessão, em outra pasta, sem retomar a anterior", async () => {
  const other = turn(projectB, "No site");
  const started = await coordinator.startTurn(other);
  expect(started).toMatchObject({ ok: true, resumed: false });
  const cli = await waitFor(() => claude.spawned[1]);
  expect(cli.opts.cwd).toBe(projectDir(home.paths, projectB));
  expect(cli.args).not.toContain("--resume");
  await written(cli, 1);
  cli.init(CLI_B);
  cli.result(CLI_B);
  await waitFor(() => eventsOf(other.runId).some((e) => e.type === "done"));
  await coordinator.settled();
  const a = await coordinator.startTurn(turn(projectA, "volta"));
  expect(a).toMatchObject({ ok: true, resumed: true });
  if (a.ok) expect((await getSession(client, ws, a.sessionId))?.resumeId).toBe(CLI_A);
  const cliA = claude.spawned[0] as FakeCli;
  await written(cliA, 3);
  cliA.result(CLI_A);
});

test("interrupção chega ao runner, para a CLI e o run termina uma vez como interrupted", async () => {
  await waitFor(
    () => (claude.spawned[0] as FakeCli).writes.length === 3 && events.filter((e) => e.type === "done").length === 4,
  );
  const long = turn(projectA, "tarefa longa");
  await coordinator.startTurn(long);
  const cli = claude.spawned[0] as FakeCli;
  await written(cli, 4);
  cli.delta("começando");
  coordinator.interrupt(long.runId);
  coordinator.interrupt(long.runId);
  await waitFor(() => eventsOf(long.runId).some((e) => e.type === "failed"));
  expect(cli.killed).toBe(true);
  expect(eventsOf(long.runId).filter((e) => e.type === "failed")).toEqual([
    expect.objectContaining({ type: "failed", code: "interrupted", workspaceId: ws }),
  ]);
});

test("instância encerrada de vez: o run em andamento termina como lost, sem reenvio a outro runner", async () => {
  const pending = turn(projectB, "vai cair");
  await coordinator.startTurn(pending);
  // A sessão do projeto B continua no mesmo processo: só a mensagem nova chega a ele.
  const cliB = claude.spawned[1] as FakeCli;
  await written(cliB, 2);
  expect(claude.spawned).toHaveLength(2);
  control.close(instanceId, 4401);
  await waitFor(() => eventsOf(pending.runId).some((e) => e.type === "lost"));
  expect(eventsOf(pending.runId).map((e) => e.type)).toEqual(["lost"]);
  expect(await coordinator.startTurn(turn(projectB, "depois"))).toMatchObject({ ok: false, reason: "offline" });
});
