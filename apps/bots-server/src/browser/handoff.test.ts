/**
 * Assumir, devolver, fechar e apagar o perfil (#295): a corrida de quem assume, as ações do bot negadas enquanto o
 * dono controla, idempotência, 409, auditoria, isolamento por workspace e por projeto, e a nota da devolução.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { verifyAuditChain } from "../audit/chain.ts";
import { type BrowserEnv, type BrowserRunner, createBrowserEnv, sessionOf } from "../testing/browser.ts";
import { captureLogs } from "../testing/devices.ts";
import { builtinExecutors, createExecutorRegistry } from "../tools/executors.ts";
import { createToolGateway } from "../tools/gateway.ts";
import { browserExecutors } from "./tools.ts";

const NOTE = "SENTINELA-NOTA-7f3a: já fiz o login, pode seguir";

let env: BrowserEnv;
let gateway: ReturnType<typeof createToolGateway>;

beforeAll(async () => {
  env = await createBrowserEnv();
  gateway = createToolGateway({
    sql: env.client,
    executors: createExecutorRegistry([...builtinExecutors(), ...browserExecutors()]),
    resolvePolicy: () => ({ grants: new Set(["browser:use"]) }),
  });
}, 60_000);
afterAll(async () => {
  await env.close();
});
beforeEach(async () => {
  await env.client.exec("DELETE FROM browser_handoff; DELETE FROM browser_session;");
});

interface Opened {
  readonly botId: string;
  readonly runner: BrowserRunner;
  readonly runId: string;
  readonly turnSessionId: string;
  readonly sessionId: string;
  readonly projectId: string;
}

let counter = 0;
async function opened(projectIds: readonly string[] = [env.personalId]): Promise<Opened> {
  counter += 1;
  const projectId = projectIds[0] as string;
  const botId = await env.seedBot(`Navegador ${counter}`, projectIds);
  const runner = env.attachRunner(botId);
  const { runId, sessionId: turnSessionId } = await env.seedRun(botId, projectId);
  runner.send({ type: "browser.request", runId });
  await env.settle();
  const sessionId = runner.of("browser.granted")[0]?.sessionId as string;
  runner.send({ type: "browser.state", sessionId, state: "active", host: "Exemplo.test" });
  await env.settle();
  return { botId, runner, runId, turnSessionId, sessionId, projectId };
}

async function current(botId: string) {
  const res = await env.request("GET", `/api/v1/bots/${botId}/browser`, undefined, { key: null });
  expect(res.status).toBe(200);
  return (await res.json()) as { session?: { id: string; version: number; state: string; holder: string } };
}

function tool(o: Pick<Opened, "botId" | "runId" | "turnSessionId">, name: string, args: Record<string, unknown> = {}) {
  return gateway.evaluate({
    botId: o.botId,
    runId: o.runId,
    sessionId: o.turnSessionId,
    callId: crypto.randomUUID(),
    name,
    args,
  });
}

describe("assumir e devolver", () => {
  test("GET mostra a sessão, só o host, e a versão", async () => {
    const o = await opened();
    const body = await current(o.botId);
    expect(body.session).toMatchObject({
      id: o.sessionId,
      state: "active",
      holder: "bot",
      currentHost: "exemplo.test",
    });
  });

  test("corrida: dois dispositivos assumem com a mesma versão, só um vence", async () => {
    const o = await opened();
    const { session } = await current(o.botId);
    const version = session?.version as number;
    const [a, b] = await Promise.all([
      env.request("POST", `/api/v1/browser/${o.sessionId}/take`, { version }),
      env.request("POST", `/api/v1/browser/${o.sessionId}/take`, { version }, { token: env.token2 }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? env.deviceId : env.deviceId2;
    const row = await sessionOf(env.client, o.botId);
    expect(row).toMatchObject({ state: "taken", holder: "owner", version: version + 1 });
    const [taken] = await env.client.query<{ taken_by_device_id: string }>(
      "SELECT taken_by_device_id FROM browser_session WHERE id = $1",
      [o.sessionId],
    );
    expect(taken?.taken_by_device_id).toBe(winner);
    expect(o.runner.of("browser.control")).toMatchObject([{ sessionId: o.sessionId, holder: "owner" }]);
    const handoffs = await env.client.query("SELECT kind FROM browser_handoff WHERE session_id = $1", [o.sessionId]);
    expect(handoffs).toEqual([{ kind: "take" }]);
  });

  test("com o dono no controle, toda ação do bot é negada e auditada; depois da devolução, volta", async () => {
    const o = await opened();
    expect(await tool(o, "browser.read")).toMatchObject({ status: "allowed", executeLocally: true });

    const { session } = await current(o.botId);
    const take = await env.request("POST", `/api/v1/browser/${o.sessionId}/take`, { version: session?.version });
    expect(take.status).toBe(200);

    for (const name of ["browser.read", "browser.click", "browser.open", "browser.close", "browser.screenshot"]) {
      const args =
        name === "browser.click" ? { ref: "@e1" } : name === "browser.open" ? { url: "https://a.test/" } : {};
      const decision = await tool(o, name, args);
      expect(decision).toMatchObject({ status: "allowed", result: { error: "browser_taken" } });
      expect(decision).not.toHaveProperty("executeLocally");
    }
    const [denied] = await env.client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'tool.denied' AND purpose = 'browser_taken' AND bot_id = $1",
      [o.botId],
    );
    expect(denied?.n).toBe(5);

    // Outro dispositivo não devolve; versão velha dá 409.
    const after = (await current(o.botId)).session?.version as number;
    const other = await env.request(
      "POST",
      `/api/v1/browser/${o.sessionId}/return`,
      { version: after },
      { token: env.token2 },
    );
    expect(other.status).toBe(403);
    const stale = await env.request("POST", `/api/v1/browser/${o.sessionId}/return`, { version: after - 1 });
    expect(stale.status).toBe(409);

    const back = await env.request("POST", `/api/v1/browser/${o.sessionId}/return`, { version: after });
    expect(back.status).toBe(200);
    expect(await back.json()).toMatchObject({ state: "active", holder: "bot" });
    expect(o.runner.of("browser.control").map((f) => f.holder)).toEqual(["owner", "bot"]);
    expect(await tool(o, "browser.read")).toMatchObject({ status: "allowed", executeLocally: true });
  });

  test("a nota da devolução vai para a DM como mensagem do dono e nunca para auditoria, evento ou log", async () => {
    const logs = captureLogs();
    try {
      const o = await opened();
      const { session } = await current(o.botId);
      await env.request("POST", `/api/v1/browser/${o.sessionId}/take`, { version: session?.version });
      const version = (await current(o.botId)).session?.version;
      const back = await env.request("POST", `/api/v1/browser/${o.sessionId}/return`, { version, note: NOTE });
      expect(back.status).toBe(200);
      await env.settle();
      const [handoff] = await env.client.query<{ id: string; note: string }>(
        "SELECT id, note FROM browser_handoff WHERE session_id = $1 AND kind = 'return'",
        [o.sessionId],
      );
      expect(handoff?.note).toBe(NOTE);
      const [dm] = await env.client.query<{ role: string; client_message_id: string; untrusted: boolean }>(
        "SELECT role, client_message_id, untrusted FROM message WHERE text = $1",
        [NOTE],
      );
      expect(dm).toEqual({ role: "owner", client_message_id: handoff?.id as string, untrusted: false });

      const audit = await env.client.query<{ row: string }>("SELECT row_to_json(a)::text AS row FROM audit_log a");
      expect(audit.map((r) => r.row).join("\n")).not.toContain("SENTINELA");
      const events = await env.client.query<{ row: string }>(
        "SELECT row_to_json(e)::text AS row FROM workspace_event e",
      );
      const browserEvents = events.map((r) => r.row).filter((r) => r.includes("browser.changed"));
      expect(browserEvents.length).toBeGreaterThan(0);
      expect(browserEvents.join("\n")).not.toContain("SENTINELA");
      expect(JSON.stringify(o.runner.control)).not.toContain("SENTINELA");
      expect(logs.lines.join("\n")).not.toContain("SENTINELA");
    } finally {
      logs.restore();
    }
  });

  test("idempotência: a mesma chave repete a resposta; com outro corpo, 409; sem chave, 400", async () => {
    const o = await opened();
    const { session } = await current(o.botId);
    const key = crypto.randomUUID();
    const first = await env.request(
      "POST",
      `/api/v1/browser/${o.sessionId}/take`,
      { version: session?.version },
      { key },
    );
    const again = await env.request(
      "POST",
      `/api/v1/browser/${o.sessionId}/take`,
      { version: session?.version },
      { key },
    );
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(await first.json());
    const differ = await env.request(
      "POST",
      `/api/v1/browser/${o.sessionId}/take`,
      { version: (session?.version as number) + 1 },
      { key },
    );
    expect(differ.status).toBe(409);
    const none = await env.request("POST", `/api/v1/browser/${o.sessionId}/close`, { version: 9 }, { key: null });
    expect(none.status).toBe(400);
    const extra = await env.request("POST", `/api/v1/browser/${o.sessionId}/take`, { version: 1, x: 1 });
    expect(extra.status).toBe(400);
    const handoffs = await env.client.query("SELECT kind FROM browser_handoff WHERE session_id = $1", [o.sessionId]);
    expect(handoffs).toHaveLength(1);
  });

  test("fechar e apagar o perfil: auditados, com browser.close e browser.profile.clear ao runner", async () => {
    const o = await opened();
    const { session } = await current(o.botId);
    const stale = await env.request("POST", `/api/v1/browser/${o.sessionId}/close`, {
      version: (session?.version as number) - 1,
    });
    expect(stale.status).toBe(409);
    const closed = await env.request("POST", `/api/v1/browser/${o.sessionId}/close`, { version: session?.version });
    expect(closed.status).toBe(200);
    expect(await closed.json()).toMatchObject({ state: "closed", holder: "bot" });
    expect(o.runner.of("browser.close")).toMatchObject([{ sessionId: o.sessionId, reason: "owner" }]);
    expect((await env.request("POST", `/api/v1/browser/${o.sessionId}/close`, { version: 99 })).status).toBe(409);

    const cleared = await env.request("DELETE", `/api/v1/bots/${o.botId}/browser-profile`);
    expect(cleared.status).toBe(204);
    expect(o.runner.of("browser.profile.clear")).toHaveLength(1);
    const actions = await env.client.query<{ action: string; actor_type: string }>(
      `SELECT action, actor_type FROM audit_log WHERE bot_id = $1 AND action LIKE 'browser.%' ORDER BY seq`,
      [o.botId],
    );
    expect(actions.map((a) => a.action)).toEqual([
      "browser.queued",
      "browser.opened",
      "browser.closed",
      "browser.profile_cleared",
    ]);
    expect(actions.at(-1)?.actor_type).toBe("device");
    expect(await verifyAuditChain(env.client, env.workspaceId)).toMatchObject({ ok: true });
  });

  test("perfil apagado com o runner desconectado sai quando ele volta", async () => {
    const o = await opened();
    env.machine.detach(o.runner.instanceId);
    const cleared = await env.request("DELETE", `/api/v1/bots/${o.botId}/browser-profile`);
    expect(cleared.status).toBe(204);
    expect(await sessionOf(env.client, o.botId)).toMatchObject({ state: "closed", close_reason: "profile_cleared" });
    const received: unknown[] = [];
    env.machine.attach(
      o.botId,
      o.runner.instanceId,
      0,
      () => {},
      (f) => received.push(f),
    );
    expect(received).toMatchObject([{ type: "browser.profile.clear" }]);
  });
});

describe("isolamento", () => {
  test("sessão e bot de outro workspace respondem 404 e nada muda", async () => {
    const [ws] = await env.client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ('Outro') RETURNING id");
    const otherWs = ws?.id as string;
    const project = await env.seedProject("Projeto alheio", otherWs);
    const botId = await env.seedBot("Bot alheio", [project], otherWs);
    const [row] = await env.client.query<{ id: string }>(
      `INSERT INTO browser_session (workspace_id, bot_id, project_id, state, started_at)
       VALUES ($1, $2, $3, 'active', now()) RETURNING id`,
      [otherWs, botId, project],
    );
    const id = row?.id as string;
    expect((await env.request("GET", `/api/v1/bots/${botId}/browser`, undefined, { key: null })).status).toBe(404);
    expect((await env.request("POST", `/api/v1/browser/${id}/take`, { version: 1 })).status).toBe(404);
    expect((await env.request("POST", `/api/v1/browser/${id}/close`, { version: 1 })).status).toBe(404);
    expect((await env.request("POST", `/api/v1/browser/${id}/view-tickets`, undefined, { key: null })).status).toBe(
      404,
    );
    expect((await env.request("DELETE", `/api/v1/bots/${botId}/browser-profile`)).status).toBe(404);
    expect(await sessionOf(env.client, botId)).toMatchObject({ state: "active", version: 1 });
  });

  test("projeto: turno de outro projeto do mesmo bot não usa o browser; desvínculo some da API e nega ações", async () => {
    const a = await env.seedProject("Projeto A");
    const b = await env.seedProject("Projeto B");
    const o = await opened([a, b]);
    const { runId, sessionId: turnSessionId } = await env.seedRun(o.botId, b);
    expect(await tool({ botId: o.botId, runId, turnSessionId }, "browser.read")).toMatchObject({
      result: { error: "browser_busy" },
    });

    await env.client.query("UPDATE bot_project SET removed_at = now() WHERE bot_id = $1 AND project_id = $2", [
      o.botId,
      a,
    ]);
    expect(await current(o.botId)).toEqual({});
    expect((await env.request("POST", `/api/v1/browser/${o.sessionId}/take`, { version: 2 })).status).toBe(404);
    expect(
      (await env.request("POST", `/api/v1/browser/${o.sessionId}/view-tickets`, undefined, { key: null })).status,
    ).toBe(404);
    // O turno do projeto desvinculado já não passa nem pelo escopo do gateway.
    expect(await tool(o, "browser.read")).toMatchObject({ status: "denied" });
  });
});
