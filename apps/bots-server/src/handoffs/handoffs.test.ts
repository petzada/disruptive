import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { decodeEventServerFrame } from "../../../../packages/contracts/src/bots/events.ts";
import { decodeCaseHandoff, decodeCaseHandoffAccepted } from "../../../../packages/contracts/src/bots/handoffs.ts";
import {
  HANDOFF_MAX_FILE_BYTES,
  HANDOFF_MAX_FILES,
  HANDOFF_MAX_TOTAL_BYTES,
} from "../../../../packages/contracts/src/groups/handoff.ts";
import { createApp } from "../app.ts";
import { verifyAuditChain } from "../audit/chain.ts";
import { AttemptLimiter } from "../auth/limiter.ts";
import { passiveJudgeEvaluator, TurnBridge } from "../bots/bridge.ts";
import type { SqlClient } from "../db/client.ts";
import { loadMigrations, migrate } from "../db/migrate.ts";
import { PairingCodeHasher } from "../devices/pairing.ts";
import { RealtimeHub } from "../events/hub.ts";
import { readEventsAfter } from "../events/log.ts";
import { MachineChannel } from "../machine/channel.ts";
import type { ServerSessionFrame } from "../machine/contracts.ts";
import { SessionCoordinator } from "../sessions/coordinator.ts";
import { TurnJudges } from "../sessions/judges/supervisor.ts";
import { call, EVIL_ORIGIN, login, ORIGIN, pairDevice, setupDatabase } from "../testing/devices.ts";
import { testHasher } from "../testing/hasher.ts";

interface FakeRunner {
  readonly botId: string;
  readonly received: ServerSessionFrame[];
}

async function waitFor<T>(probe: () => T | undefined | false, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error("timeout");
    await Bun.sleep(5);
  }
}

describe("handoffs ADE -> bot (#238)", () => {
  let client: SqlClient;
  let hub: RealtimeHub;
  let channel: MachineChannel;
  let bridge: TurnBridge;
  let coordinator: SessionCoordinator;
  let judges: TurnJudges;
  let app: ReturnType<typeof createApp>;
  let token: string;
  let workspaceId: string;
  let projectId: string;
  let otherProjectId: string;
  let botId: string;
  let otherWorkspaceId: string;
  let otherWorkspaceProjectId: string;
  let otherWorkspaceBotId: string;

  beforeAll(async () => {
    ({ client } = await setupDatabase());
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  beforeEach(async () => {
    await client.exec(`
      DELETE FROM case_handoff_file;
      DELETE FROM case_handoff;
      DELETE FROM project_repo;
      DELETE FROM idempotency_key;
      DELETE FROM message;
      DELETE FROM conversation;
      DELETE FROM bot_turn;
      DELETE FROM bot_session;
      DELETE FROM bot_project;
      DELETE FROM bot;
      DELETE FROM project WHERE personal = false;
      DELETE FROM event_ticket;
      DELETE FROM pairing_challenge;
      DELETE FROM device;
      DELETE FROM web_session;
      DELETE FROM workspace_event;
      DELETE FROM workspace_event_seq;
      DELETE FROM member_credential WHERE workspace_id NOT IN (SELECT id FROM workspace ORDER BY created_at ASC LIMIT 1);
      DELETE FROM member WHERE workspace_id NOT IN (SELECT id FROM workspace ORDER BY created_at ASC LIMIT 1);
      DELETE FROM project WHERE workspace_id NOT IN (SELECT id FROM workspace ORDER BY created_at ASC LIMIT 1);
      DELETE FROM workspace WHERE id NOT IN (SELECT id FROM workspace ORDER BY created_at ASC LIMIT 1);
    `);

    hub = new RealtimeHub();
    channel = new MachineChannel();
    bridge = new TurnBridge(client, hub);
    coordinator = new SessionCoordinator(client, channel, {
      onRunStarted: (run) => bridge.onRunStarted(run),
    });
    bridge.attach(coordinator);
    judges = new TurnJudges(coordinator, passiveJudgeEvaluator);

    const limiter = new AttemptLimiter();
    app = createApp({
      isReady: async () => true,
      auth: { client, hasher: testHasher, webOrigin: ORIGIN, limiter },
      devices: { client, hub, webOrigin: ORIGIN, limiter, codeHasher: new PairingCodeHasher() },
      bots: { client, hub, webOrigin: ORIGIN, coordinator, judges, bridge },
    });

    const cookie = await login(app);
    ({ token } = await pairDevice(app, cookie, "Desktop handoff"));

    const [personal] = await client.query<{ id: string; workspace_id: string }>(
      "SELECT id, workspace_id FROM project WHERE personal = true LIMIT 1",
    );
    if (!personal) throw new Error("projeto Pessoal ausente");
    workspaceId = personal.workspace_id;

    projectId = crypto.randomUUID();
    otherProjectId = crypto.randomUUID();
    botId = crypto.randomUUID();
    otherWorkspaceId = crypto.randomUUID();
    otherWorkspaceProjectId = crypto.randomUUID();
    otherWorkspaceBotId = crypto.randomUUID();

    await client.query("INSERT INTO project (workspace_id, id, name) VALUES ($1, $2, 'Checkout')", [
      workspaceId,
      projectId,
    ]);
    await client.query("INSERT INTO project (workspace_id, id, name) VALUES ($1, $2, 'Outro Projeto')", [
      workspaceId,
      otherProjectId,
    ]);
    await client.query(
      `INSERT INTO bot (workspace_id, id, name, face, brain, instructions)
       VALUES ($1, $2, 'Téo', '{"color":"blue","accessory":"none"}', '{"kind":"claude","model":"sonnet"}', 'Ajude com revisões.')`,
      [workspaceId, botId],
    );
    await client.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [
      workspaceId,
      botId,
      projectId,
    ]);

    await client.query("INSERT INTO workspace (id, name) VALUES ($1, 'Outro Workspace')", [otherWorkspaceId]);
    await client.query("INSERT INTO project (workspace_id, id, name) VALUES ($1, $2, 'Secreto')", [
      otherWorkspaceId,
      otherWorkspaceProjectId,
    ]);
    await client.query(
      `INSERT INTO bot (workspace_id, id, name, face, brain)
       VALUES ($1, $2, 'Bot Externo', '{"color":"red","accessory":"none"}', '{"kind":"claude","model":"sonnet"}')`,
      [otherWorkspaceId, otherWorkspaceBotId],
    );
    await client.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [
      otherWorkspaceId,
      otherWorkspaceBotId,
      otherWorkspaceProjectId,
    ]);
  });

  afterEach(async () => {
    judges.dispose();
    bridge.dispose();
    await bridge.settled();
  });

  function attachRunner(targetBotId: string): FakeRunner {
    const instanceId = crypto.randomUUID();
    const received: ServerSessionFrame[] = [];
    channel.attach(targetBotId, instanceId, 0, (frame) => {
      received.push(frame);
      channel.acknowledge(instanceId, frame.seq);
    });
    return { botId: targetBotId, received };
  }

  function validPayload(overrides: Record<string, unknown> = {}) {
    const excerpt = "export function calcTax(v: number) { return v * 0.1; }\n";
    return {
      botId,
      projectId,
      sourceThreadId: "thread-ade-123",
      clientMessageId: crypto.randomUUID(),
      repo: "Petzada/Disruptive",
      branch: "dsr/corrigir-imposto",
      commitSha: "A".repeat(40),
      summary: {
        objective: "Corrigir cálculo de imposto no checkout",
        done: "Identificada divergência de arredondamento em tax.ts",
        remaining: "Ajustar regra e cobrir com testes unitários",
        notes: "Atenção ao caso de frete grátis",
      },
      files: [
        { path: "src/checkout/tax.ts", kind: "repo_ref" },
        {
          path: "src/checkout/tax.test.ts",
          kind: "snippet",
          excerpt,
          sha256: createHash("sha256").update(excerpt, "utf8").digest("hex"),
        },
      ],
      ...overrides,
    };
  }

  function postHandoff(body: unknown, key: string = crypto.randomUUID(), bearer: string = token) {
    return app.request("/api/v1/handoffs", {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "idempotency-key": key,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  test("migração 0012 é aditiva e compatível com imagem anterior", async () => {
    expect(
      await migrate(
        client,
        loadMigrations().filter((m) => m.id < "0012"),
      ),
    ).toEqual([]);
  });

  test("autenticação, origem, idempotência obrigatória e isolamento por workspace", async () => {
    const anyId = crypto.randomUUID();
    expect((await call(app, "POST", "/api/v1/handoffs")).status).toBe(401);
    expect((await call(app, "GET", `/api/v1/handoffs/${anyId}`)).status).toBe(401);
    expect((await call(app, "POST", "/api/v1/handoffs", { bearer: token, origin: EVIL_ORIGIN })).status).toBe(403);
    expect((await call(app, "GET", `/api/v1/handoffs/${anyId}`, { bearer: token, origin: EVIL_ORIGIN })).status).toBe(
      403,
    );
    // Sem Idempotency-Key
    expect((await call(app, "POST", "/api/v1/handoffs", { bearer: token, body: validPayload() })).status).toBe(400);
    // UUID inválido em GET e query desconhecida
    expect((await call(app, "GET", "/api/v1/handoffs/nao-uuid", { bearer: token })).status).toBe(400);
    expect((await call(app, "GET", `/api/v1/handoffs/${anyId}?extra=1`, { bearer: token })).status).toBe(400);

    // Isolamento de workspace: bot e projeto de outro workspace retornam 404
    expect(
      (await postHandoff(validPayload({ botId: otherWorkspaceBotId, projectId: otherWorkspaceProjectId }))).status,
    ).toBe(404);
    expect((await postHandoff(validPayload({ botId: otherWorkspaceBotId }))).status).toBe(404);
    expect((await postHandoff(validPayload({ projectId: otherWorkspaceProjectId }))).status).toBe(404);

    // Handoff inserido em outro workspace não é visível no GET deste workspace
    const [otherConv] = await client.query<{ id: string }>(
      "INSERT INTO conversation (workspace_id, kind, bot_id, project_id) VALUES ($1, 'dm', $2, $3) RETURNING id",
      [otherWorkspaceId, otherWorkspaceBotId, otherWorkspaceProjectId],
    );
    const [otherMsg] = await client.query<{ id: string }>(
      "INSERT INTO message (workspace_id, conversation_id, role, text) VALUES ($1, $2, 'owner', 'privado') RETURNING id",
      [otherWorkspaceId, otherConv?.id],
    );
    const [otherHandoff] = await client.query<{ id: string }>(
      `INSERT INTO case_handoff (workspace_id, bot_id, project_id, conversation_id, message_id, source_thread_id, summary)
       VALUES ($1, $2, $3, $4, $5, 'th-ext', '{"objective":"privado","done":"","remaining":""}'::jsonb)
       RETURNING id`,
      [otherWorkspaceId, otherWorkspaceBotId, otherWorkspaceProjectId, otherConv?.id, otherMsg?.id],
    );
    expect((await call(app, "GET", `/api/v1/handoffs/${otherHandoff?.id}`, { bearer: token })).status).toBe(404);
  });

  test("recusa com 403 quando o bot não está vinculado ao projeto", async () => {
    attachRunner(botId);
    const res = await postHandoff(validPayload({ projectId: otherProjectId }));
    expect(res.status).toBe(403);

    const [handoffs] = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM case_handoff");
    const [messages] = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM message");
    const [turns] = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM bot_turn");
    expect(handoffs?.count).toBe("0");
    expect(messages?.count).toBe("0");
    expect(turns?.count).toBe("0");
  });

  test("recusa payloads malformados, caminhos proibidos e violações de limite com 400", async () => {
    attachRunner(botId);

    // Campos desconhecidos
    expect((await postHandoff(validPayload({ extra: true }))).status).toBe(400);
    // Resumo inválido
    expect((await postHandoff(validPayload({ summary: { objective: "   ", done: "", remaining: "" } }))).status).toBe(
      400,
    );
    expect(
      (await postHandoff(validPayload({ summary: { objective: "a".repeat(4001), done: "", remaining: "" } }))).status,
    ).toBe(400);
    expect(
      (await postHandoff(validPayload({ summary: { objective: "ok", done: "a".repeat(8001), remaining: "" } }))).status,
    ).toBe(400);
    // sourceThreadId com caminho de disco
    expect((await postHandoff(validPayload({ sourceThreadId: "C:\\Users\\Marcio\\repo" }))).status).toBe(400);
    expect((await postHandoff(validPayload({ sourceThreadId: "/home/user/repo" }))).status).toBe(400);
    // repo, branch e commitSha inválidos
    expect((await postHandoff(validPayload({ repo: "https://github.com/a/b" }))).status).toBe(400);
    expect((await postHandoff(validPayload({ branch: "-malicious" }))).status).toBe(400);
    expect((await postHandoff(validPayload({ commitSha: "abc123" }))).status).toBe(400);

    // Caminhos secretos e traversal
    for (const badPath of [
      ".env",
      ".env.local",
      "apps/web/.env.production",
      "certs/server.key",
      "certs/ca.pem",
      "ssh/id_ed25519",
      "ssh/id_rsa.pub",
      ".git/config",
      "../fora.ts",
      "src/../fora.ts",
      "/etc/passwd",
      "C:\\Users\\segredo.txt",
      "src\\windows.ts",
    ]) {
      expect((await postHandoff(validPayload({ files: [{ path: badPath, kind: "repo_ref" }] }))).status).toBe(400);
    }

    // Inconsistência kind/excerpt
    expect(
      (await postHandoff(validPayload({ files: [{ path: "src/a.ts", kind: "repo_ref", excerpt: "x" }] }))).status,
    ).toBe(400);
    expect((await postHandoff(validPayload({ files: [{ path: "src/a.ts", kind: "snippet" }] }))).status).toBe(400);

    // Mais de 10 arquivos
    const tooManyFiles = Array.from({ length: HANDOFF_MAX_FILES + 1 }, (_, i) => ({
      path: `src/f${i}.ts`,
      kind: "repo_ref",
    }));
    expect((await postHandoff(validPayload({ files: tooManyFiles }))).status).toBe(400);

    // Arquivo único > 32 KB UTF-8
    expect(
      (
        await postHandoff(
          validPayload({
            files: [{ path: "src/big.ts", kind: "snippet", excerpt: "x".repeat(HANDOFF_MAX_FILE_BYTES + 1) }],
          }),
        )
      ).status,
    ).toBe(400);

    // Total de trechos > 128 KB UTF-8 (5 arquivos de 27 KB = 135 KB)
    const perFile = Math.floor(HANDOFF_MAX_TOTAL_BYTES / 5) + 1024;
    const tooLargeTotal = Array.from({ length: 5 }, (_, i) => ({
      path: `src/chunk-${i}.ts`,
      kind: "snippet",
      excerpt: "y".repeat(perFile),
    }));
    expect((await postHandoff(validPayload({ files: tooLargeTotal }))).status).toBe(400);

    // Caminhos duplicados
    expect(
      (
        await postHandoff(
          validPayload({
            files: [
              { path: "src/dup.ts", kind: "repo_ref" },
              { path: "src/dup.ts", kind: "repo_ref" },
            ],
          }),
        )
      ).status,
    ).toBe(400);
  });

  test("cria handoff, mensagem confiável na DM, turno, eventos e auditoria sem vazar resumo", async () => {
    await client.query(
      "INSERT INTO project_repo (workspace_id, project_id, repo) VALUES ($1, $2, 'petzada/disruptive')",
      [workspaceId, projectId],
    );
    const runner = attachRunner(botId);

    const payload = validPayload();
    const res = await postHandoff(payload);
    expect(res.status).toBe(202);
    const accepted = decodeCaseHandoffAccepted(await res.json());
    expect(accepted.warnings).toBeUndefined();

    // Mensagem na DM como dono confiável
    const [msg] = await client.query<{ role: string; untrusted: boolean; text: string; run_id: string }>(
      "SELECT role, untrusted, text, run_id FROM message WHERE workspace_id = $1 AND id = $2",
      [workspaceId, accepted.messageId],
    );
    expect(msg?.role).toBe("owner");
    expect(msg?.untrusted).toBe(false);
    expect(msg?.run_id).toBe(accepted.runId);
    expect(msg?.text).toContain("Corrigir cálculo de imposto no checkout");
    expect(msg?.text).toContain("dsr/corrigir-imposto");

    // Turno entregue ao runner uma vez
    await waitFor(() => runner.received.some((f) => f.type === "message" && f.runId === accepted.runId));
    expect(runner.received.filter((f) => f.type === "message" && f.runId === accepted.runId)).toHaveLength(1);

    // GET /api/v1/handoffs/:id retorna os dados normalizados e arquivos
    const getRes = await call(app, "GET", `/api/v1/handoffs/${accepted.handoffId}`, { bearer: token });
    expect(getRes.status).toBe(200);
    const saved = decodeCaseHandoff(await getRes.json());
    expect(saved.id).toBe(accepted.handoffId);
    expect(saved.conversationId).toBe(accepted.conversationId);
    expect(saved.messageId).toBe(accepted.messageId);
    expect(saved.repo).toBe("petzada/disruptive");
    expect(saved.commitSha).toBe("a".repeat(40));
    expect(saved.summary.objective).toBe(payload.summary.objective);
    expect(saved.summary.notes).toBe(payload.summary.notes);
    expect(saved.files).toHaveLength(2);
    expect(saved.files[0]?.path).toBe("src/checkout/tax.test.ts");
    expect(saved.files[0]?.excerpt).toContain("calcTax");
    expect(saved.files[1]?.path).toBe("src/checkout/tax.ts");
    expect(saved.files[1]?.excerpt).toBeUndefined();

    // Eventos duráveis `message.created` e `handoff.created` válidos no contrato
    const events = await readEventsAfter(client, workspaceId, 0);
    for (const ev of events) decodeEventServerFrame(ev);
    const handoffEv = events.find((e) => e.type === "handoff.created");
    expect(handoffEv?.data).toEqual({
      handoffId: accepted.handoffId,
      botId,
      projectId,
      conversationId: accepted.conversationId,
      messageId: accepted.messageId,
    });

    // Auditoria íntegra e sem vazar texto do resumo ou trechos
    const chain = await verifyAuditChain(client, workspaceId);
    expect(chain.ok).toBe(true);
    const auditRows = await client.query<{
      action: string;
      target: string;
      purpose: string;
      result: string;
      bot_id: string | null;
    }>("SELECT action, target, purpose, result, bot_id FROM audit_log WHERE workspace_id = $1 AND target = $2", [
      workspaceId,
      `handoff:${accepted.handoffId}`,
    ]);
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toEqual({
      action: "handoff.created",
      target: `handoff:${accepted.handoffId}`,
      purpose: "handoff",
      result: "succeeded",
      bot_id: botId,
    });
    const serializedAudit = JSON.stringify(auditRows);
    expect(serializedAudit).not.toContain("imposto");
    expect(serializedAudit).not.toContain("calcTax");
    expect(serializedAudit).not.toContain("thread-ade-123");
  });

  test("idempotência por Idempotency-Key e deduplicação por clientMessageId criam mensagem e turno uma única vez", async () => {
    await client.query(
      "INSERT INTO project_repo (workspace_id, project_id, repo) VALUES ($1, $2, 'petzada/disruptive')",
      [workspaceId, projectId],
    );
    const runner = attachRunner(botId);

    const idemKey = crypto.randomUUID();
    const payload = validPayload();

    const [auditBefore] = await client.query<{ c: string }>(
      "SELECT count(*)::text AS c FROM audit_log WHERE workspace_id = $1 AND action = 'handoff.created'",
      [workspaceId],
    );
    const first = await postHandoff(payload, idemKey);
    expect(first.status).toBe(202);
    const firstBody = decodeCaseHandoffAccepted(await first.json());

    // Repetição com mesma chave e mesmo corpo
    const second = await postHandoff(payload, idemKey);
    expect(second.status).toBe(202);
    const secondBody = decodeCaseHandoffAccepted(await second.json());
    expect(secondBody).toEqual(firstBody);

    // Mesma chave com corpo diferente -> 409
    const conflict = await postHandoff(validPayload({ clientMessageId: crypto.randomUUID() }), idemKey);
    expect(conflict.status).toBe(409);

    // Nova chave, mas mesmo clientMessageId -> não duplica mensagem, handoff nem turno
    const sameClientMsg = await postHandoff(payload, crypto.randomUUID());
    expect(sameClientMsg.status).toBe(202);
    const sameClientBody = decodeCaseHandoffAccepted(await sameClientMsg.json());
    expect(sameClientBody).toEqual(firstBody);

    await waitFor(() => runner.received.some((f) => f.type === "message" && f.runId === firstBody.runId));

    const [handoffCount] = await client.query<{ c: string }>("SELECT count(*)::text AS c FROM case_handoff");
    const [msgCount] = await client.query<{ c: string }>("SELECT count(*)::text AS c FROM message");
    const [turnCount] = await client.query<{ c: string }>("SELECT count(*)::text AS c FROM bot_turn");
    const [auditAfter] = await client.query<{ c: string }>(
      "SELECT count(*)::text AS c FROM audit_log WHERE workspace_id = $1 AND action = 'handoff.created'",
      [workspaceId],
    );
    expect(handoffCount?.c).toBe("1");
    expect(msgCount?.c).toBe("1");
    expect(turnCount?.c).toBe("1");
    expect(Number(auditAfter?.c)).toBe(Number(auditBefore?.c) + 1);
    expect(runner.received.filter((f) => f.type === "message")).toHaveLength(1);
  });

  test("repo fora de project_repo retorna aviso repo_not_in_project sem conceder acesso", async () => {
    await client.query("INSERT INTO project_repo (workspace_id, project_id, repo) VALUES ($1, $2, 'petzada/outro')", [
      workspaceId,
      projectId,
    ]);
    attachRunner(botId);

    const res = await postHandoff(validPayload({ repo: "Petzada/Nao-Vinculado" }));
    expect(res.status).toBe(202);
    const accepted = decodeCaseHandoffAccepted(await res.json());
    expect(accepted.warnings).toEqual(["repo_not_in_project"]);

    // project_repo continua inalterado (sem conceder acesso)
    const repos = await client.query<{ repo: string }>(
      "SELECT repo FROM project_repo WHERE workspace_id = $1 AND project_id = $2",
      [workspaceId, projectId],
    );
    expect(repos.map((r) => r.repo)).toEqual(["petzada/outro"]);
  });
});
