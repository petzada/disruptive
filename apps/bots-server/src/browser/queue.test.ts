/**
 * Fila global de Chromes (#295): limite de 4, ordem de chegada, liberação no fim do turno, no desvínculo, na queda do
 * runner e no reinício do servidor.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { RealtimeHub } from "../events/hub.ts";
import { MachineChannel } from "../machine/channel.ts";
import { type BrowserEnv, type BrowserRunner, createBrowserEnv, sessionOf } from "../testing/browser.ts";
import { sweep } from "./queue.ts";
import { BrowserService } from "./service.ts";
import { BrowserChanges } from "./sessions.ts";

let env: BrowserEnv;

beforeAll(async () => {
  env = await createBrowserEnv();
}, 60_000);
afterAll(async () => {
  await env.close();
});
beforeEach(async () => {
  await env.client.exec("DELETE FROM browser_handoff; DELETE FROM browser_session;");
});

interface Contender {
  readonly botId: string;
  readonly runner: BrowserRunner;
  readonly runId: string;
}

let counter = 0;
async function contender(projectId = env.personalId): Promise<Contender> {
  counter += 1;
  const botId = await env.seedBot(`Bot ${counter}`, [projectId]);
  const runner = env.attachRunner(botId);
  const { runId } = await env.seedRun(botId, projectId);
  return { botId, runner, runId };
}

async function ask(c: Pick<Contender, "runner" | "runId">): Promise<void> {
  c.runner.send({ type: "browser.request", runId: c.runId });
  await env.settle();
}

async function states(): Promise<Record<string, number>> {
  const rows = await env.client.query<{ state: string; n: number }>(
    "SELECT state, count(*)::int AS n FROM browser_session GROUP BY state",
  );
  return Object.fromEntries(rows.map((r) => [r.state, r.n]));
}

describe("fila global de Chromes", () => {
  test("no máximo 4 ao mesmo tempo; o resto espera em ordem de chegada", async () => {
    const all: Contender[] = [];
    for (let i = 0; i < 6; i++) {
      const c = await contender();
      all.push(c);
      await ask(c);
    }
    for (const c of all.slice(0, 4)) {
      expect(c.runner.of("browser.granted")).toHaveLength(1);
      expect((await sessionOf(env.client, c.botId))?.state).toBe("starting");
    }
    expect(all[4]?.runner.of("browser.granted")).toHaveLength(0);
    expect(all[4]?.runner.of("browser.queued").at(-1)?.position).toBe(1);
    expect(all[5]?.runner.of("browser.queued").at(-1)?.position).toBe(2);
    expect(await states()).toEqual({ starting: 4, queued: 2 });

    // O primeiro Chrome sobe e o turno acaba: fica ocioso, mas cede a vaga a quem espera (capacity).
    const first = all[0] as Contender;
    const firstSession = await sessionOf(env.client, first.botId);
    first.runner.send({ type: "browser.state", sessionId: firstSession?.id as string, state: "active" });
    await env.settle();
    expect((await sessionOf(env.client, first.botId))?.state).toBe("active");
    await env.service.runEnded(first.runId);
    await env.settle();
    const closed = await sessionOf(env.client, first.botId);
    expect(closed).toMatchObject({ state: "closed", close_reason: "capacity", run_id: null });
    expect(first.runner.of("browser.close").at(-1)).toMatchObject({ sessionId: closed?.id, reason: "capacity" });
    // O quinto (o mais antigo na fila) sobe; o sexto passa a ser o primeiro da fila.
    expect(all[4]?.runner.of("browser.granted")).toHaveLength(1);
    expect(all[5]?.runner.of("browser.granted")).toHaveLength(0);
    expect(all[5]?.runner.of("browser.queued").at(-1)?.position).toBe(1);
    expect(await states()).toEqual({ starting: 4, queued: 1, closed: 1 });

    // Pedido na fila cujo turno acaba sai da fila (run_end) e não ocupa vaga.
    const sixth = all[5] as Contender;
    await env.service.runEnded(sixth.runId);
    await env.settle();
    expect(await sessionOf(env.client, sixth.botId)).toMatchObject({ state: "closed", close_reason: "run_end" });
    expect(await states()).toEqual({ starting: 4, closed: 2 });
  });

  test("fim do turno sem fila deixa o Chrome ocioso, e o próximo turno do bot o reaproveita", async () => {
    const c = await contender();
    await ask(c);
    const opened = await sessionOf(env.client, c.botId);
    await env.service.runEnded(c.runId);
    await env.settle();
    expect(await sessionOf(env.client, c.botId)).toMatchObject({ id: opened?.id, state: "idle", run_id: null });

    const { runId } = await env.seedRun(c.botId, env.personalId);
    await ask({ runner: c.runner, runId });
    expect(await sessionOf(env.client, c.botId)).toMatchObject({ id: opened?.id, state: "active", run_id: runId });
    expect(c.runner.of("browser.granted").map((f) => f.sessionId)).toEqual([
      opened?.id as string,
      opened?.id as string,
    ]);
    const [reused] = await env.client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'browser.reused' AND bot_id = $1",
      [c.botId],
    );
    expect(reused?.n).toBe(1);
  });

  test("dois turnos do mesmo bot: o segundo espera o primeiro acabar", async () => {
    const c = await contender();
    await ask(c);
    const { runId: second } = await env.seedRun(c.botId, env.personalId);
    await ask({ runner: c.runner, runId: second });
    expect(c.runner.of("browser.granted")).toHaveLength(1);
    expect(c.runner.of("browser.queued").at(-1)?.position).toBe(1);
    await env.service.runEnded(c.runId);
    await env.settle();
    expect(c.runner.of("browser.granted")).toHaveLength(2);
    expect((await sessionOf(env.client, c.botId))?.run_id).toBe(second);
  });

  test("falha fechada: turno de outro bot, turno encerrado ou sem vínculo não recebe vaga", async () => {
    const a = await contender();
    const b = await contender();
    // O runner de A pede com o turno de B.
    a.runner.send({ type: "browser.request", runId: b.runId });
    await env.settle();
    expect(a.runner.control).toHaveLength(0);
    expect(await states()).toEqual({});

    await env.client.query("UPDATE bot_turn SET state = 'completed' WHERE run_id = $1", [a.runId]);
    await ask(a);
    expect(a.runner.control).toHaveLength(0);

    const project = await env.seedProject("Projeto desvinculado");
    const c = await contender(project);
    await env.client.query("UPDATE bot_project SET removed_at = now() WHERE bot_id = $1", [c.botId]);
    await ask(c);
    expect(c.runner.control).toHaveLength(0);
    expect(await states()).toEqual({});
  });

  test("desvínculo do bot com o projeto fecha a sessão e libera a vaga", async () => {
    const project = await env.seedProject("Projeto da varredura");
    const all: Contender[] = [];
    for (let i = 0; i < 5; i++) {
      const c = await contender(project);
      all.push(c);
      await ask(c);
    }
    const first = all[0] as Contender;
    await env.client.query("UPDATE bot_project SET removed_at = now() WHERE bot_id = $1", [first.botId]);
    await env.service.sweepNow();
    await env.settle();
    expect(await sessionOf(env.client, first.botId)).toMatchObject({ state: "closed", close_reason: "owner" });
    expect(first.runner.of("browser.close").at(-1)?.reason).toBe("owner");
    expect(all[4]?.runner.of("browser.granted")).toHaveLength(1);
    expect(await states()).toEqual({ starting: 4, closed: 1 });
  });

  test("runner que cai de vez fecha a sessão e a vaga vai para a fila", async () => {
    const all: Contender[] = [];
    for (let i = 0; i < 5; i++) {
      const c = await contender();
      all.push(c);
      await ask(c);
    }
    const first = all[0] as Contender;
    env.machine.retire(first.runner.instanceId);
    await env.settle();
    expect(await sessionOf(env.client, first.botId)).toMatchObject({ state: "closed", close_reason: "error" });
    expect(all[4]?.runner.of("browser.granted")).toHaveLength(1);
  });

  test("inatividade: 10 min fecha; com o dono no controle e assistindo, 30 min", async () => {
    const a = await contender();
    const b = await contender();
    await ask(a);
    await ask(b);
    const sa = await sessionOf(env.client, a.botId);
    const sb = await sessionOf(env.client, b.botId);
    await env.client.query(
      `UPDATE browser_session SET state = 'taken', holder = 'owner', taken_by_device_id = $2,
              last_activity_at = now() - interval '11 minutes' WHERE id = $1`,
      [sb?.id, env.deviceId],
    );
    await env.client.query(
      "UPDATE browser_session SET last_activity_at = now() - interval '11 minutes' WHERE id = $1",
      [sa?.id],
    );
    const watched = (id: string) => id === sb?.id;
    let changes = new BrowserChanges();
    await env.client.transaction((tx) => sweep(tx, changes, watched));
    expect(await sessionOf(env.client, a.botId)).toMatchObject({ state: "closed", close_reason: "idle" });
    expect((await sessionOf(env.client, b.botId))?.state).toBe("taken");

    await env.client.query(
      "UPDATE browser_session SET last_activity_at = now() - interval '31 minutes' WHERE id = $1",
      [sb?.id],
    );
    changes = new BrowserChanges();
    await env.client.transaction((tx) => sweep(tx, changes, watched));
    expect(await sessionOf(env.client, b.botId)).toMatchObject({ state: "closed", close_reason: "idle" });
  });

  test("reinício do servidor fecha tudo e o runner recebe browser.close quando volta", async () => {
    const all: Contender[] = [];
    for (let i = 0; i < 5; i++) {
      const c = await contender();
      all.push(c);
      await ask(c);
    }
    expect(await states()).toEqual({ starting: 4, queued: 1 });

    // Outro processo: canal novo, sem runners, sobre o mesmo banco.
    const machine = new MachineChannel();
    const restarted = new BrowserService({ client: env.client, hub: new RealtimeHub(), runner: machine });
    try {
      await restarted.recover();
      expect(await states()).toEqual({ closed: 5 });
      const reasons = await env.client.query<{ close_reason: string }>(
        "SELECT DISTINCT close_reason FROM browser_session",
      );
      expect(reasons).toEqual([{ close_reason: "error" }]);

      const first = all[0] as Contender;
      const session = await sessionOf(env.client, first.botId);
      const received: unknown[] = [];
      machine.attach(
        first.botId,
        crypto.randomUUID(),
        0,
        () => {},
        (frame) => received.push(frame),
      );
      expect(received).toMatchObject([{ type: "browser.close", sessionId: session?.id, reason: "error" }]);

      // A fila recomeça vazia: um pedido novo sobe na hora.
      const fresh = await contender();
      await ask(fresh);
      expect(fresh.runner.of("browser.granted")).toHaveLength(1);
    } finally {
      restarted.dispose();
    }
  });
});
