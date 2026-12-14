import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Server } from "bun";
import postgres from "postgres";
import { bootstrapOwner } from "../auth/bootstrap.ts";
import { createPostgresClient, type SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { startServer } from "../server.ts";
import {
  call,
  captureLogs,
  EMAIL,
  login,
  makeDeviceApp,
  ORIGIN,
  PASSWORD,
  pairDevice,
  type TestApp,
} from "../testing/devices.ts";
import { testHasher } from "../testing/hasher.ts";
import { CLOSE_UNAUTHORIZED, createEventSocket, type EventSocketData } from "./socket.ts";

// Regressão da revogação com o driver de produção (postgres.js) falando com um Postgres 17 real (PGlite servido por
// socket, num processo filho: ver `testing/pglite-socket-server.ts`). Os outros testes usam o PGlite direto, que serializa parâmetros de outro jeito: um `$n::jsonb` com
// string passava lá e falhava aqui com `workspace_event_data_check`, desfazendo a revogação.

function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

interface Socket {
  ws: WebSocket;
  frames: Array<Record<string, unknown>>;
  closed: Promise<number>;
}

describe("revogação ponta a ponta com postgres.js", () => {
  let database: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
  let client: SqlClient | undefined;
  let app: TestApp;
  let hub: ReturnType<typeof makeDeviceApp>["hub"];
  let server: Server<EventSocketData>;
  let logs: ReturnType<typeof captureLogs>;
  const sockets: WebSocket[] = [];
  const secrets: string[] = [PASSWORD, EMAIL];

  beforeAll(async () => {
    const port = freePort();
    database = Bun.spawn(
      [process.execPath, join(import.meta.dir, "..", "testing", "pglite-socket-server.ts"), String(port)],
      {
        env: { PATH: process.env.PATH ?? "" },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const reader = database.stdout.getReader();
    let seen = "";
    while (!seen.includes("ready")) {
      const { done, value } = await reader.read();
      if (done) throw new Error("o banco de teste não subiu");
      seen += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    // Uma conexão: o PGlite é uma sessão só, e transações de conexões diferentes se misturariam nela.
    const sql = postgres(`postgres://postgres:sintetica@127.0.0.1:${port}/postgres`, { max: 1, onnotice: () => {} });
    client = createPostgresClient(sql);
    await migrate(client);
    const owner = await bootstrapOwner(client, { email: EMAIL, password: PASSWORD }, testHasher);
    if (owner.status !== "created") throw new Error("bootstrap");
  }, 60_000);

  // Encerra o que subiu, mesmo se o beforeAll falhou no meio.
  afterAll(async () => {
    await client?.close().catch(() => {});
    if (database !== undefined) {
      database.stdin.end();
      database.kill();
      await database.exited;
    }
  }, 30_000);

  afterEach(async () => {
    for (const ws of sockets) ws.close();
    await server?.stop(true);
    logs?.restore();
    const all = logs?.lines.join("\n") ?? "";
    for (const secret of secrets) expect(all).not.toContain(secret);
  });

  function connect(): Socket {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/api/v1/events`);
    sockets.push(ws);
    const frames: Array<Record<string, unknown>> = [];
    ws.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data)) as Record<string, unknown>));
    const closed = new Promise<number>((resolve) => ws.addEventListener("close", (event) => resolve(event.code)));
    return { ws, frames, closed };
  }

  async function ticketFor(token: string): Promise<string> {
    const res = await call(app, "POST", "/api/v1/events/tickets", { bearer: token });
    expect(res.status).toBe(201);
    const { ticket } = (await res.json()) as { ticket: string };
    secrets.push(ticket);
    return ticket;
  }

  async function openSocket(ticket: string, afterSeq: number): Promise<Socket> {
    const socket = connect();
    await new Promise<void>((resolve) => socket.ws.addEventListener("open", () => resolve()));
    socket.ws.send(JSON.stringify({ type: "auth", ticket, afterSeq }));
    return socket;
  }

  async function until(check: () => boolean, timeoutMs = 3000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (check()) return true;
      await Bun.sleep(20);
    }
    return check();
  }

  test("dono revoga A: 204, token 401, socket e ticket 4401, B recebe device.revoked com data objeto", async () => {
    if (client === undefined) throw new Error("sem banco");
    const db = client;
    logs = captureLogs();
    ({ app, hub } = makeDeviceApp(db));
    server = startServer({
      app,
      events: createEventSocket({ client: db, hub, webOrigin: ORIGIN }),
      port: 0,
      hostname: "127.0.0.1",
    });
    const cookie = await login(app);
    secrets.push(cookie.split("=")[1] ?? "");
    const a = await pairDevice(app, cookie, "Notebook A");
    const b = await pairDevice(app, cookie, "Notebook B", "pwa");
    secrets.push(a.token, b.token);

    const socketA = await openSocket(await ticketFor(a.token), 0);
    const socketB = await openSocket(await ticketFor(b.token), 0);
    expect(await until(() => hub.count(a.deviceId) === 1 && hub.count(b.deviceId) === 1)).toBe(true);
    const extraTicket = await ticketFor(a.token);

    const revoked = await call(app, "DELETE", `/api/v1/devices/${a.deviceId}`, { cookie, origin: ORIGIN });
    expect(revoked.status).toBe(204);

    // A gravação ficou: dispositivo revogado, ticket encerrado e evento com data objeto no banco.
    const [state] = await db.query<{ revoked: boolean; pending: number; data_type: string; data: unknown }>(
      `SELECT (SELECT revoked_at IS NOT NULL FROM device WHERE id = $1) AS revoked,
              (SELECT count(*)::int FROM event_ticket WHERE device_id = $1 AND consumed_at IS NULL) AS pending,
              (SELECT jsonb_typeof(data) FROM workspace_event ORDER BY seq DESC LIMIT 1) AS data_type,
              (SELECT data FROM workspace_event ORDER BY seq DESC LIMIT 1) AS data`,
      [a.deviceId],
    );
    expect(state).toEqual({ revoked: true, pending: 0, data_type: "object", data: { deviceId: a.deviceId } });

    expect((await call(app, "GET", "/api/v1/devices", { bearer: a.token })).status).toBe(401);
    expect(await socketA.closed).toBe(CLOSE_UNAUTHORIZED);
    const late = await openSocket(extraTicket, 0);
    expect(await late.closed).toBe(CLOSE_UNAUTHORIZED);

    // B segue aberto e recebe o evento, ao vivo e num replay a partir do cursor.
    expect(await until(() => socketB.frames.some((f) => f.type === "device.revoked"))).toBe(true);
    const live = socketB.frames.find((f) => f.type === "device.revoked");
    expect(live?.data).toEqual({ deviceId: a.deviceId });
    expect(typeof live?.seq).toBe("number");
    expect(socketB.ws.readyState).toBe(WebSocket.OPEN);

    const replay = await openSocket(await ticketFor(b.token), (live?.seq as number) - 1);
    expect(await until(() => replay.frames.length === 1)).toBe(true);
    expect(replay.frames[0]).toEqual({
      v: 1,
      eventId: live?.eventId,
      seq: live?.seq,
      type: "device.revoked",
      at: expect.any(String),
      data: { deviceId: a.deviceId },
    });
    expect((await call(app, "GET", "/api/v1/devices", { bearer: b.token })).status).toBe(200);
  }, 30_000);
});
