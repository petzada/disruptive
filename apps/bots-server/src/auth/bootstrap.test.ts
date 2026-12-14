import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { testHasher } from "../testing/hasher.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { BootstrapError, bootstrapOwner, PERSONAL_PROJECT_NAME } from "./bootstrap.ts";

const OWNER = { email: "Dono@Exemplo.test", password: "senha-sintetica-1" };

async function snapshot(client: SqlClient) {
  const members = await client.query<{ id: string; email: string; role: string }>(
    "SELECT id, email, role FROM member ORDER BY id",
  );
  const credentials = await client.query<{ member_id: string; password_hash: string }>(
    "SELECT member_id, password_hash FROM member_credential ORDER BY member_id",
  );
  const projects = await client.query<{ name: string; personal: boolean }>(
    "SELECT name, personal FROM project ORDER BY name",
  );
  const workspaces = await client.query<{ id: string }>("SELECT id FROM workspace");
  return { members, credentials, projects, workspaces };
}

describe("bootstrap do dono", () => {
  let client: SqlClient;

  beforeEach(async () => {
    ({ client } = await createPgliteClient());
    await migrate(client);
  });
  afterEach(async () => {
    await client.close();
  });

  test("cria workspace único, dono, credencial Argon2id e Pessoal numa transação", async () => {
    const result = await bootstrapOwner(client, OWNER, testHasher);
    expect(result.status).toBe("created");
    const state = await snapshot(client);
    expect(state.workspaces).toHaveLength(1);
    expect(state.members).toEqual([{ id: expect.any(String), email: "dono@exemplo.test", role: "owner" }]);
    expect(state.projects).toEqual([{ name: PERSONAL_PROJECT_NAME, personal: true }]);
    const hash = state.credentials[0]?.password_hash ?? "";
    expect(hash.startsWith("$argon2id$")).toBe(true);
    expect(hash).not.toContain(OWNER.password);
    expect(await testHasher.verify(OWNER.password, hash)).toBe(true);
  });

  test("repetir não altera credenciais, nem com outra senha ou outro e-mail", async () => {
    await bootstrapOwner(client, OWNER, testHasher);
    const before = await snapshot(client);
    expect(await bootstrapOwner(client, OWNER, testHasher)).toEqual({ status: "exists" });
    expect(await bootstrapOwner(client, { ...OWNER, password: "outra-senha-sintetica" }, testHasher)).toEqual({
      status: "exists",
    });
    expect(
      await bootstrapOwner(client, { email: "intruso@exemplo.test", password: "outra-senha-sintetica" }, testHasher),
    ).toEqual({ status: "exists" });
    expect(await snapshot(client)).toEqual(before);
  });

  test("execuções simultâneas criam um único dono", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        bootstrapOwner(client, { email: `dono${i}@exemplo.test`, password: "senha-sintetica-1" }, testHasher),
      ),
    );
    expect(results.filter((r) => r.status === "created")).toHaveLength(1);
    expect(results.filter((r) => r.status === "exists")).toHaveLength(5);
    const state = await snapshot(client);
    expect(state.members).toHaveLength(1);
    expect(state.credentials).toHaveLength(1);
    expect(state.workspaces).toHaveLength(1);
    expect(state.projects).toHaveLength(1);
  });

  test("o banco recusa um segundo dono mesmo fora do bootstrap", async () => {
    await bootstrapOwner(client, OWNER, testHasher);
    const [ws] = await client.query<{ id: string }>("SELECT id FROM workspace");
    await expect(
      client.query("INSERT INTO member (workspace_id, email, role) VALUES ($1, 'outro@exemplo.test', 'owner')", [
        ws?.id,
      ]),
    ).rejects.toMatchObject({ code: "23505" });
  });

  test("reaproveita o workspace sem dono e mantém um Pessoal existente", async () => {
    const [ws] = await client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ('Casa') RETURNING id");
    await client.query("INSERT INTO project (workspace_id, name, personal) VALUES ($1, 'Pessoal', true)", [ws?.id]);
    expect((await bootstrapOwner(client, OWNER, testHasher)).status).toBe("created");
    const state = await snapshot(client);
    expect(state.workspaces).toEqual([{ id: ws?.id ?? "" }]);
    expect(state.projects).toHaveLength(1);
  });

  test("recusa banco com mais de um workspace, sem efeito", async () => {
    await client.query("INSERT INTO workspace (name) VALUES ('A'), ('B')");
    await expect(bootstrapOwner(client, OWNER, testHasher)).rejects.toBeInstanceOf(BootstrapError);
    const state = await snapshot(client);
    expect(state.members).toHaveLength(0);
    expect(state.credentials).toHaveLength(0);
    expect(state.projects).toHaveLength(0);
  });

  test("recusa banco com mais de um workspace mesmo quando já há dono, sem efeito", async () => {
    await bootstrapOwner(client, OWNER, testHasher);
    await client.query("INSERT INTO workspace (name) VALUES ('Intruso')");
    const before = await snapshot(client);
    await expect(bootstrapOwner(client, OWNER, testHasher)).rejects.toBeInstanceOf(BootstrapError);
    expect(await snapshot(client)).toEqual(before);
  });

  test("falha no meio desfaz tudo (transação única)", async () => {
    const [ws] = await client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ('Casa') RETURNING id");
    // Um projeto comum chamado Pessoal faz o insert do Pessoal violar o nome único no fim da transação.
    await client.query("INSERT INTO project (workspace_id, name) VALUES ($1, 'Pessoal')", [ws?.id]);
    await expect(bootstrapOwner(client, OWNER, testHasher)).rejects.toMatchObject({ code: "23505" });
    const state = await snapshot(client);
    expect(state.members).toHaveLength(0);
    expect(state.credentials).toHaveLength(0);
  });

  test("entrada inválida falha antes de tocar o banco", async () => {
    await expect(
      bootstrapOwner(client, { email: "sem-arroba", password: OWNER.password }, testHasher),
    ).rejects.toBeInstanceOf(BootstrapError);
    await expect(bootstrapOwner(client, { email: OWNER.email, password: "curta" }, testHasher)).rejects.toBeInstanceOf(
      BootstrapError,
    );
    expect((await snapshot(client)).workspaces).toHaveLength(0);
  });
});
