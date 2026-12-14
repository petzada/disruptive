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

  test("nome de bot único por workspace e campos validados", async () => {
    await db.insert(bot).values({ workspaceId: wsA, name: "Ana", face, brain });
    expect(await sqlState(db.insert(bot).values({ workspaceId: wsA, name: "Ana", face, brain }))).toBe(
      UNIQUE_VIOLATION,
    );
    expect(await sqlState(db.insert(bot).values({ workspaceId: wsB, name: "Ana", face, brain }))).toBe(undefined);
    const [created] = await db.select().from(bot).limit(1);
    expect(created?.status).toBe("stopped");
    expect(
      await sqlState(
        client.query(
          `INSERT INTO bot (workspace_id, name, face, brain, status) VALUES ($1, 'Status', '{}', '{"kind":"claude"}', 'dormindo')`,
          [wsA],
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await sqlState(
        client.query(
          `INSERT INTO bot (workspace_id, name, face, brain) VALUES ($1, 'Cérebro', '{}', '{"kind":"outro"}')`,
          [wsA],
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await sqlState(
        client.query(`INSERT INTO bot (workspace_id, name, face, brain) VALUES ($1, 'Rosto', '[]', '{"kind":"api"}')`, [
          wsA,
        ]),
      ),
    ).toBe(CHECK_VIOLATION);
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
    const botsA = await db.select({ name: bot.name }).from(bot).where(eq(bot.workspaceId, wsA));
    const botsB = await db.select({ name: bot.name }).from(bot).where(eq(bot.workspaceId, wsB));
    expect(botsB.map((b) => b.name)).toEqual(["Ana"]);
    expect(botsA.map((b) => b.name).sort()).toEqual(["Ana", "Bia", "Duda"]);
  });
});
