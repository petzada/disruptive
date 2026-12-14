import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { getTableConfig } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { createPgliteClient } from "../testing/pglite.ts";
import type { SqlClient } from "./client.ts";
import { migrate } from "./migrate.ts";
import { bot, botProject, device, member, project, tables, workspace } from "./schema.ts";

const FK_VIOLATION = "23503";
const UNIQUE_VIOLATION = "23505";
const CHECK_VIOLATION = "23514";
const NOT_NULL_VIOLATION = "23502";

const face = { color: "violet", accessory: "none" };
const brain = { kind: "claude" as const, model: "claude-sonnet-5-5" };
const tokenHash = () => crypto.getRandomValues(new Uint8Array(32));

async function sqlState(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    // O drizzle embrulha o erro do driver em `cause`.
    const e = err as { code?: string; cause?: { code?: string } };
    return e.code ?? e.cause?.code;
  }
}

describe("schema 0001", () => {
  let pg: PGlite;
  let client: SqlClient;
  let db: ReturnType<typeof drizzle<typeof tables>>;
  let wsA: string;
  let wsB: string;

  beforeAll(async () => {
    ({ pg, client } = await createPgliteClient());
    await migrate(client);
    db = drizzle({ client: pg, schema: tables });
    const rows = await db
      .insert(workspace)
      .values([{ name: "A" }, { name: "B" }])
      .returning({ id: workspace.id });
    wsA = rows[0]?.id ?? "";
    wsB = rows[1]?.id ?? "";
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  test("o espelho do Drizzle bate com as colunas criadas pela migração", async () => {
    for (const table of Object.values(tables)) {
      const config = getTableConfig(table);
      const rows = await client.query<{ column_name: string; is_nullable: string }>(
        "SELECT column_name, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1",
        [config.name],
      );
      const actual = Object.fromEntries(rows.map((r) => [r.column_name, r.is_nullable === "NO"]));
      const expected = Object.fromEntries(config.columns.map((c) => [c.name, c.notNull]));
      expect(actual).toEqual(expected);
    }
  });

  test("um dono por workspace e e-mail único por workspace", async () => {
    await db.insert(member).values({ workspaceId: wsA, email: "dono@exemplo.test", role: "owner" });
    expect(
      await sqlState(db.insert(member).values({ workspaceId: wsA, email: "outro@exemplo.test", role: "owner" })),
    ).toBe(UNIQUE_VIOLATION);
    // Outro workspace tem o próprio dono, inclusive com o mesmo e-mail.
    expect(
      await sqlState(db.insert(member).values({ workspaceId: wsB, email: "dono@exemplo.test", role: "owner" })),
    ).toBe(undefined);
    expect(
      await sqlState(
        client.query("INSERT INTO member (workspace_id, email, role) VALUES ($1, 'X@exemplo.test', 'owner')", [wsA]),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await sqlState(
        client.query("INSERT INTO member (workspace_id, email, role) VALUES ($1, 'y@exemplo.test', 'admin')", [wsA]),
      ),
    ).toBe(CHECK_VIOLATION);
  });

  test("um Pessoal por workspace e nome de projeto único por workspace", async () => {
    await db.insert(project).values({ workspaceId: wsA, name: "Pessoal", personal: true });
    expect(await sqlState(db.insert(project).values({ workspaceId: wsA, name: "Outro pessoal", personal: true }))).toBe(
      UNIQUE_VIOLATION,
    );
    expect(await sqlState(db.insert(project).values({ workspaceId: wsA, name: "Pessoal" }))).toBe(UNIQUE_VIOLATION);
    expect(await sqlState(db.insert(project).values({ workspaceId: wsB, name: "Pessoal", personal: true }))).toBe(
      undefined,
    );
    expect(await sqlState(db.insert(project).values({ workspaceId: wsA, name: "   " }))).toBe(CHECK_VIOLATION);
  });

  test("nome de bot único por workspace", async () => {
    await db.insert(bot).values({ workspaceId: wsA, name: "Ana", face, brain });
    expect(await sqlState(db.insert(bot).values({ workspaceId: wsA, name: "Ana", face, brain }))).toBe(
      UNIQUE_VIOLATION,
    );
    expect(await sqlState(db.insert(bot).values({ workspaceId: wsB, name: "Ana", face, brain }))).toBe(undefined);
    const [created] = await db.select().from(bot).limit(1);
    expect(created?.status).toBe("stopped");
    expect(created?.fallback).toBe(null);
  });

  // Cada caso parte de um bot válido e quebra um só campo. Os valores vão como texto JSON cru,
  // para cobrir ausência, JSON null e tipos errados que o tipo do Drizzle não deixaria escrever.
  interface BotRow {
    name: string | null;
    face: string | null;
    brain: string | null;
    fallback: string | null;
    status: string | null;
  }
  const VALID: BotRow = {
    name: "Válido",
    face: JSON.stringify(face),
    brain: JSON.stringify(brain),
    fallback: JSON.stringify({ kind: "api", model: "modelo-reserva" }),
    status: "idle",
  };
  let seq = 0;
  async function insertBot(override: Partial<BotRow>): Promise<string | undefined> {
    seq += 1;
    const row: BotRow = { ...VALID, name: `${VALID.name} ${seq}`, ...override };
    return sqlState(
      client.query(
        `INSERT INTO bot (workspace_id, name, face, brain, fallback, status)
         VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6)`,
        [wsA, row.name, row.face, row.brain, row.fallback, row.status],
      ),
    );
  }

  test("o bot de base dos casos negativos é válido, com e sem reserva", async () => {
    expect(await insertBot({})).toBe(undefined);
    expect(await insertBot({ fallback: null })).toBe(undefined);
    expect(await insertBot({ name: "x".repeat(40) })).toBe(undefined);
    expect(await insertBot({ brain: JSON.stringify({ kind: "acp", model: "gemini" }) })).toBe(undefined);
  });

  const invalidCases: [string, Partial<BotRow>][] = [
    ["nome com 41 caracteres", { name: "x".repeat(41) }],
    ["nome vazio", { name: "" }],
    ["nome só com espaços", { name: "   " }],
    ["face vazia", { face: "{}" }],
    ["face JSON null", { face: "null" }],
    ["face lista", { face: "[]" }],
    ["face texto", { face: '"violet"' }],
    ["face sem color", { face: '{"accessory":"none"}' }],
    ["face sem accessory", { face: '{"color":"violet"}' }],
    ["face color null", { face: '{"color":null,"accessory":"none"}' }],
    ["face color número", { face: '{"color":7,"accessory":"none"}' }],
    ["face color vazia", { face: '{"color":"","accessory":"none"}' }],
    ["face accessory em branco", { face: '{"color":"violet","accessory":"  "}' }],
    ["face accessory lista", { face: '{"color":"violet","accessory":[]}' }],
    ["brain vazio", { brain: "{}" }],
    ["brain JSON null", { brain: "null" }],
    ["brain lista", { brain: "[]" }],
    ["brain sem kind", { brain: '{"model":"m"}' }],
    ["brain sem model", { brain: '{"kind":"claude"}' }],
    ["brain kind desconhecido", { brain: '{"kind":"outro","model":"m"}' }],
    ["brain kind null", { brain: '{"kind":null,"model":"m"}' }],
    ["brain kind lista", { brain: '{"kind":["claude"],"model":"m"}' }],
    ["brain model vazio", { brain: '{"kind":"claude","model":""}' }],
    ["brain model null", { brain: '{"kind":"claude","model":null}' }],
    ["brain model número", { brain: '{"kind":"claude","model":5}' }],
    ["fallback vazio", { fallback: "{}" }],
    ["fallback JSON null", { fallback: "null" }],
    ["fallback texto", { fallback: '"api"' }],
    ["fallback sem kind", { fallback: '{"model":"m"}' }],
    ["fallback sem model", { fallback: '{"kind":"api"}' }],
    ["fallback kind desconhecido", { fallback: '{"kind":"outro","model":"m"}' }],
    ["fallback model em branco", { fallback: '{"kind":"api","model":" "}' }],
    ["status desconhecido", { status: "dormindo" }],
  ];
  for (const [label, override] of invalidCases) {
    test(`recusa bot com ${label}`, async () => {
      expect(await insertBot(override)).toBe(CHECK_VIOLATION);
    });
  }

  test("recusa bot sem face ou sem brain (SQL NULL)", async () => {
    expect(await insertBot({ face: null })).toBe(NOT_NULL_VIOLATION);
    expect(await insertBot({ brain: null })).toBe(NOT_NULL_VIOLATION);
    expect(await insertBot({ name: null })).toBe(NOT_NULL_VIOLATION);
  });

  test("bot_project exige bot e projeto do mesmo workspace", async () => {
    const [botA] = await db.insert(bot).values({ workspaceId: wsA, name: "Bia", face, brain }).returning();
    const [projA] = await db.insert(project).values({ workspaceId: wsA, name: "Site" }).returning();
    const [projB] = await db.insert(project).values({ workspaceId: wsB, name: "Site" }).returning();
    if (!botA || !projA || !projB) throw new Error("seed");

    await db.insert(botProject).values({ workspaceId: wsA, botId: botA.id, projectId: projA.id });
    // Repetir o vínculo não duplica.
    expect(
      await sqlState(db.insert(botProject).values({ workspaceId: wsA, botId: botA.id, projectId: projA.id })),
    ).toBe(UNIQUE_VIOLATION);
    // Projeto de outro workspace, declarando o workspace de qualquer lado.
    expect(
      await sqlState(db.insert(botProject).values({ workspaceId: wsA, botId: botA.id, projectId: projB.id })),
    ).toBe(FK_VIOLATION);
    expect(
      await sqlState(db.insert(botProject).values({ workspaceId: wsB, botId: botA.id, projectId: projB.id })),
    ).toBe(FK_VIOLATION);
    // Bot inexistente.
    expect(
      await sqlState(
        db.insert(botProject).values({ workspaceId: wsA, botId: crypto.randomUUID(), projectId: projA.id }),
      ),
    ).toBe(FK_VIOLATION);
  });

  test("apagar bot ou projeto remove só os vínculos dele", async () => {
    const [b1] = await db.insert(bot).values({ workspaceId: wsA, name: "Caio", face, brain }).returning();
    const [b2] = await db.insert(bot).values({ workspaceId: wsA, name: "Duda", face, brain }).returning();
    const [p] = await db.insert(project).values({ workspaceId: wsA, name: "Loja" }).returning();
    if (!b1 || !b2 || !p) throw new Error("seed");
    await db.insert(botProject).values([
      { workspaceId: wsA, botId: b1.id, projectId: p.id },
      { workspaceId: wsA, botId: b2.id, projectId: p.id },
    ]);
    await client.query("DELETE FROM bot WHERE id = $1", [b1.id]);
    const left = await client.query<{ bot_id: string }>("SELECT bot_id FROM bot_project WHERE project_id = $1", [p.id]);
    expect(left.map((r) => r.bot_id)).toEqual([b2.id]);
    await client.query("DELETE FROM project WHERE id = $1", [p.id]);
    const none = await client.query("SELECT 1 FROM bot_project WHERE project_id = $1", [p.id]);
    expect(none).toHaveLength(0);
  });

  test("dispositivo pertence a membro do mesmo workspace e guarda só resumo de 32 bytes", async () => {
    const [ownerA] = await client.query<{ id: string }>("SELECT id FROM member WHERE workspace_id = $1", [wsA]);
    const [ownerB] = await client.query<{ id: string }>("SELECT id FROM member WHERE workspace_id = $1", [wsB]);
    if (!ownerA || !ownerB) throw new Error("seed");

    const hash = tokenHash();
    await db
      .insert(device)
      .values({ workspaceId: wsA, memberId: ownerA.id, label: "PC", kind: "desktop", tokenHash: hash });
    expect(
      await sqlState(
        db
          .insert(device)
          .values({ workspaceId: wsA, memberId: ownerA.id, label: "PC 2", kind: "desktop", tokenHash: hash }),
      ),
    ).toBe(UNIQUE_VIOLATION);
    expect(
      await sqlState(
        db
          .insert(device)
          .values({ workspaceId: wsA, memberId: ownerB.id, label: "Intruso", kind: "pwa", tokenHash: tokenHash() }),
      ),
    ).toBe(FK_VIOLATION);
    expect(
      await sqlState(
        db.insert(device).values({
          workspaceId: wsA,
          memberId: ownerA.id,
          label: "Curto",
          kind: "pwa",
          tokenHash: new Uint8Array(16),
        }),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await sqlState(
        client.query(
          "INSERT INTO device (workspace_id, member_id, label, kind, token_hash) VALUES ($1, $2, 'Tablet', 'tablet', $3)",
          [wsA, ownerA.id, tokenHash()],
        ),
      ),
    ).toBe(CHECK_VIOLATION);
  });

  test("workspace com dados não pode ser apagado", async () => {
    expect(await sqlState(client.query("DELETE FROM workspace WHERE id = $1", [wsA]))).toBe(FK_VIOLATION);
  });

  test("consultas por workspace não enxergam o outro", async () => {
    const { eq } = await import("drizzle-orm");
    await db.insert(bot).values({ workspaceId: wsB, name: "Só no B", face, brain });
    const botsA = (await db.select({ name: bot.name }).from(bot).where(eq(bot.workspaceId, wsA))).map((b) => b.name);
    const botsB = (await db.select({ name: bot.name }).from(bot).where(eq(bot.workspaceId, wsB))).map((b) => b.name);
    expect(botsB.sort()).toEqual(["Ana", "Só no B"]);
    expect(botsA).toContain("Ana");
    expect(botsA).not.toContain("Só no B");
  });
});
