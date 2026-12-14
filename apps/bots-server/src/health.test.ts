import { describe, expect, test } from "bun:test";
import { createApp } from "./app.ts";
import type { SqlExecutor } from "./db/client.ts";
import { latestMigrationId, migrate } from "./db/migrate.ts";
import { isDatabaseReady } from "./health.ts";
import { createPgliteClient } from "./testing/pglite.ts";

const fake = (rows: Record<string, unknown>[] | Error, delayMs = 0): SqlExecutor => ({
  async query<T extends Record<string, unknown>>() {
    if (delayMs) await Bun.sleep(delayMs);
    if (rows instanceof Error) throw rows;
    return rows as T[];
  },
  async exec() {},
});

describe("healthcheck", () => {
  test("só fica pronto depois das migrações, em Postgres 17+", async () => {
    const { client } = await createPgliteClient();
    const latest = latestMigrationId();
    expect(await isDatabaseReady(client, latest)).toBe(false);
    await migrate(client);
    expect(await isDatabaseReady(client, latest)).toBe(true);
    expect(await isDatabaseReady(client, "9999_ainda_nao")).toBe(false);
    await client.close();
  }, 60_000);

  test("versão antiga, erro ou demora viram não pronto", async () => {
    expect(await isDatabaseReady(fake([{ version: 160004, migrated: true }]), "x")).toBe(false);
    expect(await isDatabaseReady(fake([{ version: 170002, migrated: true }]), "x")).toBe(true);
    expect(await isDatabaseReady(fake(new Error("conexão recusada")), "x")).toBe(false);
    expect(await isDatabaseReady(fake([{ version: 170002, migrated: true }], 200), "x", 20)).toBe(false);
  });
});

describe("rotas HTTP", () => {
  test("GET /healthz responde 200 ou 503 só com {ready}, sem cache", async () => {
    let ready = false;
    const app = createApp({ isReady: async () => ready });
    const down = await app.request("/healthz");
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ ready: false });
    expect(down.headers.get("cache-control")).toBe("no-store");
    ready = true;
    const up = await app.request("/healthz");
    expect(up.status).toBe(200);
    expect(await up.json()).toEqual({ ready: true });
  });

  test("falha na verificação não vaza detalhes", async () => {
    const app = createApp({
      isReady: () => Promise.reject(new Error("postgres://segredo@host/db")),
    });
    const res = await app.request("/healthz");
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('{"ready":false}');
  });

  test("rota desconhecida dá 404 no formato do contrato", async () => {
    const app = createApp({ isReady: async () => true });
    const res = await app.request("/api/v1/qualquer");
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string; requestId: string } };
    expect(Object.keys(body)).toEqual(["error"]);
    expect(body.error.code).toBe("not_found");
    expect(body.error.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});
