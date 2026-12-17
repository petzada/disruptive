// Prefixo das instruções e ferramentas da sessão (#324): o aviso "sem ferramentas" só entra quando o `session.start`
// sai sem `tools`, e o mesmo conjunto de ferramentas dá o mesmo prefixo, byte a byte, em todos os turnos da sessão.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { MachineChannel } from "../machine/channel.ts";
import type { RunnerSessionFrame, ServerSessionFrame, ToolSpec } from "../machine/contracts.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { SessionCoordinator, type TurnRequest } from "./coordinator.ts";
import {
  buildInstructionPrefix,
  MAX_PREFIX_CHARS,
  NO_TOOLS_NOTICE,
  PrefixError,
  withProjectContext,
  withToolsNotice,
} from "./prefix.ts";

const SENTENCE = "Nesta sessão não há ferramentas.";
const base = buildInstructionPrefix({
  bot: { name: "Ana", instructions: "Seja breve." },
  project: { name: "Site", personal: false, context: "Landing page." },
});

describe("aviso de ferramentas no prefixo", () => {
  test("o prefixo base não afirma que não há ferramentas", () => {
    expect(base).not.toContain(SENTENCE);
    expect(base).toContain("# Regras fixas\n");
  });

  test("com ferramentas, nada muda; sem ferramentas, o aviso entra no fim", () => {
    expect(withToolsNotice(base, true)).toBe(base);
    const without = withToolsNotice(base, false);
    expect(without).toBe(`${base}${NO_TOOLS_NOTICE}`);
    expect(without.endsWith(`# Ferramentas\n${SENTENCE} Responda só com texto.\n`)).toBe(true);
    expect(withToolsNotice(structuredClone(base), false)).toBe(without);
  });

  test("o aviso sempre cabe no limite do prefixo", () => {
    const huge = "x".repeat(MAX_PREFIX_CHARS - NO_TOOLS_NOTICE.length);
    expect(() => withProjectContext(huge)).not.toThrow();
    expect(withToolsNotice(withProjectContext(huge), false).length).toBe(MAX_PREFIX_CHARS);
    expect(() => withProjectContext(`${huge}x`)).toThrow(PrefixError);
  });
});

// ── Integração: o coordenador decide o aviso pelo `session.start.tools` ─────────────────────────────────────────

const id = () => crypto.randomUUID();
const ws = id(),
  bot = id(),
  project = id(),
  instance = id();
const spec = (name: string): ToolSpec => ({
  name,
  description: `Ferramenta ${name}.`,
  inputSchema: { type: "object" },
});
let db: SqlClient;
let channel: MachineChannel;
let coordinator: SessionCoordinator;
let offered: () => Promise<readonly ToolSpec[]>;
const sent: ServerSessionFrame[] = [];

function startOf(runId: string) {
  const frame = sent.find((f) => f.type === "session.start" && f.runId === runId);
  if (frame?.type !== "session.start") throw new Error("sem session.start");
  return frame;
}

/** Roda um turno até o fim na conversa dada e devolve o `session.start` dele. */
async function turn(conversationId: string) {
  const req: TurnRequest = {
    workspaceId: ws,
    botId: bot,
    projectId: project,
    conversationId,
    runId: id(),
    messageId: id(),
    text: "oi",
    instructions: base,
    brain: { kind: "claude", model: "claude-sonnet-5-5" },
  };
  expect(await coordinator.startTurn(req)).toMatchObject({ ok: true });
  await coordinator.settled();
  const start = startOf(req.runId);
  channel.runnerFrame(instance, {
    v: 1,
    id: id(),
    seq: 1,
    runId: req.runId,
    sessionId: start.sessionId,
    type: "done",
    payload: {},
  } as RunnerSessionFrame);
  await coordinator.settled();
  return start;
}

beforeAll(async () => {
  ({ client: db } = await createPgliteClient());
  await migrate(db);
  await db.query("INSERT INTO workspace(id,name) VALUES ($1,'w')", [ws]);
  await db.query(
    `INSERT INTO bot(id,workspace_id,name,face,brain) VALUES ($1,$2,'Ana','{"color":"violet","accessory":"none"}','{"kind":"claude","model":"claude-sonnet-5-5"}')`,
    [bot, ws],
  );
  await db.query("INSERT INTO project(id,workspace_id,name) VALUES ($1,$2,'Site')", [project, ws]);
  await db.query("INSERT INTO bot_project(workspace_id,bot_id,project_id) VALUES ($1,$2,$3)", [ws, bot, project]);
}, 60_000);
afterAll(() => db.close());
beforeEach(async () => {
  await coordinator?.settled();
  await db.exec("DELETE FROM bot_turn; DELETE FROM bot_session");
  sent.length = 0;
  offered = async () => [];
  channel = new MachineChannel();
  coordinator = new SessionCoordinator(db, channel, { toolsFor: () => offered() });
  channel.attach(bot, instance, 0, (f) => sent.push(f));
});

describe("prefixo e ferramentas do turno", () => {
  test("com ferramentas: sem o aviso, e os mesmos bytes em todos os turnos da sessão", async () => {
    offered = async () => [spec("issues.list"), spec("skill.read")];
    const conversation = id();
    const first = await turn(conversation);
    const second = await turn(conversation);
    expect(second.sessionId).toBe(first.sessionId);
    expect(first.payload.tools?.map((t) => t.name)).toEqual(["issues.list", "skill.read"]);
    expect(first.payload.instructions).not.toContain(SENTENCE);
    expect(first.payload.instructions).toBe(base);
    expect(second.payload.instructions).toBe(first.payload.instructions);
  });

  test("sem ferramentas: o aviso entra, também com os mesmos bytes entre turnos", async () => {
    const conversation = id();
    const first = await turn(conversation);
    const second = await turn(conversation);
    expect(first.payload.tools).toBeUndefined();
    expect(first.payload.instructions).toBe(`${base}${NO_TOOLS_NOTICE}`);
    expect(second.payload.instructions).toBe(first.payload.instructions);
  });

  test("falha ao calcular as ferramentas: turno sem ferramentas e com o aviso", async () => {
    offered = async () => {
      throw new Error("gateway fora");
    };
    const start = await turn(id());
    expect(start.payload.tools).toBeUndefined();
    expect(start.payload.instructions).toContain(SENTENCE);
  });
});
