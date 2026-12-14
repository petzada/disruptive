import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPgliteClient } from "../testing/pglite.ts";
import { checksum, latestMigrationId, loadMigrations, MigrationError, migrate } from "./migrate.ts";

const TIMEOUT = 60_000;

describe("migrações", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "bots-server-migrate-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("lista as migrações em ordem, começando pela 0001", () => {
    const migrations = loadMigrations();
    expect(migrations[0]?.id).toBe("0001_schema_inicial");
    // A 0001_sessoes_dono (#158) vem logo depois e antes da reserva 0002 do M2-04.
    expect(migrations[1]?.id).toBe("0001_sessoes_dono");
    // A 0001_tokens_dispositivos (#159) vem depois dela, ainda antes da 0002.
    expect(migrations[2]?.id).toBe("0001_tokens_dispositivos");
    expect(latestMigrationId(migrations)).toBe(migrations.at(-1)?.id ?? "");
    expect(checksum("a\r\nb")).toBe(checksum("a\nb"));
  });

  test(
    "banco vazio migra, reinicia e migra de novo sem duplicar registros",
    async () => {
      const first = await createPgliteClient(dir);
      expect(await migrate(first.client)).toEqual(loadMigrations().map((m) => m.id));
      expect(await migrate(first.client)).toEqual([]);
      const [ws] = await first.client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ('w') RETURNING id");
      await first.client.query("INSERT INTO project (workspace_id, name, personal) VALUES ($1, 'Pessoal', true)", [
        ws?.id,
      ]);
      await first.client.close();

      // Reinício: novo processo de banco sobre o mesmo diretório.
      const second = await createPgliteClient(dir);
      expect(await migrate(second.client)).toEqual([]);
      const counts = await second.client.query<{ migrations: number; workspaces: number; projects: number }>(
        `SELECT (SELECT count(*)::int FROM schema_migrations) AS migrations,
          (SELECT count(*)::int FROM workspace) AS workspaces,
          (SELECT count(*)::int FROM project) AS projects`,
      );
      expect(counts[0]).toEqual({ migrations: loadMigrations().length, workspaces: 1, projects: 1 });
      await second.client.close();
    },
    TIMEOUT,
  );

  test(
    "recusa migração alterada depois de aplicada, sem efeito",
    async () => {
      const { client } = await createPgliteClient();
      const original = loadMigrations();
      await migrate(client, original);
      const changed = original.map((m) => ({ ...m, checksum: checksum(`${m.sql}\n-- mudou`) }));
      await expect(migrate(client, changed)).rejects.toBeInstanceOf(MigrationError);
      const rows = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM schema_migrations");
      expect(rows[0]?.n).toBe(original.length);
      await client.close();
    },
    TIMEOUT,
  );

  test(
    "falha no meio desfaz tudo (transação única)",
    async () => {
      const { client } = await createPgliteClient();
      const broken = [
        ...loadMigrations(),
        { id: "9999_quebrada", sql: "SELECT * FROM tabela_que_nao_existe;", checksum: "x" },
      ];
      await expect(migrate(client, broken)).rejects.toThrow();
      const rows = await client.query<{ exists: boolean }>(
        "SELECT to_regclass('public.workspace') IS NOT NULL AS exists",
      );
      expect(rows[0]?.exists).toBe(false);
      await client.close();
    },
    TIMEOUT,
  );

  test(
    "tolera migração mais nova de outra versão (rollback de imagem)",
    async () => {
      const { client } = await createPgliteClient();
      const newer = [...loadMigrations(), { id: "9999_futura", sql: "CREATE TABLE futura (id int);", checksum: "f" }];
      await migrate(client, newer);
      expect(await migrate(client)).toEqual([]);
      await client.close();
    },
    TIMEOUT,
  );
});
