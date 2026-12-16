import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPgliteClient } from "../testing/pglite.ts";
import { listSecretMetadata } from "../vault/client.ts";
import type { SqlClient } from "./client.ts";
import { checksum, latestMigrationId, loadMigrations, MigrationError, migrate } from "./migrate.ts";

const TIMEOUT = 60_000;
/**
 * Apagar o diretório do PGlite no Windows pode passar dos 5 s padrão de um hook (milhares de arquivos, antivírus e
 * arquivos ainda presos por um instante depois do `close`). Limite próprio, com novas tentativas em EBUSY/EPERM.
 */
const CLEANUP_TIMEOUT = 30_000;

/** Abre um PGlite, roda o teste e fecha o banco mesmo se o teste falhar, para não prender o diretório. */
async function withClient<T>(dataDir: string | undefined, fn: (client: SqlClient) => Promise<T>): Promise<T> {
  const { client } = await createPgliteClient(dataDir);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

describe("migrações", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "bots-server-migrate-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }, CLEANUP_TIMEOUT);

  test(
    "0003 adiciona a fila e permite voltar à imagem com 0002",
    async () => {
      await withClient(undefined, async (client) => {
        const migrations = loadMigrations();
        const previous = migrations.slice(0, 4);
        await migrate(client, previous);
        expect(await migrate(client, migrations.slice(0, 5))).toEqual(["0003_fila_bots"]);
        expect(await migrate(client, previous)).toEqual([]);
        expect(await client.query("SELECT run_id FROM bot_turn")).toEqual([]);
      });
    },
    TIMEOUT,
  );

  test(
    "0004 adiciona conversas e mensagens de forma aditiva e permite voltar à imagem com 0003",
    async () => {
      await withClient(undefined, async (client) => {
        const migrations = loadMigrations();
        const previous = migrations.slice(0, 5);
        await migrate(client, previous);
        expect(await migrate(client, migrations.slice(0, 6))).toEqual(["0004_conversas_mensagens"]);
        expect(await migrate(client, previous)).toEqual([]);
        expect(await client.query("SELECT id FROM conversation")).toEqual([]);
        expect(await client.query("SELECT id FROM message")).toEqual([]);
        expect(await client.query("SELECT key FROM idempotency_key")).toEqual([]);
      });
    },
    TIMEOUT,
  );

  test(
    "0005 instala vector e permite voltar à imagem com 0004",
    async () => {
      await withClient(undefined, async (client) => {
        const migrations = loadMigrations();
        const previous = migrations.slice(0, 6);
        const memoria = migrations.find((m) => m.id === "0005_memoria");
        if (!memoria) throw new Error("0005_memoria ausente");
        await migrate(client, previous);
        await client.exec("CREATE EXTENSION vector");
        expect(await migrate(client, [...previous, memoria])).toEqual(["0005_memoria"]);
        expect(await migrate(client, previous)).toEqual([]);
        expect(await client.query("SELECT document, embedding, pending FROM bot_memory")).toEqual([]);
      });
    },
    TIMEOUT,
  );

  test(
    "0005_aprendizado é aditiva sobre 0005_memoria e permite rollback para a imagem anterior",
    async () => {
      await withClient(undefined, async (client) => {
        const migrations = loadMigrations();
        const beforeLearning = migrations.filter((m) => m.id !== "0005_aprendizado");
        await migrate(client, beforeLearning);
        expect(await migrate(client, migrations)).toEqual(["0005_aprendizado"]);
        // Rollback para a imagem anterior (sem 0005_aprendizado) é tolerado sem erro.
        expect(await migrate(client, beforeLearning)).toEqual([]);
        expect(await client.query("SELECT instructions_version FROM bot")).toEqual([]);
        expect(await client.query("SELECT id, external FROM bot_feedback")).toEqual([]);
        expect(await client.query("SELECT id, base_version, state FROM instruction_proposal")).toEqual([]);
      });
    },
    TIMEOUT,
  );

  test(
    "0006_auditoria é aditiva e permite rollback para a imagem com 0005",
    async () => {
      await withClient(undefined, async (client) => {
        const migrations = loadMigrations();
        const beforeAudit = migrations.filter((m) => m.id !== "0006_auditoria");
        await migrate(client, beforeAudit);
        expect(await migrate(client, migrations)).toEqual(["0006_auditoria"]);
        // Rollback para a imagem anterior (sem 0006_auditoria) é tolerado sem erro.
        expect(await migrate(client, beforeAudit)).toEqual([]);
        expect(
          await client.query(
            "SELECT id, workspace_id, seq, actor_type, actor_id, bot_id, action, target, purpose, result, previous_hash, hash, created_at FROM audit_log",
          ),
        ).toEqual([]);
      });
    },
    TIMEOUT,
  );

  test(
    "0008_vault mantém apenas metadados na listagem e tolera rollback",
    async () => {
      await withClient(undefined, async (client) => {
        const all = loadMigrations();
        // A partir da 0018 (finalidade `connector`), as migrações alteram as tabelas do Vault: ficam para o fim.
        const later = all.filter((m) => m.id >= "0018");
        const migrations = all.filter((m) => m.id < "0018");
        const previous = migrations.filter((m) => !m.id.startsWith("0008_vault"));
        await migrate(client, previous);
        const grants = migrations.filter((m) => m.id !== "0008_vault_usos_ade");
        const base = grants.filter((m) => m.id !== "0008_vault_concessoes");
        expect(await migrate(client, base)).toEqual(["0008_vault"]);
        const workspaceId = crypto.randomUUID();
        await client.query("INSERT INTO workspace (id, name) VALUES ($1, 'w')", [workspaceId]);
        for (const type of ["github_token", "api_key", "oauth", "env_bundle", "custom"]) {
          await client.query(
            "INSERT INTO vault_secret (id, workspace_id, name, type, ciphertext) VALUES ($1,$2,$3,$3,$4)",
            [crypto.randomUUID(), workspaceId, type, "sentinela-confidencial"],
          );
        }
        expect(await migrate(client, grants)).toEqual(["0008_vault_concessoes"]);
        expect(await migrate(client, migrations)).toEqual(["0008_vault_usos_ade"]);
        expect(await migrate(client, all)).toEqual(later.map((m) => m.id));
        expect(await migrate(client, grants)).toEqual([]);
        expect(await migrate(client, base)).toEqual([]);
        expect(await migrate(client, previous)).toEqual([]);
        const items = await listSecretMetadata(client, workspaceId);
        expect(items).toHaveLength(5);
        expect(Object.keys(items[0] ?? {}).sort()).toEqual(["access", "id", "name", "type", "updatedAt", "version"]);
        expect(JSON.stringify(items)).not.toContain("sentinela-confidencial");
        expect(await listSecretMetadata(client, crypto.randomUUID())).toEqual([]);
      });
    },
    TIMEOUT,
  );

  test(
    "0019_conectores_mcp é aditiva, guarda só metadados e tolera rollback para a imagem com 0018",
    async () => {
      await withClient(undefined, async (client) => {
        const all = loadMigrations();
        const previous = all.filter((m) => m.id < "0019");
        const upTo = all.filter((m) => m.id <= "0019_conectores_mcp");
        await migrate(client, previous);
        const [ws] = await client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ('w') RETURNING id");
        const [project] = await client.query<{ id: string }>(
          "INSERT INTO project (workspace_id, name) VALUES ($1, 'p') RETURNING id",
          [ws?.id],
        );
        expect(await migrate(client, upTo)).toEqual(["0019_conectores_mcp"]);
        const insert = (slug: string, url: string, authKind = "none") =>
          client.query(
            `INSERT INTO mcp_connector (workspace_id, project_id, name, slug, url, auth_kind)
             VALUES ($1, $2, 'c', $3, $4, $5) RETURNING id, state, transport, version`,
            [ws?.id, project?.id, slug, url, authKind],
          );
        const [row] = await insert("conector", "https://mcp.exemplo.test/mcp");
        expect(row).toMatchObject({ state: "pending_auth", transport: "streamable_http", version: 1 });
        // Slug fora do padrão, URL sem https e slug repetido no projeto são recusados pelo banco.
        await expect(insert("Conector", "https://mcp.exemplo.test/mcp")).rejects.toThrow();
        await expect(insert("outro", "http://mcp.exemplo.test/mcp")).rejects.toThrow();
        await expect(insert("conector", "https://mcp.exemplo.test/mcp")).rejects.toThrow();
        // Removido libera o slug.
        await client.query("UPDATE mcp_connector SET removed_at = now() WHERE id = $1", [(row as { id: string }).id]);
        await insert("conector", "https://mcp.exemplo.test/mcp");
        // O `state` só como SHA-256 de 32 bytes.
        await expect(
          client.query(
            `INSERT INTO mcp_oauth_flow (workspace_id, connector_id, oauth_client_id, state_hash, verifier_ciphertext,
               device_id, expires_at) VALUES ($1, $2, $3, '\\x00'::bytea, 'v', $4, now())`,
            [ws?.id, (row as { id: string }).id, crypto.randomUUID(), crypto.randomUUID()],
          ),
        ).rejects.toThrow();
        // Rollback para a imagem anterior: as tabelas novas são ignoradas.
        expect(await migrate(client, previous)).toEqual([]);
        expect(await migrate(client, upTo)).toEqual([]);
        for (const table of ["mcp_connector", "mcp_oauth_client", "mcp_oauth_flow", "mcp_tool"]) {
          const [exists] = await client.query<{ exists: boolean }>("SELECT to_regclass($1) IS NOT NULL AS exists", [
            `public.${table}`,
          ]);
          expect(exists?.exists).toBe(true);
        }
      });
    },
    TIMEOUT,
  );

  test("lista as migrações em ordem, começando pela 0001", () => {
    const migrations = loadMigrations();
    expect(migrations[0]?.id).toBe("0001_schema_inicial");
    // A 0001_sessoes_dono (#158) vem logo depois e antes da reserva 0002 do M2-04.
    expect(migrations[1]?.id).toBe("0001_sessoes_dono");
    // A 0001_tokens_dispositivos (#159) vem depois dela, ainda antes da 0002.
    expect(migrations[2]?.id).toBe("0001_tokens_dispositivos");
    // A 0002 (#164) guarda a referência de sessão de CLI por bot, projeto e conversa.
    expect(migrations[3]?.id).toBe("0002_sessoes_bots");
    expect(migrations[4]?.id).toBe("0003_fila_bots");
    expect(migrations[5]?.id).toBe("0004_conversas_mensagens");
    expect(migrations[6]?.id).toBe("0005_aprendizado");
    expect(migrations[7]?.id).toBe("0005_memoria");
    expect(migrations[8]?.id).toBe("0006_auditoria");
    expect(latestMigrationId(migrations)).toBe(migrations.at(-1)?.id ?? "");
    expect(checksum("a\r\nb")).toBe(checksum("a\nb"));
  });

  test(
    "banco vazio migra, reinicia e migra de novo sem duplicar registros",
    async () => {
      await withClient(dir, async (client) => {
        expect(await migrate(client)).toEqual(loadMigrations().map((m) => m.id));
        expect(await migrate(client)).toEqual([]);
        const [ws] = await client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ('w') RETURNING id");
        await client.query("INSERT INTO project (workspace_id, name, personal) VALUES ($1, 'Pessoal', true)", [ws?.id]);
      });

      // Reinício: novo processo de banco sobre o mesmo diretório.
      await withClient(dir, async (client) => {
        expect(await migrate(client)).toEqual([]);
        const counts = await client.query<{ migrations: number; workspaces: number; projects: number }>(
          `SELECT (SELECT count(*)::int FROM schema_migrations) AS migrations,
            (SELECT count(*)::int FROM workspace) AS workspaces,
            (SELECT count(*)::int FROM project) AS projects`,
        );
        expect(counts[0]).toEqual({ migrations: loadMigrations().length, workspaces: 1, projects: 1 });
      });
    },
    TIMEOUT,
  );

  test(
    "recusa migração alterada depois de aplicada, sem efeito",
    async () => {
      await withClient(undefined, async (client) => {
        const original = loadMigrations();
        await migrate(client, original);
        const changed = original.map((m) => ({ ...m, checksum: checksum(`${m.sql}\n-- mudou`) }));
        await expect(migrate(client, changed)).rejects.toBeInstanceOf(MigrationError);
        const rows = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM schema_migrations");
        expect(rows[0]?.n).toBe(original.length);
      });
    },
    TIMEOUT,
  );

  test(
    "falha no meio desfaz tudo (transação única)",
    async () => {
      await withClient(undefined, async (client) => {
        const broken = [
          ...loadMigrations(),
          { id: "9999_quebrada", sql: "SELECT * FROM tabela_que_nao_existe;", checksum: "x" },
        ];
        await expect(migrate(client, broken)).rejects.toThrow();
        const rows = await client.query<{ exists: boolean }>(
          "SELECT to_regclass('public.workspace') IS NOT NULL AS exists",
        );
        expect(rows[0]?.exists).toBe(false);
      });
    },
    TIMEOUT,
  );

  test(
    "tolera migração mais nova de outra versão (rollback de imagem)",
    async () => {
      await withClient(undefined, async (client) => {
        const newer = [...loadMigrations(), { id: "9999_futura", sql: "CREATE TABLE futura (id int);", checksum: "f" }];
        await migrate(client, newer);
        expect(await migrate(client)).toEqual([]);
      });
    },
    TIMEOUT,
  );
});
