import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { type BotSearchHit, decodeBotSearchResult } from "../../../../packages/contracts/src/bots/search.ts";
import type { SqlClient } from "../db/client.ts";
import { login, makeDeviceApp, ORIGIN, pairDevice, setupDatabase, type TestApp } from "../testing/devices.ts";
import { balance, likePattern, SEARCH_STATEMENT_TIMEOUT_MS, search } from "./store.ts";

let client: SqlClient, app: TestApp, token: string;

interface Seed {
  workspaceId: string;
  projectId: string;
  botId: string;
  conversationId: string;
  columnId: string;
}
let mine: Seed, other: Seed;

async function seedWorkspace(workspaceId: string, projectId: string, prefix: string): Promise<Seed> {
  const botId = crypto.randomUUID(),
    conversationId = crypto.randomUUID(),
    columnId = crypto.randomUUID();
  await client.query(
    `INSERT INTO bot(workspace_id,id,name,description,face,brain) VALUES($1,$2,$3,'Cuida do faturamento','{"color":"blue","accessory":"none"}','{"kind":"claude","model":"test"}')`,
    [workspaceId, botId, `${prefix} Faturista`],
  );
  await client.query("INSERT INTO bot_project(workspace_id,bot_id,project_id) VALUES($1,$2,$3)", [
    workspaceId,
    botId,
    projectId,
  ]);
  await client.query("INSERT INTO conversation(workspace_id,bot_id,project_id,id) VALUES($1,$2,$3,$4)", [
    workspaceId,
    botId,
    projectId,
    conversationId,
  ]);
  await client.query(
    "INSERT INTO board_column(workspace_id,project_id,id,slug,name,position) VALUES($1,$2,$3,'todo','A fazer',0)",
    [workspaceId, projectId, columnId],
  );
  return { workspaceId, projectId, botId, conversationId, columnId };
}

async function addMessage(seed: Seed, text: string, role: "owner" | "bot" | "tool" = "owner") {
  const id = crypto.randomUUID();
  await client.query("INSERT INTO message(workspace_id,conversation_id,id,role,text) VALUES($1,$2,$3,$4,$5)", [
    seed.workspaceId,
    seed.conversationId,
    id,
    role,
    text,
  ]);
  return id;
}
async function addTask(seed: Seed, title: string, description = "") {
  const id = crypto.randomUUID();
  await client.query(
    "INSERT INTO board_task(workspace_id,project_id,column_id,id,title,description,assigned_bot_id,conversation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
    [seed.workspaceId, seed.projectId, seed.columnId, id, title, description, seed.botId, seed.conversationId],
  );
  return id;
}
async function addRoutine(seed: Seed, name: string, prompt = "Resumo diário") {
  const id = crypto.randomUUID();
  await client.query(
    `INSERT INTO routine(id,workspace_id,bot_id,project_id,conversation_id,name,prompt,trigger_kind,trigger_config)
     VALUES($1,$2,$3,$4,$5,$6,$7,'webhook','{"secretHash":"segredo-faturas-interno"}')`,
    [id, seed.workspaceId, seed.botId, seed.projectId, seed.conversationId, name, prompt],
  );
  return id;
}

beforeAll(async () => {
  ({ client } = await setupDatabase());
  ({ app } = makeDeviceApp(client));
  ({ token } = await pairDevice(app, await login(app)));
  const [p] = await client.query<{ id: string; workspace_id: string }>(
    "SELECT id,workspace_id FROM project WHERE personal",
  );
  if (!p) throw new Error("projeto");
  mine = await seedWorkspace(p.workspace_id, p.id, "Meu");
  const [w] = await client.query<{ id: string }>("INSERT INTO workspace(name) VALUES('Outro') RETURNING id");
  if (!w) throw new Error("workspace");
  const [op] = await client.query<{ id: string }>(
    "INSERT INTO project(workspace_id,name,personal) VALUES($1,'Faturas alheias',true) RETURNING id",
    [w.id],
  );
  if (!op) throw new Error("projeto alheio");
  other = await seedWorkspace(w.id, op.id, "Alheio");
}, 60000);

beforeEach(async () => {
  await client.exec(`DELETE FROM routine; DELETE FROM board_task; DELETE FROM message; DELETE FROM vault_secret;
    UPDATE bot_project SET removed_at=NULL; UPDATE project SET archived_at=NULL WHERE NOT personal;
    DELETE FROM project WHERE NOT personal;`);
});
afterAll(async () => client.close());

function get(query: string, init: { bearer?: string | null } = {}) {
  const headers: Record<string, string> = { origin: ORIGIN };
  const bearer = init.bearer === undefined ? token : init.bearer;
  if (bearer !== null) headers.authorization = `Bearer ${bearer}`;
  return app.request(`/api/v1/search${query}`, { headers });
}
async function find(query: string) {
  const res = await get(query);
  expect(res.status).toBe(200);
  return decodeBotSearchResult(await res.json()).items;
}
const ids = (items: readonly BotSearchHit[]) => items.map((item) => item.id);

test("sem autenticação ou com token inválido: 401", async () => {
  expect((await get("?q=fatura", { bearer: null })).status).toBe(401);
  expect((await get("?q=fatura", { bearer: "tokeninvalido" })).status).toBe(401);
  // A autenticação vem antes da validação da consulta.
  expect((await get("?q=", { bearer: null })).status).toBe(401);
});

test("q vazio, só espaços, com 121+ caracteres, kinds e limit inválidos: 400", async () => {
  const bad = [
    "",
    "?q=",
    "?q=%20%20%20",
    `?q=${"a".repeat(121)}`,
    `?q=${"a".repeat(200)}`,
    "?q=a&kinds=bots,vault",
    "?q=a&kinds=",
    "?q=a&kinds=audit",
    "?q=a&limit=0",
    "?q=a&limit=51",
    "?q=a&limit=abc",
    "?q=a&limit=-1",
    "?q=a&q=b",
    "?q=a&extra=1",
    "?q=a%00b",
  ];
  for (const query of bad) {
    const res = await get(query);
    expect({ query, status: res.status }).toEqual({ query, status: 400 });
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("invalid_input");
  }
  expect((await get(`?q=${"a".repeat(120)}`)).status).toBe(200);
  expect((await get(`?q=%20${"a".repeat(120)}%20`)).status).toBe(200);
});

test("encontra bots, projetos, rotinas, tarefas e mensagens só do próprio workspace", async () => {
  const [project] = await client.query<{ id: string }>(
    "INSERT INTO project(workspace_id,name,description) VALUES($1,'Fatura mensal','Projeto de faturas') RETURNING id",
    [mine.workspaceId],
  );
  const routine = await addRoutine(mine, "Fechar fatura");
  const task = await addTask(mine, "Conferir fatura de março", "Detalhes");
  const message = await addMessage(mine, "Pode me mandar a fatura de março até sexta?");
  await addRoutine(other, "Fechar fatura alheia");
  await addTask(other, "Conferir fatura alheia");
  await addMessage(other, "Fatura do outro workspace");

  const items = await find("?q=fatur");
  expect(items.map((item) => item.kind)).toEqual(["bots", "projects", "routines", "tasks", "messages"]);
  expect(ids(items)).toEqual([mine.botId, String(project?.id), routine, task, message]);
  for (const id of [other.botId, other.projectId, other.conversationId]) {
    expect(JSON.stringify(items)).not.toContain(id);
  }
  const hit = items.find((item) => item.kind === "messages");
  expect(hit).toMatchObject({ botId: mine.botId, projectId: mine.projectId, conversationId: mine.conversationId });
  expect(hit?.snippet).toBe("Pode me mandar a fatura de março até sexta?");
  expect(items.find((item) => item.kind === "routines")).toMatchObject({
    botId: mine.botId,
    projectId: mine.projectId,
  });
  expect(items.find((item) => item.kind === "tasks")?.subtitle).toBeTruthy();
  // `trigger_config` nunca sai.
  expect(JSON.stringify(items)).not.toContain("segredo-faturas-interno");

  // Filtro por categoria.
  const onlyMessages = await find("?q=fatur&kinds=messages");
  expect(ids(onlyMessages)).toEqual([message]);
  const twoKinds = await find("?q=fatur&kinds=tasks,%20bots");
  expect(twoKinds.map((item) => item.kind)).toEqual(["bots", "tasks"]);
});

test("trecho em texto puro, curto e ao redor do termo; tarefa sem trecho quando o título casa", async () => {
  const long = `${"inicio ".repeat(40)}<b>agulha</b> no palheiro ${"fim ".repeat(60)}`;
  await addMessage(mine, long, "bot");
  await addTask(mine, "Agulha no título", "agulha na descrição");
  const task = await addTask(mine, "Outra tarefa", `${"x".repeat(300)} agulha`);
  const items = await find("?q=agulha");
  const message = items.find((item) => item.kind === "messages");
  expect(message?.snippet?.startsWith("…")).toBe(true);
  expect(message?.snippet?.endsWith("…")).toBe(true);
  expect(message?.snippet).toContain("<b>agulha</b>");
  expect((message?.snippet?.length ?? 0) <= 162).toBe(true);
  const tasks = items.filter((item) => item.kind === "tasks");
  expect(tasks.find((item) => item.title === "Agulha no título")?.snippet).toBeUndefined();
  expect(tasks.find((item) => item.id === task)?.snippet).toMatch(/^…x+ agulha$/);
});

test("no máximo 10 por categoria e 50 no total; limit padrão 20 distribuído entre as categorias", async () => {
  for (let i = 0; i < 15; i++) {
    await client.query("INSERT INTO project(workspace_id,name) VALUES($1,$2)", [mine.workspaceId, `Lote ${i}`]);
    await addRoutine(mine, `Lote rotina ${i}`);
    await addTask(mine, `Lote tarefa ${i}`);
    await addMessage(mine, `Lote mensagem ${i}`);
  }
  await client.query("UPDATE bot SET name='Lote bot' WHERE id=$1", [mine.botId]);
  try {
    const all = await find("?q=lote&limit=50");
    const count = (kind: string, list: readonly BotSearchHit[]) => list.filter((item) => item.kind === kind).length;
    expect(all).toHaveLength(41);
    for (const kind of ["projects", "routines", "tasks", "messages"]) expect(count(kind, all)).toBe(10);
    expect(count("bots", all)).toBe(1);

    const byDefault = await find("?q=lote");
    expect(byDefault).toHaveLength(20);
    expect(count("bots", byDefault)).toBe(1);
    for (const kind of ["projects", "routines", "tasks", "messages"]) {
      expect(count(kind, byDefault)).toBeGreaterThanOrEqual(4);
      expect(count(kind, byDefault)).toBeLessThanOrEqual(5);
    }
    expect(await find("?q=lote&limit=3")).toHaveLength(3);
    expect(await find("?q=lote&kinds=messages&limit=50")).toHaveLength(10);
  } finally {
    await client.query("UPDATE bot SET name='Meu Faturista' WHERE id=$1", [mine.botId]);
  }
});

test("balance: rodadas por categoria, agrupado e no limite", () => {
  const hit = (kind: BotSearchHit["kind"], n: number): BotSearchHit => ({
    kind,
    id: crypto.randomUUID(),
    title: `${kind} ${n}`,
  });
  const groups = new Map<BotSearchHit["kind"], BotSearchHit[]>([
    ["bots", [hit("bots", 0)]],
    ["messages", Array.from({ length: 10 }, (_, i) => hit("messages", i))],
  ]);
  const result = balance(groups, 5);
  expect(result.map((item) => item.kind)).toEqual(["bots", "messages", "messages", "messages", "messages"]);
  expect(balance(groups, 50)).toHaveLength(11);
});

test("% e _ são literais na busca", async () => {
  await addMessage(mine, "Desconto de 100% aplicado");
  await addMessage(mine, "Desconto de 1000 aplicado");
  await addMessage(mine, "arquivo nome_final.txt");
  await addMessage(mine, "arquivo nomeXfinal.txt");
  await addMessage(mine, "caminho C:\\dados\\x");
  const percent = await find(`?q=${encodeURIComponent("100%")}&kinds=messages`);
  expect(percent.map((item) => item.snippet)).toEqual(["Desconto de 100% aplicado"]);
  const underscore = await find(`?q=${encodeURIComponent("nome_final")}&kinds=messages`);
  expect(underscore.map((item) => item.snippet)).toEqual(["arquivo nome_final.txt"]);
  const backslash = await find(`?q=${encodeURIComponent("C:\\dados")}&kinds=messages`);
  expect(backslash).toHaveLength(1);
  expect(await find(`?q=${encodeURIComponent("%")}&kinds=messages`)).toHaveLength(1);
  expect(likePattern("a%b_c\\d")).toBe("%a\\%b\\_c\\\\d%");
});

test("nenhum dado do Vault aparece, mesmo com o nome do segredo contendo o termo", async () => {
  await client.query(
    "INSERT INTO vault_secret(id,workspace_id,name,type,ciphertext) VALUES($1,$2,'CHAVE_FATURAMENTO_API','api_key','cifra-sintetica-faturamento')",
    [crypto.randomUUID(), mine.workspaceId],
  );
  for (const q of ["CHAVE_FATURAMENTO", "cifra-sintetica", "faturamento"]) {
    const res = await get(`?q=${encodeURIComponent(q)}&limit=50`);
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain("CHAVE_FATURAMENTO_API");
    expect(raw).not.toContain("cifra-sintetica");
  }
  expect((await get("?q=x&kinds=vault")).status).toBe(400);
});

test("mensagens de ferramenta, vínculo removido e projeto arquivado não vazam", async () => {
  await addMessage(mine, "segredo-de-ferramenta resultado", "tool");
  expect(await find("?q=segredo-de-ferramenta")).toEqual([]);

  const [project] = await client.query<{ id: string }>(
    "INSERT INTO project(workspace_id,name) VALUES($1,'Projeto antigo') RETURNING id",
    [mine.workspaceId],
  );
  if (!project) throw new Error("projeto");
  const scoped = await seedScoped(project.id);
  const message = await addMessage(scoped, "Combinado: entrega na quinta");
  const routine = await addRoutine(scoped, "Entrega semanal");
  const task = await addTask(scoped, "Entrega do relatório");
  expect(ids(await find("?q=entrega"))).toEqual(expect.arrayContaining([message, routine, task]));

  await client.query("UPDATE bot_project SET removed_at=now() WHERE workspace_id=$1 AND project_id=$2", [
    mine.workspaceId,
    project.id,
  ]);
  const afterRemoval = await find("?q=entrega");
  expect(ids(afterRemoval)).not.toContain(message);
  expect(ids(afterRemoval)).not.toContain(routine);
  // A tarefa segue no quadro, mas sem o bot e a conversa do vínculo removido.
  const orphan = afterRemoval.find((item) => item.id === task);
  expect(orphan?.botId).toBeUndefined();
  expect(orphan?.conversationId).toBeUndefined();

  await client.query("UPDATE bot_project SET removed_at=NULL WHERE project_id=$1", [project.id]);
  await client.query("UPDATE project SET archived_at=now() WHERE id=$1", [project.id]);
  const archived = await find("?q=entrega");
  expect(archived).toEqual([]);
  expect(await find("?q=antigo&kinds=projects")).toEqual([]);
});

async function seedScoped(projectId: string): Promise<Seed> {
  const conversationId = crypto.randomUUID(),
    columnId = crypto.randomUUID();
  await client.query("INSERT INTO bot_project(workspace_id,bot_id,project_id) VALUES($1,$2,$3)", [
    mine.workspaceId,
    mine.botId,
    projectId,
  ]);
  await client.query("INSERT INTO conversation(workspace_id,bot_id,project_id,id) VALUES($1,$2,$3,$4)", [
    mine.workspaceId,
    mine.botId,
    projectId,
    conversationId,
  ]);
  await client.query(
    "INSERT INTO board_column(workspace_id,project_id,id,slug,name,position) VALUES($1,$2,$3,'todo','A fazer',0)",
    [mine.workspaceId, projectId, columnId],
  );
  return { workspaceId: mine.workspaceId, projectId, botId: mine.botId, conversationId, columnId };
}

test("transação só de leitura com statement_timeout local e consultas parametrizadas", async () => {
  const seen: { text: string; params: readonly unknown[] }[] = [];
  const tx = {
    async query<T extends Record<string, unknown>>(text: string, params: readonly unknown[] = []) {
      seen.push({ text, params });
      return [] as T[];
    },
    async exec() {},
  };
  const term = "termo'; DROP TABLE bot; --";
  await search(
    { transaction: (fn) => fn(tx) },
    { workspaceId: mine.workspaceId, query: term, kinds: ["bots", "messages"], limit: 20 },
  );
  expect(seen[0]?.text).toBe("SET TRANSACTION READ ONLY");
  expect(seen[1]?.params).toEqual([String(SEARCH_STATEMENT_TIMEOUT_MS)]);
  expect(seen[1]?.text).toContain("statement_timeout");
  expect(seen).toHaveLength(4);
  for (const { text, params } of seen.slice(2)) {
    expect(text).not.toContain("termo");
    expect(params[0]).toBe(mine.workspaceId);
    expect(params[2]).toBe(10);
  }
  // A injeção chega como valor e é inofensiva no banco real.
  expect(await find(`?q=${encodeURIComponent(term)}`)).toEqual([]);
});
