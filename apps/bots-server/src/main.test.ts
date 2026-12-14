import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

// Ponta a ponta: o processo real (postgres.js + Hono) contra um Postgres 17 em WASM servido por socket.

function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return true;
    await Bun.sleep(100);
  }
  return false;
}

describe("bots-server (processo)", () => {
  let pg: PGlite;
  let socket: PGLiteSocketServer;
  let dbPort: number;

  beforeAll(async () => {
    pg = await PGlite.create();
    dbPort = freePort();
    socket = new PGLiteSocketServer({ db: pg, host: "127.0.0.1", port: dbPort });
    await socket.start();
  }, 60_000);

  afterAll(async () => {
    await socket.stop();
    await pg.close();
  });

  async function boot() {
    const port = freePort();
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts")], {
      env: {
        PATH: process.env.PATH ?? "",
        DATABASE_URL: `postgres://postgres:sintetica@127.0.0.1:${dbPort}/postgres`,
        PORT: String(port),
        HOST: "127.0.0.1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const health = async () => {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      return { status: res.status, body: await res.json() };
    };
    return { proc, health };
  }

  test("fica pronto só depois de migrar e reinicia sem duplicar nada", async () => {
    const first = await boot();
    expect(await waitFor(async () => (await first.health()).status === 200, 30_000)).toBe(true);
    expect(await first.health()).toEqual({ status: 200, body: { ready: true } });
    first.proc.kill();
    await first.proc.exited;
    const logs = (await new Response(first.proc.stdout).text()) + (await new Response(first.proc.stderr).text());
    expect(logs).not.toContain("sintetica");

    const second = await boot();
    expect(await waitFor(async () => (await second.health()).status === 200, 30_000)).toBe(true);
    second.proc.kill();
    await second.proc.exited;

    const rows = await pg.query<{ n: number }>("SELECT count(*)::int AS n FROM schema_migrations");
    expect(rows.rows[0]?.n).toBe(1);
  }, 90_000);

  test("com DATABASE_URL ausente sai com erro sem subir", async () => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts")], {
      env: { PATH: process.env.PATH ?? "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(1);
    expect(await new Response(proc.stderr).text()).toContain("DATABASE_URL ausente");
  }, 30_000);
});
