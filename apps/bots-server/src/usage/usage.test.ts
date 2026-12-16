import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { decodeUsageList } from "../../../../packages/contracts/src/bots/usage-audit.ts";
import { createApp } from "../app.ts";
import { hashToken, newSessionToken } from "../auth/session.ts";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { MachineChannel } from "../machine/channel.ts";
import type { RunnerSessionFrame, ServerSessionFrame } from "../machine/contracts.ts";
import { SessionCoordinator } from "../sessions/coordinator.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { UsageRecorder } from "./recorder.ts";
import { normalizeDecimalAmount, recordUsage } from "./store.ts";

const TIMEOUT = 60_000;
const FACE = JSON.stringify({ color: "violet", accessory: "none" });
const BRAIN = JSON.stringify({ kind: "claude", model: "claude-sonnet-5-5" });

interface SeededWorkspace {
  workspaceId: string;
  memberId: string;
  projectId: string;
  botA: string;
  botB: string;
  deviceToken: string;
}

async function seedWorkspace(client: SqlClient, name: string): Promise<SeededWorkspace> {
  const [ws] = await client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ($1) RETURNING id", [name]);
  if (!ws) throw new Error("ws");
  const workspaceId = ws.id.toLowerCase();

  const [mem] = await client.query<{ id: string }>(
    "INSERT INTO member (workspace_id, email, role) VALUES ($1, $2, 'owner') RETURNING id",
    [workspaceId, `${name.toLowerCase().replace(/[^a-z0-9]/g, "")}@exemplo.test`],
  );
  if (!mem) throw new Error("mem");
  const memberId = mem.id.toLowerCase();

  const [proj] = await client.query<{ id: string }>(
    "INSERT INTO project (workspace_id, name, personal) VALUES ($1, 'Pessoal', true) RETURNING id",
    [workspaceId],
  );
  if (!proj) throw new Error("proj");
  const projectId = proj.id.toLowerCase();

  const [b1] = await client.query<{ id: string }>(
    "INSERT INTO bot (workspace_id, name, face, brain) VALUES ($1, 'Ana', $2::jsonb, $3::jsonb) RETURNING id",
    [workspaceId, FACE, BRAIN],
  );
  const [b2] = await client.query<{ id: string }>(
    "INSERT INTO bot (workspace_id, name, face, brain) VALUES ($1, 'Bia', $2::jsonb, $3::jsonb) RETURNING id",
    [workspaceId, FACE, BRAIN],
  );
  if (!b1 || !b2) throw new Error("bots");
  const botA = b1.id.toLowerCase();
  const botB = b2.id.toLowerCase();

  await client.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3), ($1, $4, $3)", [
    workspaceId,
    botA,
    projectId,
    botB,
  ]);

  const token = newSessionToken();
  await client.query(
    "INSERT INTO device (workspace_id, member_id, label, kind, token_hash) VALUES ($1, $2, 'PC', 'desktop', $3)",
    [workspaceId, memberId, hashToken(token)],
  );

  return { workspaceId, memberId, projectId, botA, botB, deviceToken: token };
}

describe("uso consolidado (M2-12, #188)", () => {
  let client: SqlClient;
  let app: ReturnType<typeof createApp>;
  let wsMain: SeededWorkspace;
  let wsOther: SeededWorkspace;

  beforeAll(async () => {
    ({ client } = await createPgliteClient());
    await migrate(client);
    wsMain = await seedWorkspace(client, "UsoPrincipal");
    wsOther = await seedWorkspace(client, "UsoOutro");
    app = createApp({
      isReady: async () => true,
      usage: { client, webOrigin: "https://bots.exemplo.test" },
    });
  }, TIMEOUT);

  afterAll(async () => {
    await client.close();
  });

  function authGet(path: string, token = wsMain.deviceToken): Promise<Response> {
    return Promise.resolve(app.request(path, { headers: { Authorization: `Bearer ${token}` } }));
  }

  test("normaliza decimais sem confundir zero com nulo", () => {
    expect(normalizeDecimalAmount("0.000000")).toBe("0");
    expect(normalizeDecimalAmount("00.500000")).toBe("0.5");
    expect(normalizeDecimalAmount("12.340000")).toBe("12.34");
    expect(normalizeDecimalAmount("0")).toBe("0");
  });

  test("repetição (dedupe): mesmo runId + frameId não duplica no banco nem pelo canal de máquina", async () => {
    const runId = crypto.randomUUID();
    const frameId = crypto.randomUUID();
    const at = new Date("2026-10-01T10:00:00.000Z");

    const first = await recordUsage(client, {
      workspaceId: wsMain.workspaceId,
      botId: wsMain.botA,
      projectId: wsMain.projectId,
      runId,
      frameId,
      model: "claude-sonnet-5-5",
      inputTokens: 100,
      outputTokens: 40,
      cost: { amount: "0.0025", currency: "USD" },
      recordedAt: at,
    });
    const dup = await recordUsage(client, {
      workspaceId: wsMain.workspaceId,
      botId: wsMain.botA,
      projectId: wsMain.projectId,
      runId,
      frameId,
      model: "claude-sonnet-5-5",
      inputTokens: 100,
      outputTokens: 40,
      cost: { amount: "0.0025", currency: "USD" },
      recordedAt: at,
    });
    expect(first.recorded).toBe(true);
    expect(dup.recorded).toBe(false);

    // Pelo canal de máquina + SessionCoordinator + UsageRecorder (retomada reenviando o mesmo quadro).
    const channel = new MachineChannel();
    const coordinator = new SessionCoordinator(client, channel, { deferRecover: true });
    const recorder = new UsageRecorder(client, {
      pricer: ({ model }) => (model === "api/test-model" ? { amount: "0.01", currency: "USD" } : null),
      now: () => new Date("2026-10-01T11:00:00.000Z"),
    });
    recorder.attach(coordinator);

    const instanceId = crypto.randomUUID();
    const sent: ServerSessionFrame[] = [];
    channel.attach(wsMain.botA, instanceId, 0, (f) => sent.push(f));

    const convId = crypto.randomUUID();
    const turnRunId = crypto.randomUUID();
    const started = await coordinator.startTurn({
      workspaceId: wsMain.workspaceId,
      botId: wsMain.botA,
      projectId: wsMain.projectId,
      conversationId: convId,
      runId: turnRunId,
      messageId: crypto.randomUUID(),
      text: "olá",
      brain: { kind: "api", model: "api/test-model" },
      instructions: "seja breve",
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error("startTurn");

    const usageFrameId = crypto.randomUUID();
    const frame: RunnerSessionFrame = {
      v: 1,
      id: usageFrameId,
      seq: 1,
      type: "usage",
      runId: turnRunId,
      sessionId: started.sessionId,
      payload: { model: "api/test-model", inputTokens: 250, outputTokens: 75 },
    };
    channel.runnerFrame(instanceId, frame);
    // Simula reenvio do mesmo quadro após reconexão/retomada.
    channel.runnerFrame(instanceId, frame);
    channel.runnerFrame(instanceId, {
      v: 1,
      id: crypto.randomUUID(),
      seq: 2,
      type: "done",
      runId: turnRunId,
      sessionId: started.sessionId,
      payload: {},
    });

    await coordinator.settled();
    await recorder.settled();
    recorder.dispose();

    const rows = await client.query<{ count: string; input: string; output: string }>(
      "SELECT count(*)::text AS count, SUM(input_tokens)::text AS input, SUM(output_tokens)::text AS output FROM usage_event WHERE workspace_id = $1 AND run_id = $2",
      [wsMain.workspaceId, turnRunId],
    );
    expect(rows[0]).toEqual({ count: "1", input: "250", output: "75" });
  });

  test("virada de período [from, to): fechado no início e aberto no fim, sem duplicar nem perder fronteira", async () => {
    const tBefore = new Date("2026-11-30T23:59:59.999Z");
    const tStart = new Date("2026-12-01T00:00:00.000Z");
    const tMid = new Date("2026-12-15T12:00:00.000Z");
    const tEnd = new Date("2027-01-01T00:00:00.000Z");

    for (const [at, tokens] of [
      [tBefore, 11],
      [tStart, 22],
      [tMid, 33],
      [tEnd, 44],
    ] as const) {
      await recordUsage(client, {
        workspaceId: wsMain.workspaceId,
        botId: wsMain.botA,
        projectId: wsMain.projectId,
        runId: crypto.randomUUID(),
        frameId: crypto.randomUUID(),
        model: "boundary-model",
        inputTokens: tokens,
        outputTokens: 1,
        cost: { amount: "1.00", currency: "USD" },
        recordedAt: at,
      });
    }

    const decRes = await authGet(
      `/api/v1/usage?from=${encodeURIComponent(tStart.toISOString())}&to=${encodeURIComponent(tEnd.toISOString())}&botId=${wsMain.botA}`,
    );
    expect(decRes.status).toBe(200);
    const dec = decodeUsageList(await decRes.json());
    expect(dec.items).toEqual([
      {
        botId: wsMain.botA,
        model: "boundary-model",
        inputTokens: 55, // 22 + 33; exclui 11 (antes) e 44 (exatamente em `to`)
        outputTokens: 2,
        amount: "2",
        currency: "USD",
      },
    ]);

    const janRes = await authGet(
      `/api/v1/usage?from=${encodeURIComponent(tEnd.toISOString())}&to=${encodeURIComponent("2027-02-01T00:00:00.000Z")}&botId=${wsMain.botA}`,
    );
    expect(janRes.status).toBe(200);
    const jan = decodeUsageList(await janRes.json());
    expect(jan.items).toEqual([
      {
        botId: wsMain.botA,
        model: "boundary-model",
        inputTokens: 44,
        outputTokens: 1,
        amount: "1",
        currency: "USD",
      },
    ]);
  });

  test("moedas distintas e preço ausente (NULL) diferente de zero (0)", async () => {
    const from = "2026-08-01T00:00:00.000Z";
    const to = "2026-09-01T00:00:00.000Z";
    const at = new Date("2026-08-10T12:00:00.000Z");

    // Bot A: mesmo modelo com USD pago, BRL pago, USD zero e preço ausente (NULL).
    await recordUsage(client, {
      workspaceId: wsMain.workspaceId,
      botId: wsMain.botA,
      projectId: wsMain.projectId,
      runId: crypto.randomUUID(),
      frameId: crypto.randomUUID(),
      model: "mix-model",
      inputTokens: 100,
      outputTokens: 50,
      cost: { amount: "1.250000", currency: "USD" },
      recordedAt: at,
    });
    await recordUsage(client, {
      workspaceId: wsMain.workspaceId,
      botId: wsMain.botA,
      projectId: wsMain.projectId,
      runId: crypto.randomUUID(),
      frameId: crypto.randomUUID(),
      model: "mix-model",
      inputTokens: 200,
      outputTokens: 80,
      cost: { amount: "6.500000", currency: "BRL" },
      recordedAt: at,
    });
    await recordUsage(client, {
      workspaceId: wsMain.workspaceId,
      botId: wsMain.botA,
      projectId: wsMain.projectId,
      runId: crypto.randomUUID(),
      frameId: crypto.randomUUID(),
      model: "free-model",
      inputTokens: 300,
      outputTokens: 120,
      cost: { amount: "0", currency: "USD" },
      recordedAt: at,
    });
    await recordUsage(client, {
      workspaceId: wsMain.workspaceId,
      botId: wsMain.botA,
      projectId: wsMain.projectId,
      runId: crypto.randomUUID(),
      frameId: crypto.randomUUID(),
      model: "mix-model",
      inputTokens: 400,
      outputTokens: 90,
      cost: null,
      recordedAt: at,
    });

    // Bot B: apenas custo zero em EUR (sem preço desconhecido).
    await recordUsage(client, {
      workspaceId: wsMain.workspaceId,
      botId: wsMain.botB,
      projectId: wsMain.projectId,
      runId: crypto.randomUUID(),
      frameId: crypto.randomUUID(),
      model: "local-zero",
      inputTokens: 50,
      outputTokens: 10,
      cost: { amount: "0.000000", currency: "EUR" },
      recordedAt: at,
    });

    // Outro workspace no mesmo período não vaza para wsMain.
    await recordUsage(client, {
      workspaceId: wsOther.workspaceId,
      botId: wsOther.botA,
      projectId: wsOther.projectId,
      runId: crypto.randomUUID(),
      frameId: crypto.randomUUID(),
      model: "leak-model",
      inputTokens: 9999,
      outputTokens: 9999,
      cost: { amount: "999.99", currency: "USD" },
      recordedAt: at,
    });

    const res = await authGet(`/api/v1/usage?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    expect(res.status).toBe(200);
    const body = decodeUsageList(await res.json());

    // Preço ausente é null/null; zero é "0"/"USD" e "0"/"EUR".
    const freeItem = body.items.find((i) => i.model === "free-model");
    expect(freeItem).toEqual({
      botId: wsMain.botA,
      model: "free-model",
      inputTokens: 300,
      outputTokens: 120,
      amount: "0",
      currency: "USD",
    });
    const unknownItem = body.items.find((i) => i.model === "mix-model" && i.currency === null);
    expect(unknownItem).toEqual({
      botId: wsMain.botA,
      model: "mix-model",
      inputTokens: 400,
      outputTokens: 90,
      amount: null,
      currency: null,
    });

    // Moedas nunca são somadas entre si.
    expect(body.totals.byCurrency).toEqual([
      { currency: "BRL", amount: "6.5" },
      { currency: "EUR", amount: "0" },
      { currency: "USD", amount: "1.25" },
    ]);
    expect(body.totals.hasUnknownCost).toBe(true);

    const botATotal = body.totals.byBot.find((b) => b.botId === wsMain.botA);
    expect(botATotal).toEqual({
      botId: wsMain.botA,
      inputTokens: 1000,
      outputTokens: 340,
      costs: [
        { currency: "BRL", amount: "6.5" },
        { currency: "USD", amount: "1.25" },
      ],
      hasUnknownCost: true,
    });

    const botBTotal = body.totals.byBot.find((b) => b.botId === wsMain.botB);
    expect(botBTotal).toEqual({
      botId: wsMain.botB,
      inputTokens: 50,
      outputTokens: 10,
      costs: [{ currency: "EUR", amount: "0" }],
      hasUnknownCost: false,
    });
  });

  test("paginação por cursor percorre todas as linhas (inclusive moeda NULL) e recusa cursor com filtro trocado", async () => {
    const from = "2026-08-01T00:00:00.000Z";
    const to = "2026-09-01T00:00:00.000Z";

    const collected: ReturnType<typeof decodeUsageList>["items"][number][] = [];
    let cursor: string | null = null;
    let firstCursor: string | null = null;
    let pages = 0;

    do {
      const qs = new URLSearchParams({ from, to, limit: "2" });
      if (cursor !== null) qs.set("after", cursor);
      const res = await authGet(`/api/v1/usage?${qs.toString()}`);
      expect(res.status).toBe(200);
      const page = decodeUsageList(await res.json());
      collected.push(...page.items);
      if (firstCursor === null) firstCursor = page.nextCursor;
      cursor = page.nextCursor;
      pages += 1;
      // Totais globais do período não mudam entre páginas.
      expect(page.totals.byCurrency).toEqual([
        { currency: "BRL", amount: "6.5" },
        { currency: "EUR", amount: "0" },
        { currency: "USD", amount: "1.25" },
      ]);
    } while (cursor !== null);

    expect(pages).toBe(3); // 5 grupos com limit=2 -> 2 + 2 + 1
    expect(collected).toHaveLength(5);
    const keys = collected.map((i) => `${i.botId}|${i.model}|${i.currency ?? "null"}`);
    expect(new Set(keys).size).toBe(5);

    // Cursor vinculado aos filtros: trocar botId com o cursor anterior retorna 400.
    expect(firstCursor).not.toBeNull();
    const mismatch = await authGet(
      `/api/v1/usage?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&botId=${wsMain.botA}&after=${encodeURIComponent(firstCursor ?? "")}`,
    );
    expect(mismatch.status).toBe(400);
  });

  test("rejeita entradas inválidas, parâmetros desconhecidos, não autenticado e rotas de escrita", async () => {
    expect((await app.request("/api/v1/usage")).status).toBe(401);
    expect((await authGet("/api/v1/usage?limit=0")).status).toBe(400);
    expect((await authGet("/api/v1/usage?limit=101")).status).toBe(400);
    expect((await authGet("/api/v1/usage?botId=nao-uuid")).status).toBe(400);
    expect((await authGet("/api/v1/usage?from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z")).status).toBe(400);
    expect((await authGet("/api/v1/usage?budget=100")).status).toBe(400);

    // Somente leitura: nenhum comando de mutação existe.
    const post = await app.request("/api/v1/usage", {
      method: "POST",
      headers: { Authorization: `Bearer ${wsMain.deviceToken}` },
    });
    expect(post.status).toBe(404);
    const del = await app.request("/api/v1/usage", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${wsMain.deviceToken}` },
    });
    expect(del.status).toBe(404);
  });
});
