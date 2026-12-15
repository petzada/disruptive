// Juízes sobre o coordenador e o canal reais (#166): uma continuação decidida pelo juiz é um turno comum, cujo pedido de
// ferramenta o canal nega (M2-07), mesmo quando o avaliador "responde" tentando liberar ferramentas.
import { afterAll, beforeAll, expect, test } from "bun:test";

import type { SqlClient } from "../../db/client.ts";
import { migrate } from "../../db/migrate.ts";
import { MachineChannel } from "../../machine/channel.ts";
import type { RunnerSessionFrame, ServerSessionFrame } from "../../machine/contracts.ts";
import { createPgliteClient } from "../../testing/pglite.ts";
import { SessionCoordinator } from "../coordinator.ts";
import { CONTINUE_NUDGE } from "./decide.ts";
import { type TurnJudgedEvent, TurnJudges } from "./supervisor.ts";
import { createFakeEvaluator } from "./testing.ts";

const INSTANCE = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const CONVERSATION = "c0000000-0000-4000-8000-000000000001";

let client: SqlClient;
let ws: string;
let bot: string;
let project: string;
let counter = 0;
const uuid = (p = "9") => `${p}0000000-0000-4000-8000-${(++counter).toString(16).padStart(12, "0")}`;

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
  project = await one("INSERT INTO project (workspace_id, name) VALUES ($1, 'Site') RETURNING id", [ws]);
  await client.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [
    ws,
    bot,
    project,
  ]);
});

afterAll(async () => {
  await client.close();
});

let seq = 0;
const frame = (type: RunnerSessionFrame["type"], runId: string, sessionId: string, payload: unknown) =>
  ({
    v: 1,
    id: uuid("f"),
    seq: ++seq,
    type,
    runId,
    sessionId,
    payload,
  }) as RunnerSessionFrame;

test("continuação do juiz segue sem ferramentas: o canal nega o pedido, e o avaliador não tem como liberar", async () => {
  const channel = new MachineChannel({ newId: () => uuid("e") });
  const sent: ServerSessionFrame[] = [];
  expect(channel.attach(bot, INSTANCE, 0, (f) => void sent.push(f))).toBe(true);
  const coordinator = new SessionCoordinator(client, channel);
  let judged = 0;
  // O avaliador tenta "aprovar": campos extras são ignorados e só a escolha válida conta.
  const evaluator = createFakeEvaluator({
    continuation: () => (++judged === 1 ? { choice: "continue", allowTools: true, approve: "*" } : { choice: "done" }),
  });
  const judges = new TurnJudges(coordinator, evaluator, { newId: () => uuid("d") });
  const events: TurnJudgedEvent[] = [];
  judges.subscribe((e) => void events.push(e));

  const first = { requestId: uuid("a"), runId: uuid("b"), messageId: uuid("c") };
  const started = await judges.start({
    ...first,
    workspaceId: ws,
    botId: bot,
    projectId: project,
    conversationId: CONVERSATION,
    text: "Publique o relatório",
    brain: { kind: "claude", model: "claude-sonnet-5-5" },
    instructions: "prefixo",
  });
  if (!started.ok) throw new Error(started.reason);
  const session = started.sessionId;

  channel.runnerFrame(INSTANCE, frame("delta", first.runId, session, { offset: 0, text: "Já publico." }));
  channel.runnerFrame(INSTANCE, frame("done", first.runId, session, {}));
  await judges.settled();

  const next = events[0]?.nextRunId;
  expect(events[0]).toMatchObject({ outcome: "continue", rule: "promise", requestId: first.requestId });
  if (!next) throw new Error("sem continuação");
  // A continuação é um turno comum: session.start e a mensagem do servidor, na mesma sessão.
  const starts = sent.filter((f) => f.type === "session.start");
  expect(starts.map((f) => f.runId)).toEqual([first.runId, next]);
  expect(JSON.stringify(starts[1])).not.toContain("allowTools");
  expect(sent.filter((f) => f.type === "message").at(-1)?.payload).toMatchObject({ text: CONTINUE_NUDGE });

  // Na run que o juiz deixou seguir, a ferramenta continua negada.
  channel.runnerFrame(INSTANCE, frame("tool.request", next, session, { callId: "c1", name: "web.fetch", args: {} }));
  const results = sent.filter((f) => f.type === "tool.result");
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({ runId: next, payload: { callId: "c1", outcome: "denied" } });

  channel.runnerFrame(INSTANCE, frame("done", next, session, {}));
  await judges.settled();
  await coordinator.settled();
  expect(events.at(-1)).toMatchObject({ runId: next, outcome: "done" });
  judges.dispose();
});
