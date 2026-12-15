import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { loadMigrations } from "./db/migrate.ts";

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

async function fetchWhenUp(url: string, timeoutMs: number): Promise<Response | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return await fetch(url);
    } catch {
      await Bun.sleep(100);
    }
  }
  return undefined;
}

describe("bots-server (processo)", () => {
  let pg: PGlite;
  let socket: PGLiteSocketServer;
  let dbPort: number;

  beforeAll(async () => {
    pg = await PGlite.create({ extensions: { vector } });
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
    const url = `http://127.0.0.1:${port}`;
    const health = Object.assign(
      async () => {
        const res = await fetch(`${url}/healthz`);
        return { status: res.status, body: await res.json() };
      },
      { url },
    );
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
    // Rotas de dispositivos, bots e o WebSocket de eventos estão ligados no processo (#159, #168).
    const base = second.health.url;
    expect((await fetch(`${base}/api/v1/devices`)).status).toBe(401);
    expect((await fetch(`${base}/api/v1/bots`)).status).toBe(401);
    const ws = new WebSocket(`${base.replace("http", "ws")}/api/v1/events`);
    const closed = new Promise<number>((resolve) => ws.addEventListener("close", (e) => resolve(e.code)));
    ws.addEventListener("open", () => ws.send(JSON.stringify({ type: "auth", ticket: "A".repeat(43) })));
    expect(await closed).toBe(4401);
    second.proc.kill();
    await second.proc.exited;

    const rows = await pg.query<{ n: number }>("SELECT count(*)::int AS n FROM schema_migrations");
    expect(rows.rows[0]?.n).toBe(loadMigrations().length);
  }, 90_000);

  async function output(proc: Bun.Subprocess<"ignore", "pipe", "pipe">): Promise<string> {
    return (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  }

  test("URL inválida sai com erro sem expor o valor", async () => {
    const urls = [
      "segredo-total",
      "postgres://app:segredo@db:porta/disruptive",
      "postgres://app:segredo@[::1/disruptive",
      "postgres://app:segredo@/disruptive",
      "mysql://app:segredo@db/disruptive",
    ];
    for (const url of urls) {
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts")], {
        env: { PATH: process.env.PATH ?? "", DATABASE_URL: url, PORT: String(freePort()), HOST: "127.0.0.1" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await proc.exited).toBe(1);
      const text = await output(proc);
      expect(text).toContain("DATABASE_URL");
      expect(text).not.toContain("segredo");
    }
  }, 60_000);

  test("banco recusando conexão: tenta de novo sem expor a URL e segue não pronto", async () => {
    const port = freePort();
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts")], {
      env: {
        PATH: process.env.PATH ?? "",
        DATABASE_URL: `postgres://app:segredo@127.0.0.1:${freePort()}/disruptive`,
        PORT: String(port),
        HOST: "127.0.0.1",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const health = await fetchWhenUp(`http://127.0.0.1:${port}/healthz`, 15_000);
    expect(health?.status).toBe(503);
    expect(await health?.json()).toEqual({ ready: false });
    // Espera ao menos uma nova tentativa registrada.
    await Bun.sleep(2500);
    proc.kill();
    await proc.exited;
    const text = await output(proc);
    expect(text).toContain("tentando de novo");
    expect(text).not.toContain("segredo");
    expect(text).not.toContain("127.0.0.1:");
  }, 60_000);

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
