import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

// Ponta a ponta: o comando real (postgres.js) cria o dono e o servidor real aceita o login.

const ORIGIN = "https://bots.exemplo.test";
const EMAIL = "dono@exemplo.test";
const PASSWORD = "senha-sintetica-1";

function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

describe("bootstrap-owner (processo)", () => {
  let pg: PGlite;
  let socket: PGLiteSocketServer;
  let env: Record<string, string>;

  beforeAll(async () => {
    pg = await PGlite.create({ extensions: { vector } });
    const dbPort = freePort();
    socket = new PGLiteSocketServer({ db: pg, host: "127.0.0.1", port: dbPort });
    await socket.start();
    env = {
      PATH: process.env.PATH ?? "",
      DATABASE_URL: `postgres://postgres:sintetica@127.0.0.1:${dbPort}/postgres`,
      HOST: "127.0.0.1",
      BOTS_WEB_ORIGIN: ORIGIN,
    };
  }, 60_000);

  afterAll(async () => {
    await socket.stop();
    await pg.close();
  });

  async function bootstrap(stdin: string) {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "bootstrap-owner.ts")], {
      env,
      stdin: new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code, output: out + err };
  }

  test("cria o dono pelo stdin, repete sem alterar e o login funciona no servidor", async () => {
    const first = await bootstrap(`${EMAIL}\n${PASSWORD}\n`);
    expect(first.code).toBe(0);
    expect(first.output).toContain("Dono e projeto Pessoal criados");
    for (const secret of [EMAIL, PASSWORD, "sintetica@"]) expect(first.output).not.toContain(secret);
    const before = await pg.query<{ password_hash: string }>("SELECT password_hash FROM member_credential");

    const again = await bootstrap(`outro@exemplo.test\noutra-senha-sintetica\n`);
    expect(again.code).toBe(3);
    expect(again.output).toContain("Nada foi alterado");
    expect((await pg.query("SELECT password_hash FROM member_credential")).rows).toEqual(before.rows);
    expect((await pg.query("SELECT 1 FROM member")).rows).toHaveLength(1);

    const port = freePort();
    const server = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts")], {
      env: { ...env, PORT: String(port) },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const ok = await fetch(`http://127.0.0.1:${port}/healthz`).then(
          (r) => r.ok,
          () => false,
        );
        if (ok) break;
        await Bun.sleep(100);
      }
      const login = (password: string) =>
        fetch(`http://127.0.0.1:${port}/api/v1/session`, {
          method: "POST",
          headers: { origin: ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({ email: EMAIL, password }),
        });
      expect((await login("senha-errada-123")).status).toBe(401);
      expect((await login("outra-senha-sintetica")).status).toBe(401);
      const ok = await login(PASSWORD);
      expect(ok.status).toBe(201);
      expect(ok.headers.get("set-cookie")).toContain("__Host-dsr_session=");
    } finally {
      server.kill();
      await server.exited;
    }
    const logs = (await new Response(server.stdout).text()) + (await new Response(server.stderr).text());
    for (const secret of [EMAIL, PASSWORD, "sintetica@"]) expect(logs).not.toContain(secret);
  }, 120_000);

  test("com dono já criado, sai com 3 antes de ler a entrada", async () => {
    expect((await bootstrap("")).code).toBe(3);
  });
});
