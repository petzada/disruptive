// Runner inteiro no canal de máquina (#164): host de sessões, driver do Claude Code simulado e conexão com socket
// falso. Cobre queda do socket no meio do streaming e retomada sem duplicar quadros nem efeitos.
import { afterEach, expect, test } from "bun:test";

import { RunnerConnection } from "../connection.ts";
import { EMPTY_POLICY } from "../policy.ts";
import { SessionHost } from "../sessions.ts";
import { FakeClaude, tempHome } from "../testing/claude.ts";
import {
  BOT_ID,
  CREDENTIAL,
  FakeDialer,
  FakeScheduler,
  flush,
  INSTANCE_ID,
  RUN_ID,
  ready,
  SESSION_ID,
  serverFrame,
  sessionStart,
} from "../testing/fakes.ts";
import { ClaudeCodeDriver } from "./driver.ts";
import { SessionJournal } from "./journal.ts";

const CLI = "aaaaaaaa-0000-4000-8000-000000000001";
const MSG = "c1000000-0000-4000-8000-000000000001";

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

async function setup() {
  const home = tempHome();
  const claude = new FakeClaude();
  const scheduler = new FakeScheduler();
  const dialer = new FakeDialer();
  const driver = new ClaudeCodeDriver({
    paths: home.paths,
    journal: SessionJournal.inMemory(undefined, () => CLI),
    spawn: claude.spawn,
    scheduler,
  });
  const host = new SessionHost({ drivers: { claude: driver }, policy: EMPTY_POLICY });
  let ids = 0;
  const connection = new RunnerConnection({
    url: "ws://machine/api/machines/connect",
    instanceId: INSTANCE_ID,
    botId: BOT_ID,
    credential: CREDENTIAL,
    onSessionFrame: (frame) => host.handle(frame),
    onPoisonFrame: (frame) => host.poison(frame),
    dial: dialer.dial,
    scheduler,
    random: () => 0.5,
    newId: () => `00000000-0000-4000-9000-${(++ids).toString(16).padStart(12, "0")}`,
  });
  host.attach(connection);
  const done = connection.run();
  cleanup = () => {
    connection.stop();
    driver.close();
    home.cleanup();
  };
  await flush();
  dialer.last.receive(ready());
  await flush();
  return { claude, scheduler, dialer, connection, done };
}

test("streaming sobrevive à queda do socket: o servidor recebe cada delta e um done, sem repetir efeito", async () => {
  const h = await setup();
  const first = h.dialer.last;
  first.receive(sessionStart(1));
  first.receive(serverFrame(2, "message", { messageId: MSG, text: "conte até três" }));
  await flush();
  const cli = h.claude.last;
  cli.init(CLI);
  cli.delta("um ");
  await flush();
  // O runner confirmou os dois quadros do servidor só depois de aceitá-los.
  expect(first.ofType("ack").at(-1)).toEqual({ v: 1, type: "ack", seq: 2 });

  // O socket cai; a CLI continua trabalhando e a saída espera na outbox.
  first.serverClose(1006);
  cli.delta("dois ");
  cli.delta("três");
  cli.result(CLI);
  await flush();
  await h.scheduler.advance(1_000);
  await flush();
  const second = h.dialer.last;
  expect(second).not.toBe(first);
  expect(second.sent[0]).toMatchObject({ type: "hello", lastAck: 2 });
  second.receive(ready());
  // O servidor reenvia o que não tinha ack (aqui, nada além do que já foi processado).
  second.receive(sessionStart(1));
  second.receive(serverFrame(2, "message", { messageId: MSG, text: "conte até três" }));
  await flush();

  // Nenhum efeito repetido: uma CLI, uma mensagem escrita.
  expect(h.claude.spawned).toHaveLength(1);
  expect(cli.messages).toEqual(["conte até três"]);

  const all = [...first.sent, ...second.sent].filter((f) => "runId" in f) as {
    seq: number;
    type: string;
    payload: Record<string, unknown>;
  }[];
  // Cada seq chega pelo menos uma vez; o servidor descarta repetidos pelo seq.
  const bySeq = new Map(all.map((f) => [f.seq, f]));
  const ordered = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  expect(ordered.map((f) => f.type)).toEqual(["delta", "delta", "delta", "usage", "done"]);
  expect(ordered.slice(0, 3).map((f) => f.payload)).toEqual([
    { offset: 0, text: "um " },
    { offset: 3, text: "dois " },
    { offset: 8, text: "três" },
  ]);
  expect(ordered.at(-1)?.payload).toEqual({ resumeId: CLI });
});

test("interrupt pelo canal para a CLI e o resultado é failed interrupted, uma vez", async () => {
  const h = await setup();
  const socket = h.dialer.last;
  socket.receive(sessionStart(1));
  socket.receive(serverFrame(2, "message", { messageId: MSG, text: "tarefa longa" }));
  await flush();
  const cli = h.claude.last;
  cli.init(CLI);
  socket.receive(serverFrame(3, "interrupt", {}));
  socket.receive(serverFrame(4, "interrupt", {}));
  await flush();
  expect(cli.killed).toBe(true);
  const failed = socket.ofType("failed");
  expect(failed).toHaveLength(1);
  expect(failed[0]).toMatchObject({ runId: RUN_ID, sessionId: SESSION_ID, payload: { code: "interrupted" } });
  expect(socket.ofType("done")).toHaveLength(0);
});

test("sem login: session.start termina em login_required e nada roda", async () => {
  const home = tempHome(false);
  const claude = new FakeClaude();
  const driver = new ClaudeCodeDriver({ paths: home.paths, journal: SessionJournal.inMemory(), spawn: claude.spawn });
  const host = new SessionHost({ drivers: { claude: driver } });
  const sent: { type: string; payload: unknown }[] = [];
  host.attach({ send: (type, _r, _s, payload) => void sent.push({ type, payload }) });
  try {
    const decoded = JSON.parse(JSON.stringify(sessionStart(1)));
    host.handle(decoded);
    expect(sent).toEqual([{ type: "failed", payload: { code: "login_required" } }]);
    expect(claude.spawned).toHaveLength(0);
  } finally {
    home.cleanup();
  }
});
