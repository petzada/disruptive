// Testes obrigatórios de versões, atribuição, rotas e migração de skills (spec M4-08 §Testes obrigatórios 2; #304).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { decodeEventServerFrame } from "../../../../packages/contracts/src/bots/events.ts";
import {
  decodeBotSkill,
  decodeBotSkillList,
  decodeSkill,
  decodeSkillList,
  decodeSkillVersionDetail,
  decodeSkillVersionList,
  type Skill,
} from "../../../../packages/contracts/src/bots/skills.ts";
import { verifyAuditChain } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import { loadMigrations, migrate } from "../db/migrate.ts";
import { readEventsAfter } from "../events/log.ts";
import {
  call,
  EVIL_ORIGIN,
  login,
  makeDeviceApp,
  pairDevice,
  setupDatabase,
  type TestApp,
} from "../testing/devices.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { buildEditorPackage } from "./parse.ts";
import { createSkill, resolveBotSkills } from "./store.ts";

const CHECK_VIOLATION = "23514";

const md = (name: string, description = `Skill ${name}.`, body = "# Passos\n\n1. Fazer.") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

let sql: SqlClient, app: TestApp, token: string, ws: string, personal: string;
const projectB = crypto.randomUUID();

async function sqlState(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    const e = err as { code?: string; cause?: { code?: string } };
    return e.code ?? e.cause?.code;
  }
}

function send(method: string, path: string, body?: unknown, key: string | null = crypto.randomUUID()) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (key) headers["idempotency-key"] = key;
  if (body !== undefined) headers["content-type"] = "application/json";
  return app.request(`/api/v1${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}
const get = (path: string) => app.request(`/api/v1${path}`, { headers: { authorization: `Bearer ${token}` } });

async function create(name: string, description?: string): Promise<Skill> {
  const res = await send("POST", "/skills", { content: md(name, description) });
  expect(res.status).toBe(201);
  return decodeSkill(await res.json());
}

async function newBot(workspaceId: string, projects: readonly string[]) {
  const id = crypto.randomUUID();
  await sql.query(
    `INSERT INTO bot (workspace_id,id,name,face,brain) VALUES ($1,$2,$3,'{"color":"blue","accessory":"none"}','{"kind":"claude","model":"test"}')`,
    [workspaceId, id, `Bot-${id.slice(0, 8)}`],
  );
  for (const p of projects)
    await sql.query("INSERT INTO bot_project (workspace_id,project_id,bot_id) VALUES ($1,$2,$3)", [workspaceId, p, id]);
  return id;
}

async function lastSeq(): Promise<number> {
  const [row] = await sql.query<{ seq: number }>(
    "SELECT COALESCE(max(seq), 0)::int AS seq FROM workspace_event WHERE workspace_id = $1",
    [ws],
  );
  return row?.seq ?? 0;
}

beforeAll(async () => {
  ({ client: sql } = await setupDatabase());
  ({ app } = makeDeviceApp(sql));
  ({ token } = await pairDevice(app, await login(app)));
  const [row] = await sql.query<{ workspace_id: string; id: string }>(
    "SELECT workspace_id, id FROM project WHERE personal",
  );
  if (!row) throw new Error("Pessoal");
  ws = row.workspace_id;
  personal = row.id;
  await sql.query("INSERT INTO project (workspace_id,id,name) VALUES ($1,$2,'Projeto B')", [ws, projectB]);
}, 60_000);
afterAll(() => sql.close());

describe("migração 0025", () => {
  test("é aditiva e permite voltar à imagem anterior", async () => {
    const { client } = await createPgliteClient();
    try {
      const all = loadMigrations();
      const before = all.filter((m) => m.id !== "0025_skills");
      await migrate(client, before);
      expect(await migrate(client, all)).toEqual(["0025_skills"]);
      // Rollback de imagem: a anterior roda sem erro e ignora as tabelas novas.
      expect(await migrate(client, before)).toEqual([]);
      for (const table of ["skill", "skill_version", "skill_file", "bot_skill"])
        expect(await client.query(`SELECT * FROM ${table}`)).toEqual([]);
    } finally {
      await client.close();
    }
  }, 60_000);
});

describe("versões imutáveis (banco)", () => {
  test("publicada não muda, não recebe arquivo e não é apagada; a skill inteira some em cascata", async () => {
    const skill = await sql.transaction((tx) => createSkill(tx, ws, buildEditorPackage(md("imutavel"))));
    if (typeof skill === "string") throw new Error(skill);
    const versionId = skill.currentVersion?.id ?? "";
    expect(await sqlState(sql.query("UPDATE skill_version SET body = 'outro' WHERE id = $1", [versionId]))).toBe(
      CHECK_VIOLATION,
    );
    expect(await sqlState(sql.query("UPDATE skill_version SET state = 'staged' WHERE id = $1", [versionId]))).toBe(
      CHECK_VIOLATION,
    );
    expect(await sqlState(sql.query("UPDATE skill_version SET note = 'n' WHERE id = $1", [versionId]))).toBe(
      CHECK_VIOLATION,
    );
    expect(
      await sqlState(
        sql.query(
          "INSERT INTO skill_file (workspace_id, version_id, path, mime, content, sha256) VALUES ($1,$2,'novo.md','text/markdown',$3,$4)",
          [ws, versionId, new Uint8Array([1]), new Uint8Array(32)],
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await sqlState(
        sql.query("UPDATE skill_file SET content = $2 WHERE version_id = $1", [versionId, new Uint8Array([1])]),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(await sqlState(sql.query("DELETE FROM skill_file WHERE version_id = $1", [versionId]))).toBe(
      CHECK_VIOLATION,
    );
    expect(await sqlState(sql.query("DELETE FROM skill_version WHERE id = $1", [versionId]))).toBe(CHECK_VIOLATION);
    // Uma versão em `staged` aceita arquivos, mas caminho com `..` não passa nem direto no banco.
    expect(
      await sqlState(
        sql.query(
          `INSERT INTO skill_version (workspace_id, skill_id, number, frontmatter, body, sha256, file_count, total_bytes)
           VALUES ($1, $2, 99, '{}', 'b', $3, 1, 1)`,
          [ws, skill.id, new Uint8Array(32)],
        ),
      ),
    ).toBe(undefined);
    const [staged] = await sql.query<{ id: string }>(
      "SELECT id FROM skill_version WHERE number = 99 AND skill_id = $1",
      [skill.id],
    );
    expect(
      await sqlState(
        sql.query(
          "INSERT INTO skill_file (workspace_id, version_id, path, mime, content, sha256) VALUES ($1,$2,'../x','text/plain',$3,$4)",
          [ws, staged?.id, new Uint8Array([1]), new Uint8Array(32)],
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    await sql.query("DELETE FROM skill WHERE id = $1", [skill.id]);
    expect(await sql.query("SELECT 1 FROM skill_version WHERE skill_id = $1", [skill.id])).toEqual([]);
    expect(await sql.query("SELECT 1 FROM skill_file WHERE version_id = $1", [versionId])).toEqual([]);
  });
});

describe("rotas de skills", () => {
  test("autenticação, origem, chave de idempotência e corpo", async () => {
    expect((await call(app, "GET", "/api/v1/skills")).status).toBe(401);
    expect((await call(app, "GET", "/api/v1/skills", { bearer: token, origin: EVIL_ORIGIN })).status).toBe(403);
    expect((await send("POST", "/skills", { content: md("sem-chave") }, null)).status).toBe(400);
    expect((await send("POST", "/skills", { content: md("x"), extra: 1 })).status).toBe(400);
    expect((await send("POST", "/skills", "não é json")).status).toBe(400);
    expect((await get("/skills/nao-uuid")).status).toBe(400);
    expect((await get("/skills?limit=0")).status).toBe(400);
    expect((await get("/skills?outro=1")).status).toBe(400);
    expect((await get(`/skills/${crypto.randomUUID()}`)).status).toBe(404);
  });

  test("SKILL.md inválido responde 400 com o motivo e sem efeito", async () => {
    const cases: [string, string][] = [
      ["# sem frontmatter", "skill.no_frontmatter"],
      [md("Nome-Invalido"), "skill.invalid_name"],
      ["---\nname: sem-descricao\n---\ncorpo", "skill.invalid_description"],
      [md("sem-corpo", "d", ""), "skill.empty_body"],
    ];
    for (const [content, reason] of cases) {
      const res = await send("POST", "/skills", { content });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string; reason: string } };
      expect(body.error).toMatchObject({ code: "invalid_input", reason });
      expect(JSON.stringify(body)).not.toContain(content.slice(0, 12));
    }
    expect(await sql.query("SELECT 1 FROM skill WHERE name = 'sem-descricao'")).toEqual([]);
  });

  test("cria a versão 1 publicada, audita e emite skill.changed; nome repetido entre ativas dá 409", async () => {
    const seq = await lastSeq();
    const skill = await create("revisar-pr", "Revisa PRs.");
    expect(skill).toMatchObject({ name: "revisar-pr", description: "Revisa PRs.", sourceKind: "editor", version: 1 });
    expect(skill.currentVersion?.number).toBe(1);
    const events = (await readEventsAfter(sql, ws, seq)).map((e) => decodeEventServerFrame(e));
    expect(events.map((e) => e.type)).toEqual(["skill.changed"]);
    expect(events[0]).toMatchObject({ data: { skillId: skill.id, currentVersionId: skill.currentVersion?.id } });
    const [audit] = await sql.query<{ action: string; target: string; purpose: string }>(
      "SELECT action, target, purpose FROM audit_log WHERE workspace_id = $1 ORDER BY seq DESC LIMIT 1",
      [ws],
    );
    expect(audit).toEqual({ action: "skill.created", target: `skill:${skill.id}`, purpose: "version.1" });
    expect((await send("POST", "/skills", { content: md("revisar-pr") })).status).toBe(409);
    expect((await verifyAuditChain(sql, ws)).ok).toBe(true);
  });

  test("idempotência: mesma chave e corpo repetem a resposta; corpo diferente dá 409", async () => {
    const key = crypto.randomUUID();
    const first = await send("POST", "/skills", { content: md("idem") }, key);
    const again = await send("POST", "/skills", { content: md("idem") }, key);
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(await again.json()).toEqual(await first.json());
    expect((await send("POST", "/skills", { content: md("idem-2") }, key)).status).toBe(409);
    const rows = await sql.query("SELECT 1 FROM skill WHERE name IN ('idem', 'idem-2')");
    expect(rows).toHaveLength(1);
  });

  test("novas versões numeram em sequência, versão divergente dá 409 e voltar versão troca a atual", async () => {
    const skill = await create("versionada", "Primeira.");
    const v1 = skill.currentVersion?.id ?? "";
    expect(
      (await send("POST", `/skills/${skill.id}/versions`, { version: 9, content: md("versionada", "Segunda.") }))
        .status,
    ).toBe(409);
    const mismatch = await send("POST", `/skills/${skill.id}/versions`, { version: 1, content: md("outro-nome") });
    expect(mismatch.status).toBe(400);
    expect(((await mismatch.json()) as { error: { reason: string } }).error.reason).toBe("skill.name_mismatch");

    const res = await send("POST", `/skills/${skill.id}/versions`, {
      version: 1,
      content: md("versionada", "Segunda."),
      files: [
        { path: "scripts/limpar.sh", content: "#!/bin/sh\nrm -rf /tmp/x\n" },
        { path: "refs/guia.md", content: "# Guia" },
      ],
      note: "Adiciona guia",
    });
    expect(res.status).toBe(201);
    const v2skill = decodeSkill(await res.json());
    expect(v2skill).toMatchObject({ description: "Segunda.", version: 2, currentVersion: { number: 2 } });
    const v2 = v2skill.currentVersion?.id ?? "";

    // A versão 1 continua igual.
    const detail1 = decodeSkillVersionDetail(await (await get(`/skill-versions/${v1}`)).json());
    expect(detail1).toMatchObject({ number: 1, state: "published", description: "Primeira." });
    expect(detail1.files.map((f) => f.path)).toEqual(["SKILL.md"]);
    const detail2 = decodeSkillVersionDetail(await (await get(`/skill-versions/${v2}`)).json());
    expect(detail2.content).toBe(md("versionada", "Segunda."));
    expect(detail2.note).toBe("Adiciona guia");
    expect(detail2.files.map((f) => [f.path, f.mime])).toEqual([
      ["SKILL.md", "text/markdown"],
      ["refs/guia.md", "text/markdown"],
      ["scripts/limpar.sh", "text/plain"],
    ]);
    expect(detail2.files[2]?.text).toBe("#!/bin/sh\nrm -rf /tmp/x\n");

    // Voltar para a 1: versão otimista, versão de outra skill e inexistente.
    const other = await create("outra-skill");
    expect(
      (await send("POST", `/skills/${skill.id}/current`, { version: 2, versionId: other.currentVersion?.id })).status,
    ).toBe(404);
    expect((await send("POST", `/skills/${skill.id}/current`, { version: 1, versionId: v1 })).status).toBe(409);
    const back = await send("POST", `/skills/${skill.id}/current`, { version: 2, versionId: v1 });
    expect(back.status).toBe(200);
    expect(decodeSkill(await back.json())).toMatchObject({
      description: "Primeira.",
      version: 3,
      currentVersion: { id: v1, number: 1 },
    });

    // Nova versão depois de voltar continua a numeração (3), sem reaproveitar números.
    const v3 = await send("POST", `/skills/${skill.id}/versions`, {
      version: 3,
      content: md("versionada", "Terceira."),
    });
    expect(decodeSkill(await v3.json()).currentVersion?.number).toBe(3);

    // Lista de versões da mais nova para a mais antiga, com cursor ligado à skill.
    const page1 = decodeSkillVersionList(await (await get(`/skills/${skill.id}/versions?limit=2`)).json());
    expect(page1.items.map((v) => v.number)).toEqual([3, 2]);
    expect(page1.items[1]?.files.find((f) => f.path === "refs/guia.md")?.bytes).toBe(6);
    const cursor = page1.nextCursor ?? "";
    const page2 = decodeSkillVersionList(
      await (await get(`/skills/${skill.id}/versions?limit=2&after=${cursor}`)).json(),
    );
    expect(page2).toMatchObject({ nextCursor: null });
    expect(page2.items.map((v) => v.number)).toEqual([1]);
    expect((await get(`/skills/${other.id}/versions?after=${cursor}`)).status).toBe(400);
    expect((await verifyAuditChain(sql, ws)).ok).toBe(true);
  });

  test("arquivar esconde da lista, libera o nome e bloqueia novas versões; desarquivar com nome usado dá 409", async () => {
    const skill = await create("arquivavel");
    expect((await send("PATCH", `/skills/${skill.id}`, { version: 5, archived: true })).status).toBe(409);
    const archived = await send("PATCH", `/skills/${skill.id}`, { version: 1, archived: true });
    expect(archived.status).toBe(200);
    expect(decodeSkill(await archived.json()).archivedAt).toBeDefined();
    const list = decodeSkillList(await (await get("/skills?query=arquivavel")).json());
    expect(list.items).toEqual([]);
    const withArchived = decodeSkillList(await (await get("/skills?query=arquivavel&includeArchived=true")).json());
    expect(withArchived.items.map((s) => s.id)).toEqual([skill.id]);
    expect((await send("POST", `/skills/${skill.id}/versions`, { version: 2, content: md("arquivavel") })).status).toBe(
      409,
    );
    await create("arquivavel");
    expect((await send("PATCH", `/skills/${skill.id}`, { version: 2, archived: false })).status).toBe(409);
  });

  test("lista em ordem por nome com cursor ligado aos filtros", async () => {
    for (const name of ["cursor-c", "cursor-a", "cursor-b"]) await create(name);
    const seen: string[] = [];
    let after = "";
    for (;;) {
      const page = decodeSkillList(
        await (await get(`/skills?query=cursor-&limit=1${after ? `&after=${after}` : ""}`)).json(),
      );
      seen.push(...page.items.map((s) => s.name));
      if (!page.nextCursor) break;
      after = page.nextCursor;
      // O cursor não vale para outro filtro.
      expect((await get(`/skills?query=outra&limit=1&after=${after}`)).status).toBe(400);
    }
    expect(seen).toEqual(["cursor-a", "cursor-b", "cursor-c"]);
    expect((await get("/skills?after=%%%")).status).toBe(400);
    expect((await get(`/skills?after=${Buffer.from("x:y").toString("base64url")}`)).status).toBe(400);
  });
});

describe("skills ligadas a bots", () => {
  test("liga, fixa versão, desliga e remove; vínculo removido e outro workspace ficam isolados", async () => {
    const bot = await newBot(ws, [personal, projectB]);
    const skill = await create("ligavel", "Versão 1.");
    const v1 = skill.currentVersion?.id ?? "";
    const path = `/bots/${bot}/skills/${skill.id}`;
    expect((await send("PUT", path, { version: 1, enabled: true })).status).toBe(409);

    const seq = await lastSeq();
    const put = await send("PUT", path, { version: 0, enabled: true });
    expect(put.status).toBe(200);
    expect(decodeBotSkill(await put.json())).toMatchObject({ skillId: skill.id, enabled: true, version: 1 });
    const events = (await readEventsAfter(sql, ws, seq)).map((e) => decodeEventServerFrame(e));
    expect(events.map((e) => e.type)).toEqual(["bot.changed"]);

    // Segue a versão atual até ser fixada.
    await send("POST", `/skills/${skill.id}/versions`, { version: 1, content: md("ligavel", "Versão 2.") });
    let resolved = await resolveBotSkills(sql, { workspaceId: ws, botId: bot, projectId: personal });
    expect(resolved.map((r) => [r.name, r.versionNumber, r.description])).toEqual([["ligavel", 2, "Versão 2."]]);

    const pinned = await send("PUT", path, { version: 1, enabled: true, pinnedVersionId: v1 });
    expect(decodeBotSkill(await pinned.json())).toMatchObject({ pinnedVersion: { id: v1, number: 1 }, version: 2 });
    await send("POST", `/skills/${skill.id}/versions`, { version: 2, content: md("ligavel", "Versão 3.") });
    resolved = await resolveBotSkills(sql, { workspaceId: ws, botId: bot, projectId: personal });
    expect(resolved.map((r) => [r.versionNumber, r.description])).toEqual([[1, "Versão 1."]]);

    const list = decodeBotSkillList(await (await get(`/bots/${bot}/skills`)).json());
    expect(list.items.map((i) => [i.name, i.currentVersion?.number, i.pinnedVersion?.number])).toEqual([
      ["ligavel", 3, 1],
    ]);

    // Versão fixada de outra skill: 404.
    const other = await create("nao-ligada");
    expect(
      (await send("PUT", path, { version: 2, enabled: true, pinnedVersionId: other.currentVersion?.id })).status,
    ).toBe(404);

    // Desligada: some do que vale no turno.
    await send("PUT", path, { version: 2, enabled: false });
    expect(await resolveBotSkills(sql, { workspaceId: ws, botId: bot, projectId: personal })).toEqual([]);
    await send("PUT", path, { version: 3, enabled: true });

    // Vínculo removido com um projeto: nada vale nele, mas continua valendo no outro.
    await sql.query("UPDATE bot_project SET removed_at = now() WHERE bot_id = $1 AND project_id = $2", [bot, projectB]);
    expect(await resolveBotSkills(sql, { workspaceId: ws, botId: bot, projectId: projectB })).toEqual([]);
    expect(await resolveBotSkills(sql, { workspaceId: ws, botId: bot, projectId: personal })).toHaveLength(1);

    // Sem nenhum vínculo ativo, as rotas do bot respondem 404.
    await sql.query("UPDATE bot_project SET removed_at = now() WHERE bot_id = $1", [bot]);
    expect((await get(`/bots/${bot}/skills`)).status).toBe(404);
    expect((await send("PUT", path, { version: 4, enabled: false })).status).toBe(404);
    expect(await resolveBotSkills(sql, { workspaceId: ws, botId: bot, projectId: personal })).toEqual([]);
    await sql.query("UPDATE bot_project SET removed_at = NULL WHERE bot_id = $1", [bot]);

    // Outro workspace: nem o bot nem a skill dele aparecem aqui.
    const [other_ws] = await sql.query<{ id: string }>("INSERT INTO workspace (name) VALUES ('W2') RETURNING id");
    const wsB = other_ws?.id ?? "";
    const [projW2] = await sql.query<{ id: string }>(
      "INSERT INTO project (workspace_id, name, personal) VALUES ($1, 'Pessoal', true) RETURNING id",
      [wsB],
    );
    const foreignBot = await newBot(wsB, [projW2?.id ?? ""]);
    expect((await send("PUT", `/bots/${foreignBot}/skills/${skill.id}`, { version: 0, enabled: true })).status).toBe(
      404,
    );
    const foreignSkill = await sql.transaction((tx) => createSkill(tx, wsB, buildEditorPackage(md("ligavel"))));
    if (typeof foreignSkill === "string") throw new Error(foreignSkill);
    expect((await send("PUT", `/bots/${bot}/skills/${foreignSkill.id}`, { version: 0, enabled: true })).status).toBe(
      404,
    );
    expect((await get(`/skills/${foreignSkill.id}`)).status).toBe(404);
    expect(await resolveBotSkills(sql, { workspaceId: wsB, botId: bot, projectId: personal })).toEqual([]);

    // Skill arquivada: não vale no turno e não pode ser religada.
    const current = decodeSkill(await (await get(`/skills/${skill.id}`)).json());
    await send("PATCH", `/skills/${skill.id}`, { version: current.version, archived: true });
    expect(await resolveBotSkills(sql, { workspaceId: ws, botId: bot, projectId: personal })).toEqual([]);

    // Remover: 204 e, de novo com outra chave, 404.
    const del = await send("DELETE", path);
    expect(del.status).toBe(204);
    expect((await send("DELETE", path)).status).toBe(404);
    expect(decodeBotSkillList(await (await get(`/bots/${bot}/skills`)).json()).items).toEqual([]);

    const actions = await sql.query<{ action: string; purpose: string; target: string }>(
      "SELECT action, purpose, target FROM audit_log WHERE workspace_id = $1 AND bot_id = $2 ORDER BY seq",
      [ws, bot],
    );
    expect(actions.map((a) => a.action)).toEqual([
      "bot.skill.updated",
      "bot.skill.updated",
      "bot.skill.updated",
      "bot.skill.updated",
      "bot.skill.removed",
    ]);
    expect(actions.every((a) => a.target === `skill:${skill.id}`)).toBe(true);
    expect((await verifyAuditChain(sql, ws)).ok).toBe(true);
  });

  test("ligar skill arquivada dá 409 e a lista do bot pagina com cursor ligado ao bot", async () => {
    const bot = await newBot(ws, [personal]);
    const archived = await create("ja-arquivada");
    await send("PATCH", `/skills/${archived.id}`, { version: 1, archived: true });
    expect((await send("PUT", `/bots/${bot}/skills/${archived.id}`, { version: 0, enabled: true })).status).toBe(409);
    for (const name of ["pag-b", "pag-a"]) {
      const s = await create(name);
      expect((await send("PUT", `/bots/${bot}/skills/${s.id}`, { version: 0, enabled: true })).status).toBe(200);
    }
    const first = decodeBotSkillList(await (await get(`/bots/${bot}/skills?limit=1`)).json());
    expect(first.items.map((i) => i.name)).toEqual(["pag-a"]);
    const second = decodeBotSkillList(
      await (await get(`/bots/${bot}/skills?limit=1&after=${first.nextCursor}`)).json(),
    );
    expect(second.items.map((i) => i.name)).toEqual(["pag-b"]);
    expect(second.nextCursor).toBeNull();
    const otherBot = await newBot(ws, [personal]);
    expect((await get(`/bots/${otherBot}/skills?after=${first.nextCursor}`)).status).toBe(400);
    // Índice em ordem estável por nome.
    const resolved = await resolveBotSkills(sql, { workspaceId: ws, botId: bot, projectId: personal });
    expect(resolved.map((r) => r.name)).toEqual(["pag-a", "pag-b"]);
  });
});
