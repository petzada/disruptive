/**
 * Ambiente de teste dos canais (#301): banco PGlite migrado, app HTTP com bots, coordenador, juízes passivos e runners
 * simulados por bot. Os bots e projetos entram direto por SQL; o dono usa um dispositivo pareado.
 */
import { createApp } from "../app.ts";
import { AttemptLimiter } from "../auth/limiter.ts";
import { passiveJudgeEvaluator, TurnBridge } from "../bots/bridge.ts";
import type { BotsDeps } from "../bots/routes.ts";
import type { SqlClient } from "../db/client.ts";
import { PairingCodeHasher } from "../devices/pairing.ts";
import { RealtimeHub } from "../events/hub.ts";
import { MachineChannel } from "../machine/channel.ts";
import type { ServerSessionFrame } from "../machine/contracts.ts";
import { SessionCoordinator } from "../sessions/coordinator.ts";
import { TurnJudges } from "../sessions/judges/supervisor.ts";
import { login, ORIGIN, pairDevice, setupDatabase, type TestApp } from "./devices.ts";
import { testHasher } from "./hasher.ts";

export interface FakeRunner {
  readonly botId: string;
  readonly received: ServerSessionFrame[];
  /** Responde o turno `runId` com `text` e encerra (`delta` + `done`). */
  reply(runId: string, text: string): void;
  starts(): Extract<ServerSessionFrame, { type: "session.start" }>[];
  messages(): Extract<ServerSessionFrame, { type: "message" }>[];
}

export async function waitFor<T>(probe: () => T | undefined | false, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error("timeout");
    await Bun.sleep(5);
  }
}

export interface ChannelEnv {
  readonly client: SqlClient;
  readonly app: TestApp;
  readonly token: string;
  readonly workspaceId: string;
  readonly personalId: string;
  readonly bridge: TurnBridge;
  readonly coordinator: SessionCoordinator;
  readonly judges: TurnJudges;
  request(method: string, url: string, body?: unknown, opts?: { key?: string | null }): Promise<Response>;
  seedBot(name: string, projectIds: readonly string[], workspaceId?: string): Promise<string>;
  seedProject(name: string, workspaceId?: string): Promise<string>;
  attachRunner(botId: string): FakeRunner;
  settle(): Promise<void>;
  close(): Promise<void>;
}

/** `bots`: roteador e estado do roteador (#302), recebendo o cliente do banco de teste. */
export async function createChannelEnv(
  options: { bots?: (client: SqlClient) => Pick<BotsDeps, "channelRouter" | "routerStatus"> } = {},
): Promise<ChannelEnv> {
  const { client } = await setupDatabase();
  const hub = new RealtimeHub();
  const machine = new MachineChannel();
  const bridge = new TurnBridge(client, hub);
  const coordinator = new SessionCoordinator(client, machine, { onRunStarted: (run) => bridge.onRunStarted(run) });
  bridge.attach(coordinator);
  const judges = new TurnJudges(coordinator, passiveJudgeEvaluator);
  const limiter = new AttemptLimiter();
  const app = createApp({
    isReady: async () => true,
    auth: { client, hasher: testHasher, webOrigin: ORIGIN, limiter },
    devices: { client, hub, webOrigin: ORIGIN, limiter, codeHasher: new PairingCodeHasher() },
    bots: { client, hub, webOrigin: ORIGIN, coordinator, judges, bridge, ...options.bots?.(client) },
  });
  const { token } = await pairDevice(app, await login(app));
  const [personal] = await client.query<{ id: string; workspace_id: string }>(
    "SELECT id, workspace_id FROM project WHERE personal = true",
  );
  if (!personal) throw new Error("Pessoal ausente");
  const workspaceId = personal.workspace_id;

  const env: ChannelEnv = {
    client,
    app,
    token,
    workspaceId,
    personalId: personal.id,
    bridge,
    coordinator,
    judges,
    request(method, url, body, opts = {}) {
      const headers: Record<string, string> = { authorization: `Bearer ${token}` };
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
         VALUES ($1, $2, $3, '{"color":"blue","accessory":"none"}', '{"kind":"claude","model":"test"}') RETURNING id`,
        [ws, name, `Descrição de ${name}`],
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
    attachRunner(botId) {
      const instanceId = crypto.randomUUID();
      const received: ServerSessionFrame[] = [];
      let seq = 0;
      machine.attach(botId, instanceId, 0, (frame) => {
        received.push(frame);
        machine.acknowledge(instanceId, frame.seq);
      });
      const starts = () =>
        received.filter((f): f is Extract<ServerSessionFrame, { type: "session.start" }> => f.type === "session.start");
      return {
        botId,
        received,
        starts,
        messages: () =>
          received.filter((f): f is Extract<ServerSessionFrame, { type: "message" }> => f.type === "message"),
        reply(runId, text) {
          const start = starts().find((f) => f.runId === runId);
          if (!start) throw new Error("turno desconhecido");
          const base = { v: 1 as const, runId, sessionId: start.sessionId };
          seq += 1;
          machine.runnerFrame(instanceId, {
            ...base,
            id: crypto.randomUUID(),
            seq,
            type: "delta",
            payload: { offset: 0, text },
          });
          seq += 1;
          machine.runnerFrame(instanceId, { ...base, id: crypto.randomUUID(), seq, type: "done", payload: {} });
        },
      };
    },
    async settle() {
      for (let i = 0; i < 5; i++) {
        await coordinator.settled();
        await judges.settled();
        await bridge.settled();
        await Bun.sleep(5);
      }
    },
    async close() {
      judges.dispose();
      bridge.dispose();
      await bridge.settled();
      await client.close();
    },
  };
  return env;
}
