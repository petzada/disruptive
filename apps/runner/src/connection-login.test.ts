import { expect, test } from "bun:test";

import { type ClaudeLoginPort, RunnerConnection } from "./connection.ts";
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
} from "./testing/fakes.ts";

const URL_OK = "https://claude.ai/oauth/authorize?code=true&state=abc";
const CODE = "codigo-secreto#estado";

function setup(claudeLogin?: ClaudeLoginPort) {
  const dialer = new FakeDialer();
  const received: unknown[] = [];
  const logs: unknown[] = [];
  const connection = new RunnerConnection({
    url: "ws://bots-server/api/machines/connect",
    instanceId: INSTANCE_ID,
    botId: BOT_ID,
    credential: CREDENTIAL,
    onSessionFrame: (frame) => received.push(frame),
    dial: dialer.dial,
    scheduler: new FakeScheduler(),
    random: () => 0.5,
    log: (...args) => logs.push(args),
    ...(claudeLogin ? { claudeLogin } : {}),
  });
  const done = connection.run();
  return { dialer, connection, done, received, logs };
}

test("login do Claude: start devolve a URL e o código vai só ao processo, fora da sessão", async () => {
  const codes: string[] = [];
  const ctx = setup({
    start: async () => ({ state: "awaiting_code", url: URL_OK }),
    submit: async (code) => {
      codes.push(code);
      return { state: "ok" };
    },
  });
  await flush();
  const socket = ctx.dialer.last;
  socket.receive(ready());
  await flush();
  socket.receive({ v: 1, type: "claude.login.start", id: RUN_ID });
  await flush();
  socket.receive({ v: 1, type: "claude.login.code", id: SESSION_ID, code: CODE });
  await flush();
  expect(socket.ofType("claude.login.state")).toEqual([
    { v: 1, type: "claude.login.state", id: RUN_ID, state: "awaiting_code", url: URL_OK },
    { v: 1, type: "claude.login.state", id: SESSION_ID, state: "ok" },
  ]);
  expect(codes).toEqual([CODE]);
  expect(ctx.received).toHaveLength(0);
  expect(JSON.stringify(ctx.logs)).not.toContain(CODE);
  ctx.connection.stop();
  await ctx.done;
});

test("login do Claude sem fluxo ou com falha: unavailable", async () => {
  for (const login of [
    undefined,
    {
      start: async () => {
        throw new Error("sentinela");
      },
      submit: async () => ({ state: "failed" as const }),
    },
  ]) {
    const ctx = setup(login);
    await flush();
    const socket = ctx.dialer.last;
    socket.receive(ready());
    await flush();
    socket.receive({ v: 1, type: "claude.login.start", id: RUN_ID });
    await flush();
    expect(socket.ofType("claude.login.state")).toEqual([
      { v: 1, type: "claude.login.state", id: RUN_ID, state: "unavailable" },
    ]);
    ctx.connection.stop();
    await ctx.done;
  }
});
