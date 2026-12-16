import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  decodeBotProject,
  decodeBotProjectBotLink,
  decodeBotProjectList,
  decodeProjectMemoryItem,
  decodeProjectMemoryList,
} from "../../../../packages/contracts/src/bots/projects.ts";
import { createApp } from "../app.ts";
import { verifyAuditChain } from "../audit/chain.ts";
import { AttemptLimiter } from "../auth/limiter.ts";
import { openBotDm } from "../bots/store.ts";
import type { SqlClient } from "../db/client.ts";
import { loadMigrations, migrate } from "../db/migrate.ts";
import { PairingCodeHasher } from "../devices/pairing.ts";
import { RealtimeHub } from "../events/hub.ts";
import { activeScope } from "../git/access.ts";
import { authorizedProjectRepo } from "../git/repos-store.ts";
import { persistCaseHandoff } from "../handoffs/store.ts";
import { CredentialStore } from "../machine/credentials.ts";
import { MemoryStore } from "../memory/store.ts";
import { enqueue } from "../sessions/queue.ts";
import { resolveSession, SessionError } from "../sessions/store.ts";
import { call, EVIL_ORIGIN, login, ORIGIN, pairDevice, setupDatabase, type TestApp } from "../testing/devices.ts";
import { testHasher } from "../testing/hasher.ts";
import { createToolGateway } from "../tools/gateway.ts";
import { vaultResolver } from "../vault/resolve.ts";

let client: SqlClient;
let app: TestApp;
let token: string;
let workspaceId: string;
let personalId: string;
const interruptedRuns: string[] = [];

const botA = crypto.randomUUID();
const botB = crypto.randomUUID();
const otherWorkspace = crypto.randomUUID();
const otherProject = crypto.randomUUID();
const otherBot = crypto.randomUUID();

beforeAll(async () => {
  ({ client } = await setupDatabase());
  const hub = new RealtimeHub();
  const limiter = new AttemptLimiter();
  const devices = { client, hub, webOrigin: ORIGIN, limiter, codeHasher: new PairingCodeHasher() };
  app = createApp({
    isReady: async () => true,
    auth: { client, hasher: testHasher, webOrigin: ORIGIN, limiter },
    devices,
    projects: {
      client,
      webOrigin: ORIGIN,
      hub,
      coordinator: {
        interrupt(runId: string) {
          interruptedRuns.push(runId);
          return { ok: true, duplicate: false };
        },
      },
    },
  });
  ({ token } = await pairDevice(app, await login(app)));

  const [personal] = await client.query<{ id: string; workspace_id: string }>(
    "SELECT id, workspace_id FROM project WHERE personal = true",
  );
  if (!personal) throw new Error("Pessoal ausente");
  personalId = personal.id;
  workspaceId = personal.workspace_id;

  // Com horários iguais, a consulta desempata pelo UUID do bot.
  const linkedAt = new Date().toISOString();
  for (const [id, name] of [
    [botA, "Bot Alpha"],
    [botB, "Bot Beta"],
  ] as const) {
    await client.query(
      `INSERT INTO bot (workspace_id, id, name, face, brain)
       VALUES ($1, $2, $3, '{"color":"blue","accessory":"none"}', '{"kind":"claude","model":"test"}')`,
      [workspaceId, id, name],
    );
    await client.query(
      "INSERT INTO bot_project (workspace_id, bot_id, project_id, created_at) VALUES ($1, $2, $3, $4)",
      [workspaceId, id, personalId, linkedAt],
    );
  }

  await client.query("INSERT INTO workspace (id, name) VALUES ($1, 'Outro Workspace')", [otherWorkspace]);
  await client.query("INSERT INTO project (workspace_id, id, name) VALUES ($1, $2, 'Projeto Externo')", [
    otherWorkspace,
    otherProject,
  ]);
  await client.query(
    `INSERT INTO bot (workspace_id, id, name, face, brain)
     VALUES ($1, $2, 'Bot Externo', '{"color":"red","accessory":"none"}', '{"kind":"claude","model":"test"}')`,
    [otherWorkspace, otherBot],
  );
}, 60_000);

afterAll(async () => {
  await client.close();
});

function request(method: string, url: string, body?: unknown, key: string = crypto.randomUUID()) {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "idempotency-key": key,
  };
  let serialized: string | undefined;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    serialized = JSON.stringify(body);
  }
  return app.request(url, { method, headers, body: serialized });
}

test("migração 0014 é compatível com imagem anterior e aplica defaults no Pessoal", async () => {
  expect(
    await migrate(
      client,
      loadMigrations().filter((m) => m.id < "0014"),
    ),
  ).toEqual([]);

  const res = await request("GET", `/api/v1/projects/${personalId}`);
  expect(res.status).toBe(200);
  const personal = decodeBotProject(await res.json());
  expect(personal).toMatchObject({
    id: personalId,
    personal: true,
    description: "",
    context: "",
    repos: [],
  });
  expect(personal.archivedAt).toBeUndefined();
  expect(personal.botIds).toEqual([botA, botB].sort());

  // Constraint no banco também impede arquivar o projeto Pessoal diretamente.
  let failed = false;
  try {
    await client.query("UPDATE project SET archived_at = now() WHERE id = $1", [personalId]);
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
});

test("autenticação, origem, idempotência obrigatória e isolamento por workspace", async () => {
  const fakeId = crypto.randomUUID();
  for (const [method, url] of [
    ["GET", "/api/v1/projects"],
    ["POST", "/api/v1/projects"],
    ["GET", `/api/v1/projects/${personalId}`],
    ["PATCH", `/api/v1/projects/${personalId}`],
    ["POST", `/api/v1/projects/${personalId}/archive`],
    ["POST", `/api/v1/projects/${personalId}/unarchive`],
    ["POST", `/api/v1/projects/${personalId}/bots`],
    ["DELETE", `/api/v1/projects/${personalId}/bots/${botA}`],
    ["GET", `/api/v1/projects/${personalId}/memory`],
    ["POST", `/api/v1/projects/${personalId}/memory`],
    ["DELETE", `/api/v1/projects/${personalId}/memory/${fakeId}`],
  ] as const) {
    expect((await call(app, method, url)).status).toBe(401);
    expect((await call(app, method, url, { bearer: token, origin: EVIL_ORIGIN })).status).toBe(403);
    if (method !== "GET") {
      expect((await call(app, method, url, { bearer: token })).status).toBe(400);
    }
  }

  // Isolamento: projeto e bot de outro workspace retornam 404.
  expect((await request("GET", `/api/v1/projects/${otherProject}`)).status).toBe(404);
  expect((await request("PATCH", `/api/v1/projects/${otherProject}`, { description: "x" })).status).toBe(404);
  expect((await request("POST", `/api/v1/projects/${otherProject}/archive`)).status).toBe(404);
  expect((await request("POST", `/api/v1/projects/${otherProject}/unarchive`)).status).toBe(404);
  expect((await request("POST", `/api/v1/projects/${otherProject}/bots`, { botId: botA })).status).toBe(404);
  expect((await request("POST", `/api/v1/projects/${personalId}/bots`, { botId: otherBot })).status).toBe(404);
  expect((await request("POST", "/api/v1/projects", { name: "Com Bot Externo", botIds: [otherBot] })).status).toBe(404);
  expect((await request("GET", `/api/v1/projects/${otherProject}/memory`)).status).toBe(404);
  expect((await request("POST", `/api/v1/projects/${otherProject}/memory`, { content: "segredo" })).status).toBe(404);

  // Validação estrita de entrada.
  expect((await request("GET", "/api/v1/projects/nao-uuid")).status).toBe(400);
  expect((await request("GET", "/api/v1/projects?includeArchived=talvez")).status).toBe(400);
  expect((await request("GET", "/api/v1/projects?extra=1")).status).toBe(400);
  expect((await request("POST", "/api/v1/projects", { name: "X", personal: true })).status).toBe(400);
  expect((await request("POST", "/api/v1/projects", { name: "   " })).status).toBe(400);
  expect((await request("POST", "/api/v1/projects", { name: "X", description: "a".repeat(501) })).status).toBe(400);
  expect((await request("POST", "/api/v1/projects", { name: "X", context: "a".repeat(32_001) })).status).toBe(400);
  expect((await request("POST", "/api/v1/projects", { name: "X", repos: ["invalido"] })).status).toBe(400);
  expect((await request("PATCH", `/api/v1/projects/${personalId}`, {})).status).toBe(400);
  expect((await request("POST", `/api/v1/projects/${personalId}/memory`, { content: "   " })).status).toBe(400);
});

test("CRUD de projetos, ordenação com Pessoal sempre por último, paginação e nome duplicado 409", async () => {
  const keyZebra = crypto.randomUUID();
  const bodyZebra = {
    name: "Zebra",
    description: "Último alfabeticamente, mas antes de Pessoal",
    context: "Regras do projeto Zebra",
    botIds: [botA],
    repos: ["Org/Zebra-App"],
  };
  const createdZebraRes = await request("POST", "/api/v1/projects", bodyZebra, keyZebra);
  expect(createdZebraRes.status).toBe(201);
  const zebra = decodeBotProject(await createdZebraRes.json());
  expect(zebra).toMatchObject({
    name: "Zebra",
    description: "Último alfabeticamente, mas antes de Pessoal",
    context: "Regras do projeto Zebra",
    personal: false,
    botIds: [botA],
  });
  expect(zebra.repos.map((r) => r.repo)).toEqual(["org/zebra-app"]);

  // Idempotência: repetir com mesma chave e corpo devolve o mesmo objeto; corpo diferente dá 409.
  const replay = await request("POST", "/api/v1/projects", bodyZebra, keyZebra);
  expect(replay.status).toBe(201);
  expect(await replay.json()).toEqual(zebra);
  expect((await request("POST", "/api/v1/projects", { name: "Outro" }, keyZebra)).status).toBe(409);

  // Nome duplicado com outra chave dá 409.
  expect((await request("POST", "/api/v1/projects", { name: "Zebra" })).status).toBe(409);

  const alfaRes = await request("POST", "/api/v1/projects", { name: "alfa" });
  expect(alfaRes.status).toBe(201);
  const alfa = decodeBotProject(await alfaRes.json());

  // Lista ordenada A→Z com Pessoal sempre por último (mesmo depois de Zebra).
  const listAll = decodeBotProjectList(await (await request("GET", "/api/v1/projects")).json());
  expect(listAll.items.map((p) => p.name)).toEqual(["alfa", "Zebra", "Pessoal"]);
  expect(listAll.items.at(-1)?.personal).toBe(true);
  expect(listAll.nextCursor).toBeNull();

  // Paginação por cursor e vínculo ao filtro includeArchived.
  const page1 = decodeBotProjectList(await (await request("GET", "/api/v1/projects?limit=2")).json());
  expect(page1.items.map((p) => p.name)).toEqual(["alfa", "Zebra"]);
  expect(page1.nextCursor).not.toBeNull();
  expect((await request("GET", `/api/v1/projects?includeArchived=true&after=${page1.nextCursor}`)).status).toBe(400);
  const page2 = decodeBotProjectList(await (await request("GET", `/api/v1/projects?after=${page1.nextCursor}`)).json());
  expect(page2.items.map((p) => p.name)).toEqual(["Pessoal"]);
  expect(page2.nextCursor).toBeNull();

  // Edição e conflito de nome no PATCH.
  expect((await request("PATCH", `/api/v1/projects/${alfa.id}`, { name: "Zebra" })).status).toBe(409);
  const patchedRes = await request("PATCH", `/api/v1/projects/${alfa.id}`, {
    name: "Alfa Atualizado",
    description: "Nova descrição",
    context: "Novo contexto",
  });
  expect(patchedRes.status).toBe(200);
  const patched = decodeBotProject(await patchedRes.json());
  expect(patched).toMatchObject({
    id: alfa.id,
    name: "Alfa Atualizado",
    description: "Nova descrição",
    context: "Novo contexto",
  });

  // Arquivar e desarquivar.
  const archivedRes = await request("POST", `/api/v1/projects/${alfa.id}/archive`);
  expect(archivedRes.status).toBe(200);
  const archived = decodeBotProject(await archivedRes.json());
  expect(archived.archivedAt).toBeDefined();

  const activeOnly = decodeBotProjectList(await (await request("GET", "/api/v1/projects")).json());
  expect(activeOnly.items.map((p) => p.id)).not.toContain(alfa.id);

  const withArchived = decodeBotProjectList(
    await (await request("GET", "/api/v1/projects?includeArchived=true")).json(),
  );
  expect(withArchived.items.map((p) => p.id)).toContain(alfa.id);
  expect(withArchived.items.at(-1)?.personal).toBe(true);

  const unarchivedRes = await request("POST", `/api/v1/projects/${alfa.id}/unarchive`);
  expect(unarchivedRes.status).toBe(200);
  const unarchived = decodeBotProject(await unarchivedRes.json());
  expect(unarchived.archivedAt).toBeUndefined();
});

test("proteção do projeto Pessoal contra arquivamento, renomeação e remoção como único projeto", async () => {
  expect((await request("POST", `/api/v1/projects/${personalId}/archive`)).status).toBe(403);
  expect((await request("PATCH", `/api/v1/projects/${personalId}`, { name: "Renomeado" })).status).toBe(403);

  // Editar descrição e contexto do Pessoal continua permitido.
  const updatedPersonal = await request("PATCH", `/api/v1/projects/${personalId}`, {
    description: "Contexto pessoal",
    context: "Preferências pessoais",
  });
  expect(updatedPersonal.status).toBe(200);
  expect(decodeBotProject(await updatedPersonal.json())).toMatchObject({
    id: personalId,
    personal: true,
    name: "Pessoal",
    description: "Contexto pessoal",
    context: "Preferências pessoais",
  });

  // botB só está em Pessoal: tentar remover de Pessoal deve retornar 403.
  expect((await request("DELETE", `/api/v1/projects/${personalId}/bots/${botB}`)).status).toBe(403);
});

test("desvínculo lógico preserva histórico, bloqueia todos os acessos e revincular restaura", async () => {
  const projRes = await request("POST", "/api/v1/projects", {
    name: "Revogação",
    repos: ["org/seguro"],
  });
  expect(projRes.status).toBe(201);
  const proj = decodeBotProject(await projRes.json());

  // Vincular botB ao projeto (201), duplicata dá 409.
  const linkKey = crypto.randomUUID();
  const linkRes = await request("POST", `/api/v1/projects/${proj.id}/bots`, { botId: botB }, linkKey);
  expect(linkRes.status).toBe(201);
  expect(decodeBotProjectBotLink(await linkRes.json())).toEqual({ projectId: proj.id, botId: botB });
  expect((await request("POST", `/api/v1/projects/${proj.id}/bots`, { botId: botB }, linkKey)).status).toBe(201);
  expect((await request("POST", `/api/v1/projects/${proj.id}/bots`, { botId: botB })).status).toBe(409);

  // Habilita leitura git, cria segredo concedido ao projeto, memória do projeto, DM com mensagem, sessão e turnos.
  await client.query("INSERT INTO bot_git_permission (workspace_id, bot_id, git_read) VALUES ($1, $2, true)", [
    workspaceId,
    botB,
  ]);
  const secretId = crypto.randomUUID();
  await client.query(
    `INSERT INTO vault_secret (id, workspace_id, name, type, ciphertext, purpose)
     VALUES ($1, $2, 'PROJ_KEY', 'api_key', 'cipher', 'environment')`,
    [secretId, workspaceId],
  );
  await client.query(
    `INSERT INTO vault_grant (workspace_id, secret_id, purpose, project_id)
     VALUES ($1, $2, 'environment', $3)`,
    [workspaceId, secretId, proj.id],
  );

  const memory = new MemoryStore(client);
  const memScope = { workspaceId, botId: botB, projectId: proj.id };
  await memory.index(memScope, { kind: "fact", content: "fato secreto do projeto revogacao", external: false });
  expect((await memory.search(memScope, "revogacao")).length).toBe(1);

  const dm = await openBotDm(client, workspaceId, botB, proj.id);
  expect(dm.ok).toBe(true);
  if (!dm.ok) throw new Error("dm");
  const convId = dm.conversationId;
  const msgRunningId = crypto.randomUUID();
  const msgQueuedId = crypto.randomUUID();
  await client.query(
    `INSERT INTO message (id, workspace_id, conversation_id, role, text)
     VALUES ($1, $2, $3, 'owner', 'Mensagem preservada 1'), ($4, $2, $3, 'owner', 'Mensagem preservada 2')`,
    [msgRunningId, workspaceId, convId, msgQueuedId],
  );

  const session = await resolveSession(
    client,
    { workspaceId, botId: botB, projectId: proj.id, conversationId: convId },
    "claude",
  );
  const runRunning = crypto.randomUUID();
  const runQueued = crypto.randomUUID();
  await client.query(
    `INSERT INTO bot_turn (workspace_id, bot_id, project_id, conversation_id, run_id, message_id, slot, session_id, state)
     VALUES ($1, $2, $3, $4, $5, $6, 0, $7, 'running'),
            ($1, $2, $3, $4, $8, $9, 0, $7, 'queued')`,
    [workspaceId, botB, proj.id, convId, runRunning, msgRunningId, session.sessionId, runQueued, msgQueuedId],
  );

  const gateway = createToolGateway({ sql: client });
  const resolver = vaultResolver(client, async () => "valor-secreto", new CredentialStore());

  // Antes de desvincular: git, Vault e gateway funcionam.
  expect(
    await authorizedProjectRepo(client, {
      workspaceId,
      projectId: proj.id,
      botId: botB,
      repo: "org/seguro",
      access: "read",
    }),
  ).toBeDefined();
  expect(
    await resolver.resolveForInjection(
      { kind: "bot_run", botId: botB, runId: runRunning, sessionId: session.sessionId },
      secretId,
      "environment",
    ),
  ).toMatchObject({ value: "valor-secreto" });

  // Remove botB de Pessoal enquanto ainda está no projeto Revogação (permitido pois não é o único).
  expect((await request("DELETE", `/api/v1/projects/${personalId}/bots/${botB}`)).status).toBe(204);

  // Agora Revogação é o único projeto de botB. Ao desvincular:
  // 1) interrompe turnos ativos/enfileirados sem apagar; 2) revoga todos os acessos; 3) restaura vínculo em Pessoal.
  interruptedRuns.length = 0;
  const unlinkKey = crypto.randomUUID();
  expect((await request("DELETE", `/api/v1/projects/${proj.id}/bots/${botB}`, undefined, unlinkKey)).status).toBe(204);
  expect((await request("DELETE", `/api/v1/projects/${proj.id}/bots/${botB}`, undefined, unlinkKey)).status).toBe(204);
  expect(new Set(interruptedRuns)).toEqual(new Set([runRunning, runQueued]));

  // Histórico preservado: conversa, mensagens e turnos continuam no banco; turno queued foi marcado interrupted.
  expect(await client.query("SELECT id FROM conversation WHERE id = $1", [convId])).toHaveLength(1);
  expect(await client.query("SELECT id FROM message WHERE conversation_id = $1 ORDER BY id", [convId])).toHaveLength(2);
  const [queuedRow] = await client.query<{ state: string }>("SELECT state FROM bot_turn WHERE run_id = $1", [
    runQueued,
  ]);
  expect(queuedRow?.state).toBe("interrupted");

  // Listagem de bots do projeto não inclui o bot removido.
  const projAfterUnlink = decodeBotProject(await (await request("GET", `/api/v1/projects/${proj.id}`)).json());
  expect(projAfterUnlink.botIds).not.toContain(botB);

  // Todos os caminhos de acesso recusam após desvínculo:
  // 1) Git (repositório e escopo ativo do proxy)
  expect(
    await authorizedProjectRepo(client, {
      workspaceId,
      projectId: proj.id,
      botId: botB,
      repo: "org/seguro",
      access: "read",
    }),
  ).toBeUndefined();
  expect(await activeScope(client, { botId: botB, runId: runRunning, sessionId: session.sessionId })).toBeUndefined();
  // Handoff para bot desvinculado do projeto é recusado
  const handoffDenied = await client.transaction((tx) =>
    persistCaseHandoff(tx, {
      workspaceId,
      deviceId: crypto.randomUUID(),
      request: {
        botId: botB,
        projectId: proj.id,
        sourceThreadId: "thread-teste",
        clientMessageId: crypto.randomUUID(),
        summary: { objective: "Investigar", done: "", remaining: "" },
        files: [],
      },
    }),
  );
  expect(handoffDenied).toEqual({ ok: false, reason: "bot_not_in_project" });
  // 2) Nova sessão
  await expect(
    resolveSession(client, { workspaceId, botId: botB, projectId: proj.id, conversationId: convId }, "claude"),
  ).rejects.toThrow(SessionError);
  // 3) Fila de turnos
  expect(
    await enqueue(
      client,
      {
        workspaceId,
        botId: botB,
        projectId: proj.id,
        conversationId: convId,
        runId: crypto.randomUUID(),
        messageId: crypto.randomUUID(),
        text: "oi",
        brain: { kind: "claude", model: "test" },
        instructions: "inst",
      },
      2,
      () => false,
    ),
  ).toEqual({ error: "bot_not_in_project" });
  // 4) Abrir DM
  expect(await openBotDm(client, workspaceId, botB, proj.id)).toEqual({ ok: false, reason: "bot_not_in_project" });
  // 5) Gateway de ferramentas
  const gwDenied = await gateway.evaluate({
    botId: botB,
    runId: runRunning,
    sessionId: session.sessionId,
    callId: "call-revoked",
    name: "memory.search",
    args: { query: "revogacao" },
  });
  expect(gwDenied.status).toBe("denied");
  if (gwDenied.status === "denied") expect(gwDenied.reason).toBe("bot_not_in_project");
  // 6) Vault por projeto
  expect(
    await resolver.resolveForInjection(
      { kind: "bot_run", botId: botB, runId: runRunning, sessionId: session.sessionId },
      secretId,
      "environment",
    ),
  ).toBeNull();
  // 7) Memória do projeto
  expect(await memory.search(memScope, "revogacao")).toEqual([]);
  await expect(memory.index(memScope, { kind: "fact", content: "bloqueado", external: false })).rejects.toThrow(
    "bot_not_in_project",
  );

  // botB permanece automaticamente vinculado ao projeto Pessoal (removed_at limpo).
  const personalAfter = decodeBotProject(await (await request("GET", `/api/v1/projects/${personalId}`)).json());
  expect(personalAfter.botIds).toContain(botB);

  // Revincular limpa removed_at e restaura acesso e histórico intacto.
  expect((await request("POST", `/api/v1/projects/${proj.id}/bots`, { botId: botB })).status).toBe(201);
  const projRestored = decodeBotProject(await (await request("GET", `/api/v1/projects/${proj.id}`)).json());
  expect(projRestored.botIds).toContain(botB);
  const dmRestored = await openBotDm(client, workspaceId, botB, proj.id);
  expect(dmRestored).toEqual({ ok: true, conversationId: convId, projectId: proj.id, created: false });
  expect(
    await authorizedProjectRepo(client, {
      workspaceId,
      projectId: proj.id,
      botId: botB,
      repo: "org/seguro",
      access: "read",
    }),
  ).toBeDefined();
  expect((await memory.search(memScope, "revogacao")).length).toBe(1);
  expect(
    await resolver.resolveForInjection(
      { kind: "bot_run", botId: botB, runId: runRunning, sessionId: session.sessionId },
      secretId,
      "environment",
    ),
  ).toMatchObject({ value: "valor-secreto" });
});

test("memória compartilhada do projeto: criar sem embedding, listar com cursor, apagar e isolar", async () => {
  const projARes = await request("POST", "/api/v1/projects", { name: "Memória A" });
  const projBRes = await request("POST", "/api/v1/projects", { name: "Memória B" });
  const projA = decodeBotProject(await projARes.json());
  const projB = decodeBotProject(await projBRes.json());

  const createKey = crypto.randomUUID();
  const m1Res = await request(
    "POST",
    `/api/v1/projects/${projA.id}/memory`,
    { content: "Fato 1 do projeto A" },
    createKey,
  );
  expect(m1Res.status).toBe(201);
  const m1 = decodeProjectMemoryItem(await m1Res.json());
  expect(m1).toMatchObject({
    projectId: projA.id,
    content: "Fato 1 do projeto A",
    external: false,
    pending: true,
  });
  expect(m1.authorBotId).toBeUndefined();
  expect(
    await (
      await request("POST", `/api/v1/projects/${projA.id}/memory`, { content: "Fato 1 do projeto A" }, createKey)
    ).json(),
  ).toEqual(m1);

  const m2Res = await request("POST", `/api/v1/projects/${projA.id}/memory`, { content: "Fato 2 do projeto A" });
  expect(m2Res.status).toBe(201);
  const m2 = decodeProjectMemoryItem(await m2Res.json());

  // Paginação por cursor na memória do projeto A; cursor não vale no projeto B.
  const page1 = decodeProjectMemoryList(
    await (await request("GET", `/api/v1/projects/${projA.id}/memory?limit=1`)).json(),
  );
  expect(page1.items).toHaveLength(1);
  expect(page1.nextCursor).not.toBeNull();
  expect((await request("GET", `/api/v1/projects/${projB.id}/memory?after=${page1.nextCursor}`)).status).toBe(400);

  const page2 = decodeProjectMemoryList(
    await (await request("GET", `/api/v1/projects/${projA.id}/memory?after=${page1.nextCursor}`)).json(),
  );
  expect(page2.items).toHaveLength(1);
  expect(page2.nextCursor).toBeNull();
  expect(new Set([page1.items[0]?.id, page2.items[0]?.id])).toEqual(new Set([m1.id, m2.id]));

  // Projeto B não enxerga nem apaga memória de A.
  const listB = decodeProjectMemoryList(await (await request("GET", `/api/v1/projects/${projB.id}/memory`)).json());
  expect(listB.items).toEqual([]);
  expect((await request("DELETE", `/api/v1/projects/${projB.id}/memory/${m1.id}`)).status).toBe(404);

  // Apagar memória no projeto A com idempotência.
  const delKey = crypto.randomUUID();
  expect((await request("DELETE", `/api/v1/projects/${projA.id}/memory/${m1.id}`, undefined, delKey)).status).toBe(204);
  expect((await request("DELETE", `/api/v1/projects/${projA.id}/memory/${m1.id}`, undefined, delKey)).status).toBe(204);
  expect((await request("DELETE", `/api/v1/projects/${projA.id}/memory/${m1.id}`)).status).toBe(404);
});

test("auditoria encadeada e falha fechada quando auditoria falha", async () => {
  const actions = (
    await client.query<{ action: string }>(
      "SELECT action FROM audit_log WHERE workspace_id = $1 AND purpose = 'project' ORDER BY seq",
      [workspaceId],
    )
  ).map((r) => r.action);
  for (const expected of [
    "project.created",
    "project.updated",
    "project.archived",
    "project.unarchived",
    "project.bot.added",
    "project.bot.removed",
    "project.bot.turn_interrupted",
    "project.memory.created",
    "project.memory.deleted",
  ]) {
    expect(actions).toContain(expected);
  }
  expect((await verifyAuditChain(client, workspaceId)).ok).toBe(true);

  const key = crypto.randomUUID();
  await client.exec("ALTER TABLE audit_log ADD CONSTRAINT force_project_audit_fail CHECK (false) NOT VALID");
  try {
    expect((await request("POST", "/api/v1/projects", { name: "Falha Fechada" }, key)).status).toBe(503);
    expect(await client.query("SELECT id FROM project WHERE name = 'Falha Fechada'")).toEqual([]);
    expect(await client.query("SELECT key FROM idempotency_key WHERE key = $1", [key])).toEqual([]);
  } finally {
    await client.exec("ALTER TABLE audit_log DROP CONSTRAINT force_project_audit_fail");
  }
});
