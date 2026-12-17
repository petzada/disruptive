/**
 * Ambiente de teste do browser do bot (#295): banco PGlite migrado, app HTTP com bots e browser, canal de máquina com
 * runners simulados (quadros de sessão e de controle do browser) e dois dispositivos pareados do dono.
 */
import { createApp } from "../app.ts";
import { AttemptLimiter } from "../auth/limiter.ts";
import { passiveJudgeEvaluator, TurnBridge } from "../bots/bridge.ts";
import { openBotDm } from "../bots/store.ts";
import { BrowserLive } from "../browser/live.ts";
import { BrowserService } from "../browser/service.ts";
import type { SqlClient } from "../db/client.ts";
import { PairingCodeHasher } from "../devices/pairing.ts";
import { RealtimeHub } from "../events/hub.ts";
import { MachineChannel } from "../machine/channel.ts";
import type { BrowserRunnerFrame, BrowserServerFrame, ServerSessionFrame } from "../machine/contracts.ts";
import { SessionCoordinator } from "../sessions/coordinator.ts";
import { TurnJudges } from "../sessions/judges/supervisor.ts";
import { login, ORIGIN, pairDevice, setupDatabase, type TestApp } from "./devices.ts";
import { testHasher } from "./hasher.ts";

export interface BrowserRunner {
  readonly botId: string;
  readonly instanceId: string;
  readonly control: BrowserServerFrame[];
  readonly session: ServerSessionFrame[];
  /** Um quadro de controle do runner (sem `v` e `id`). */
  send(frame: DistributiveOmit<BrowserRunnerFrame, "v" | "id">): void;
  of<T extends BrowserServerFrame["type"]>(type: T): Extract<BrowserServerFrame, { type: T }>[];
}

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

export interface SeededRun {
  readonly runId: string;
  readonly sessionId: string;
  readonly conversationId: string;
}

export interface BrowserEnv {
  readonly client: SqlClient;
  readonly app: TestApp;
  readonly hub: RealtimeHub;
  readonly machine: MachineChannel;
  readonly service: BrowserService;
  readonly cookie: string;
  readonly token: string;
  readonly deviceId: string;
  readonly token2: string;
  readonly deviceId2: string;
  readonly workspaceId: string;
  readonly personalId: string;
  request(
    method: string,
    url: string,
    body?: unknown,
    opts?: { key?: string | null; token?: string },
  ): Promise<Response>;
  seedProject(name: string, workspaceId?: string): Promise<string>;
  seedBot(name: string, projectIds: readonly string[], workspaceId?: string): Promise<string>;
  /** Um turno `running` do bot no projeto (conversa, mensagem do dono, sessão e turno). */
  seedRun(botId: string, projectId: string, workspaceId?: string): Promise<SeededRun>;
  attachRunner(botId: string): BrowserRunner;
  settle(): Promise<void>;
  close(): Promise<void>;
}

export async function createBrowserEnv(
  options: { live?: Partial<ConstructorParameters<typeof BrowserLive>[0]> } = {},
): Promise<BrowserEnv> {
  const { client } = await setupDatabase();
  const hub = new RealtimeHub();
  const machine = new MachineChannel();
  const bridge = new TurnBridge(client, hub);
  const coordinator = new SessionCoordinator(client, machine, { onRunStarted: (run) => bridge.onRunStarted(run) });
  bridge.attach(coordinator);
  const judges = new TurnJudges(coordinator, passiveJudgeEvaluator);
  const live = new BrowserLive({
    send: (botId, command) => machine.sendControl(botId, command),
    stopDelayMs: 20,
    inputBatchMs: 5,
    minFrameIntervalMs: 0,
    ...options.live,
  });
  const service = new BrowserService({ client, hub, runner: machine, live });
  const limiter = new AttemptLimiter();
  const app = createApp({
    isReady: async () => true,
    auth: { client, hasher: testHasher, webOrigin: ORIGIN, limiter },
    devices: { client, hub, webOrigin: ORIGIN, limiter, codeHasher: new PairingCodeHasher() },
    bots: { client, hub, webOrigin: ORIGIN, coordinator, judges, bridge },
    browser: { client, webOrigin: ORIGIN, service },
  });
  const cookie = await login(app);
  const first = await pairDevice(app, cookie);
  const second = await pairDevice(app, cookie, "Celular de teste", "pwa");
  const [personal] = await client.query<{ id: string; workspace_id: string }>(
    "SELECT id, workspace_id FROM project WHERE personal = true",
  );
  if (!personal) throw new Error("Pessoal ausente");
  const workspaceId = personal.workspace_id;
  let slot = 0;

  const env: BrowserEnv = {
    client,
    app,
    hub,
    machine,
    service,
    cookie,
    token: first.token,
    deviceId: first.deviceId,
    token2: second.token,
    deviceId2: second.deviceId,
    workspaceId,
    personalId: personal.id,
    request(method, url, body, opts = {}) {
      const headers: Record<string, string> = { authorization: `Bearer ${opts.token ?? first.token}` };
      const key = opts.key === undefined ? crypto.randomUUID() : opts.key;
      if (key !== null) headers["idempotency-key"] = key;
      let serialized: string | undefined;
      if (body !== undefined) {
        headers["content-type"] = "application/json";
        serialized = typeof body === "string" ? body : JSON.stringify(body);
      }
      return Promise.resolve(app.request(url, { method, headers, body: serialized }));
    },
    async seedProject(name, ws = workspaceId) {
      const [row] = await client.query<{ id: string }>(
        "INSERT INTO project (workspace_id, name) VALUES ($1, $2) RETURNING id",
        [ws, name],
      );
      if (!row) throw new Error("projeto");
      return row.id;
    },
    async seedBot(name, projectIds, ws = workspaceId) {
      const [row] = await client.query<{ id: string }>(
        `INSERT INTO bot (workspace_id, name, description, face, brain)
         VALUES ($1, $2, '', '{"color":"blue","accessory":"none"}', '{"kind":"claude","model":"test"}') RETURNING id`,
        [ws, name],
      );
      if (!row) throw new Error("bot");
      for (const projectId of projectIds) {
        await client.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [
          ws,
          row.id,
          projectId,
        ]);
      }
      return row.id;
    },
    async seedRun(botId, projectId, ws = workspaceId) {
      const dm = await openBotDm(client, ws, botId, projectId);
      if (!dm.ok) throw new Error(dm.reason);
      const [message] = await client.query<{ id: string }>(
        "INSERT INTO message (workspace_id, conversation_id, role, text) VALUES ($1, $2, 'owner', 'abre o site') RETURNING id",
        [ws, dm.conversationId],
      );
      const current = slot++ % 8;
      const [session] = await client.query<{ id: string }>(
        `INSERT INTO bot_session (workspace_id, bot_id, project_id, conversation_id, slot, brain_kind)
         VALUES ($1, $2, $3, $4, $5, 'claude')
         ON CONFLICT ON CONSTRAINT bot_session_scope_key DO UPDATE SET updated_at = now() RETURNING id`,
        [ws, botId, projectId, dm.conversationId, current],
      );
      const runId = crypto.randomUUID();
      await client.query(
        `INSERT INTO bot_turn (workspace_id, bot_id, project_id, conversation_id, run_id, message_id, slot, session_id, state)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'running')`,
        [ws, botId, projectId, dm.conversationId, runId, message?.id, current, session?.id],
      );
      return { runId, sessionId: session?.id as string, conversationId: dm.conversationId };
    },
    attachRunner(botId) {
      const instanceId = crypto.randomUUID();
      const control: BrowserServerFrame[] = [];
      const session: ServerSessionFrame[] = [];
      machine.attach(
        botId,
        instanceId,
        0,
        (frame) => {
          session.push(frame);
          machine.acknowledge(instanceId, frame.seq);
        },
        (frame) => control.push(frame),
      );
      return {
        botId,
        instanceId,
        control,
        session,
        send(frame) {
          machine.controlFrame(instanceId, { v: 1, id: crypto.randomUUID(), ...frame } as BrowserRunnerFrame);
        },
        of(type) {
          return control.filter((f) => f.type === type) as never;
        },
      };
    },
    async settle() {
      for (let i = 0; i < 4; i++) {
        await service.settled();
        await coordinator.settled();
        await judges.settled();
        await bridge.settled();
        await Bun.sleep(5);
      }
    },
    async close() {
      service.dispose();
      judges.dispose();
      bridge.dispose();
      await bridge.settled();
      await client.close();
    },
  };
  return env;
}

/** A sessão aberta do bot, direto do banco. */
export async function sessionOf(client: SqlClient, botId: string) {
  const [row] = await client.query<{
    id: string;
    state: string;
    holder: string;
    version: number;
    run_id: string | null;
    close_reason: string | null;
  }>(
    `SELECT id, state, holder, version, run_id, close_reason FROM browser_session
      WHERE bot_id = $1 ORDER BY queued_at DESC, id DESC LIMIT 1`,
    [botId],
  );
  return row;
}
