// Referência de sessão por bot, projeto e conversa na migração 0002 (#164), em Postgres real (PGlite).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { buildInstructionPrefix } from "./prefix.ts";
import { clearResume, getSession, recordDone, resolveSession, SessionError } from "./store.ts";

const CONVERSATION = "c0000000-0000-4000-8000-000000000001";
const OTHER_CONVERSATION = "c0000000-0000-4000-8000-000000000002";
const RUN_1 = "a0000000-0000-4000-8000-000000000001";
const RUN_2 = "a0000000-0000-4000-8000-000000000002";

let client: SqlClient;
let ws: string;
let otherWs: string;
let bot: string;
let projectA: string;
let projectB: string;
let projectOutside: string;

async function id(sql: string, params: unknown[]): Promise<string> {
  const [row] = await client.query<{ id: string }>(sql, params);
  if (!row) throw new Error("no row");
  return row.id;
}

beforeAll(async () => {
  ({ client } = await createPgliteClient());
  await migrate(client);
  ws = await id("INSERT INTO workspace (name) VALUES ('w') RETURNING id", []);
  otherWs = await id("INSERT INTO workspace (name) VALUES ('outro') RETURNING id", []);
  bot = await id(
    `INSERT INTO bot (workspace_id, name, face, brain) VALUES ($1, 'Ana', '{"color":"violet","accessory":"none"}',
      '{"kind":"claude","model":"claude-sonnet-5-5"}') RETURNING id`,
    [ws],
  );
  projectA = await id("INSERT INTO project (workspace_id, name, personal) VALUES ($1, 'Pessoal', true) RETURNING id", [
    ws,
  ]);
  projectB = await id("INSERT INTO project (workspace_id, name) VALUES ($1, 'Site') RETURNING id", [ws]);
  projectOutside = await id("INSERT INTO project (workspace_id, name) VALUES ($1, 'Fora') RETURNING id", [ws]);
  for (const p of [projectA, projectB])
    await client.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [ws, bot, p]);
}, 60_000);

afterAll(async () => {
  await client.close();
});

const scope = (projectId: string, conversationId = CONVERSATION) => ({
  workspaceId: ws,
  botId: bot,
  projectId,
  conversationId,
});

describe("resolveSession", () => {
  test("mesma conversa e projeto dão a mesma sessão; repetir não duplica", async () => {
    const a = await resolveSession(client, scope(projectA), "claude");
    const b = await resolveSession(client, scope(projectA), "claude");
    expect(b).toEqual(a);
    expect(a.resumeId).toBeUndefined();
    const [count] = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM bot_session");
    expect(count?.n).toBe(1);
  });

  test("trocar de projeto dá outra sessão, sem o resumeId do projeto anterior", async () => {
    const a = await resolveSession(client, scope(projectA), "claude");
    await recordDone(client, { workspaceId: ws, sessionId: a.sessionId, runId: RUN_1, resumeId: "cli-a" });
    const b = await resolveSession(client, scope(projectB), "claude");
    expect(b.sessionId).not.toBe(a.sessionId);
    expect(b.resumeId).toBeUndefined();
    expect((await resolveSession(client, scope(projectA), "claude")).resumeId).toBe("cli-a");
    // Outra conversa no mesmo projeto também começa limpa.
    expect((await resolveSession(client, scope(projectA, OTHER_CONVERSATION), "claude")).resumeId).toBeUndefined();
  });

  test("bot fora do projeto, ou projeto de outro workspace, é recusado", async () => {
    await expect(resolveSession(client, scope(projectOutside), "claude")).rejects.toBeInstanceOf(SessionError);
    await expect(resolveSession(client, { ...scope(projectA), workspaceId: otherWs }, "claude")).rejects.toThrow(
      "bot_not_in_project",
    );
    await expect(resolveSession(client, { ...scope(projectA), slot: 9 }, "claude")).rejects.toThrow("invalid_slot");
  });

  test("trocar o cérebro descarta o resumeId: uma CLI não retoma a sessão de outra", async () => {
    const conv = "c0000000-0000-4000-8000-0000000000aa";
    const s = await resolveSession(client, scope(projectA, conv), "claude");
    await recordDone(client, { workspaceId: ws, sessionId: s.sessionId, runId: RUN_1, resumeId: "cli-x" });
    const acp = await resolveSession(client, scope(projectA, conv), "acp");
    expect(acp).toEqual({ sessionId: s.sessionId });
    expect((await getSession(client, ws, s.sessionId))?.brainKind).toBe("acp");
  });
});

describe("recordDone e clearResume", () => {
  test("done repetido do mesmo run não muda nada; resumeId inválido é ignorado", async () => {
    const conv = "c0000000-0000-4000-8000-0000000000bb";
    const s = await resolveSession(client, scope(projectB, conv), "claude");
    expect(await recordDone(client, { workspaceId: ws, sessionId: s.sessionId, runId: RUN_1, resumeId: "cli-1" })).toBe(
      true,
    );
    expect(await recordDone(client, { workspaceId: ws, sessionId: s.sessionId, runId: RUN_1, resumeId: "cli-1" })).toBe(
      false,
    );
    expect(await recordDone(client, { workspaceId: ws, sessionId: s.sessionId, runId: RUN_2, resumeId: "x y" })).toBe(
      false,
    );
    expect(
      await recordDone(client, { workspaceId: otherWs, sessionId: s.sessionId, runId: RUN_2, resumeId: "cli-2" }),
    ).toBe(false);
    expect((await resolveSession(client, scope(projectB, conv), "claude")).resumeId).toBe("cli-1");
    await clearResume(client, { workspaceId: ws, sessionId: s.sessionId });
    expect((await resolveSession(client, scope(projectB, conv), "claude")).resumeId).toBeUndefined();
  });

  test("a coluna resume_id recusa formato fora do contrato", async () => {
    const s = await resolveSession(client, scope(projectB, "c0000000-0000-4000-8000-0000000000cc"), "claude");
    await expect(
      client.query("UPDATE bot_session SET resume_id = 'a b' WHERE id = $1", [s.sessionId]),
    ).rejects.toThrow();
  });

  test("apagar o vínculo do bot com o projeto apaga as sessões dele", async () => {
    const tmp = await id("INSERT INTO project (workspace_id, name) VALUES ($1, 'Temp') RETURNING id", [ws]);
    await client.query("INSERT INTO bot_project (workspace_id, bot_id, project_id) VALUES ($1, $2, $3)", [
      ws,
      bot,
      tmp,
    ]);
    const s = await resolveSession(client, scope(tmp), "claude");
    await client.query("DELETE FROM bot_project WHERE project_id = $1", [tmp]);
    expect(await getSession(client, ws, s.sessionId)).toBeUndefined();
  });
});

describe("prefixo de instruções", () => {
  const input = {
    bot: { name: "Ana", instructions: "Seja breve.\r\nResponda em pt-BR.   " },
    project: { name: "Site", personal: false, context: "Landing page." },
  };

  test("mesmas configurações dão os mesmos bytes, com finais de linha normalizados", () => {
    const a = buildInstructionPrefix(input);
    expect(buildInstructionPrefix(structuredClone(input))).toBe(a);
    expect(a).not.toContain("\r");
    expect(a).toContain("Seja breve.\nResponda em pt-BR.\n");
    expect(a).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  test("o contexto de outro projeto nunca entra", () => {
    const other = buildInstructionPrefix({
      ...input,
      project: { name: "Blog", personal: false, context: "Segredo do blog" },
    });
    expect(buildInstructionPrefix(input)).not.toContain("Segredo do blog");
    expect(other).not.toContain("Landing page.");
  });
});
