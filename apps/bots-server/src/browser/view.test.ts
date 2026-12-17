/**
 * Visão ao vivo (#295): ticket de uso único, curto e preso a workspace, dispositivo e sessão; quadros só para quem
 * pode ver; entrada só de quem controla, em lote e nunca registrada.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { browserViewPath } from "../../../../packages/contracts/src/bots/browser.ts";
import { createEventSocket } from "../events/socket.ts";
import { startServer } from "../server.ts";
import { type BrowserEnv, type BrowserRunner, createBrowserEnv } from "../testing/browser.ts";
import { waitFor } from "../testing/channels.ts";
import { captureLogs } from "../testing/devices.ts";
import { coalesceInput } from "./live.ts";
import { createBrowserViewSocket, MAX_PENDING_VIEW_TICKETS, ViewTickets } from "./view.ts";

const TYPED = "SENTINELA-DIGITADA-91c2";
const PIXELS = Buffer.from("quadro-jpeg-falso").toString("base64");

describe("tickets da visão", () => {
  const ws = crypto.randomUUID();
  const device = crypto.randomUUID();
  const session = crypto.randomUUID();

  test("uso único e preso à sessão: um ticket nunca vale duas tentativas", () => {
    const tickets = new ViewTickets();
    const issued = tickets.issue({ workspaceId: ws, deviceId: device, sessionId: session });
    if (issued === "limit") throw new Error("limite");
    expect(tickets.consume(issued.ticket, session)).toEqual({ workspaceId: ws, deviceId: device });
    expect(tickets.consume(issued.ticket, session)).toBeUndefined();

    const other = tickets.issue({ workspaceId: ws, deviceId: device, sessionId: session });
    if (other === "limit") throw new Error("limite");
    expect(tickets.consume(other.ticket, crypto.randomUUID())).toBeUndefined();
    // Gasto na tentativa errada: nem na sessão certa vale depois.
    expect(tickets.consume(other.ticket, session)).toBeUndefined();
    expect(tickets.consume("curto", session)).toBeUndefined();
  });

  test("expira em 30 s", () => {
    let now = 1_000_000;
    const tickets = new ViewTickets(undefined, () => now);
    const issued = tickets.issue({ workspaceId: ws, deviceId: device, sessionId: session });
    if (issued === "limit") throw new Error("limite");
    expect(Date.parse(issued.expiresAt)).toBe(now + 30_000);
    now += 30_000;
    expect(tickets.consume(issued.ticket, session)).toBeUndefined();
  });

  test("no máximo 5 pendentes por dispositivo; revogar o dispositivo invalida os dele", () => {
    const tickets = new ViewTickets();
    const mine: string[] = [];
    for (let i = 0; i < MAX_PENDING_VIEW_TICKETS; i++) {
      const issued = tickets.issue({ workspaceId: ws, deviceId: device, sessionId: session });
      if (issued === "limit") throw new Error("limite cedo demais");
      mine.push(issued.ticket);
    }
    expect(tickets.issue({ workspaceId: ws, deviceId: device, sessionId: session })).toBe("limit");
    const someoneElse = tickets.issue({ workspaceId: ws, deviceId: crypto.randomUUID(), sessionId: session });
    expect(someoneElse).not.toBe("limit");
    tickets.revokeDevice(device);
    for (const ticket of mine) expect(tickets.consume(ticket, session)).toBeUndefined();
  });

  test("entrada em lote: movimentos seguidos viram o último, menos no arrasto", () => {
    expect(
      coalesceInput([
        { kind: "mouse", type: "move", x: 1, y: 1 },
        { kind: "mouse", type: "move", x: 2, y: 2 },
        { kind: "mouse", type: "down", x: 2, y: 2, button: "left" },
        { kind: "mouse", type: "move", x: 3, y: 3 },
        { kind: "mouse", type: "move", x: 4, y: 4 },
        { kind: "mouse", type: "up", x: 4, y: 4, button: "left" },
        { kind: "mouse", type: "move", x: 5, y: 5 },
        { kind: "mouse", type: "move", x: 6, y: 6 },
      ]),
    ).toEqual([
      { kind: "mouse", type: "move", x: 2, y: 2 },
      { kind: "mouse", type: "down", x: 2, y: 2, button: "left" },
      { kind: "mouse", type: "move", x: 3, y: 3 },
      { kind: "mouse", type: "move", x: 4, y: 4 },
      { kind: "mouse", type: "up", x: 4, y: 4, button: "left" },
      { kind: "mouse", type: "move", x: 6, y: 6 },
    ]);
  });
});

interface Viewer {
  readonly ws: WebSocket;
  readonly messages: Array<{ type: string; [key: string]: unknown }>;
  readonly closed: Promise<number>;
  frames(): number;
}

describe("WSS da visão", () => {
  let env: BrowserEnv;
  let server: Server<unknown>;
  let sockets: WebSocket[] = [];
  let logs: ReturnType<typeof captureLogs>;

  beforeAll(async () => {
    env = await createBrowserEnv();
    const events = createEventSocket({ client: env.client, hub: env.hub, webOrigin: undefined });
    const browserView = createBrowserViewSocket({
      client: env.client,
      hub: env.hub,
      webOrigin: undefined,
      tickets: env.service.tickets,
      live: env.service.live,
      authTimeoutMs: 200,
    });
    server = startServer({ app: env.app, events, browserView, port: 0, hostname: "127.0.0.1" }) as Server<unknown>;
  }, 60_000);
  afterAll(async () => {
    await server.stop(true);
    await env.close();
  });
  beforeEach(async () => {
    await env.client.exec("DELETE FROM browser_handoff; DELETE FROM browser_session;");
    logs = captureLogs();
    sockets = [];
  });
  afterEach(() => {
    for (const ws of sockets) ws.close();
    logs.restore();
    expect(logs.lines.join("\n")).not.toContain(TYPED);
  });

  let counter = 0;
  async function opened(): Promise<{ botId: string; runner: BrowserRunner; sessionId: string }> {
    counter += 1;
    const botId = await env.seedBot(`Visível ${counter}`, [env.personalId]);
    const runner = env.attachRunner(botId);
    const { runId } = await env.seedRun(botId, env.personalId);
    runner.send({ type: "browser.request", runId });
    await env.settle();
    const sessionId = runner.of("browser.granted")[0]?.sessionId as string;
    runner.send({ type: "browser.state", sessionId, state: "active", host: "exemplo.test" });
    await env.settle();
    return { botId, runner, sessionId };
  }

  async function ticket(sessionId: string, token = env.token): Promise<string> {
    const res = await env.request("POST", `/api/v1/browser/${sessionId}/view-tickets`, undefined, { key: null, token });
    expect(res.status).toBe(201);
    return ((await res.json()) as { ticket: string }).ticket;
  }

  function connect(sessionId: string, auth?: string): Viewer {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}${browserViewPath(sessionId)}`);
    sockets.push(ws);
    const messages: Viewer["messages"] = [];
    ws.onmessage = (event) => messages.push(JSON.parse(String(event.data)));
    if (auth !== undefined) ws.onopen = () => ws.send(JSON.stringify({ type: "auth", ticket: auth }));
    const closed = new Promise<number>((resolve) => {
      ws.onclose = (event) => resolve(event.code);
    });
    return { ws, messages, closed, frames: () => messages.filter((m) => m.type === "frame").length };
  }

  async function version(botId: string): Promise<number> {
    const res = await env.request("GET", `/api/v1/bots/${botId}/browser`, undefined, { key: null });
    return ((await res.json()) as { session: { version: number } }).session.version;
  }

  test("com ticket válido assiste: estado, quadros e browser.watch ao runner", async () => {
    const o = await opened();
    const viewer = connect(o.sessionId, await ticket(o.sessionId));
    await waitFor(() => viewer.messages.find((m) => m.type === "state"));
    expect(viewer.messages[0]).toMatchObject({
      type: "state",
      state: "active",
      holder: "bot",
      currentHost: "exemplo.test",
    });
    await waitFor(() => o.runner.of("browser.watch").length > 0);
    expect(o.runner.of("browser.watch")).toMatchObject([{ sessionId: o.sessionId, watching: true }]);

    o.runner.send({ type: "browser.frame", sessionId: o.sessionId, seq: 1, data: PIXELS, width: 1280, height: 800 });
    await waitFor(() => viewer.frames() > 0);
    expect(viewer.messages.find((m) => m.type === "frame")).toMatchObject({ seq: 1, data: PIXELS, mime: "image/jpeg" });

    // Quadro com a sessão de outro bot é descartado.
    const other = await opened();
    other.runner.send({ type: "browser.frame", sessionId: o.sessionId, seq: 2, data: PIXELS, width: 10, height: 10 });
    await Bun.sleep(30);
    expect(viewer.frames()).toBe(1);

    viewer.ws.close();
    await viewer.closed;
    await waitFor(() => o.runner.of("browser.watch").length > 1);
    expect(o.runner.of("browser.watch").at(-1)).toMatchObject({ watching: false });
  });

  test("ticket repetido, de outra sessão, de outro workspace, ausente ou atrasado: 4401", async () => {
    const o = await opened();
    const once = await ticket(o.sessionId);
    const first = connect(o.sessionId, once);
    await waitFor(() => first.messages.length > 0);
    expect(await connect(o.sessionId, once).closed).toBe(4401);

    const other = await opened();
    expect(await connect(other.sessionId, await ticket(o.sessionId)).closed).toBe(4401);

    const [ws] = await env.client.query<{ id: string }>("INSERT INTO workspace (name) VALUES ('Alheio') RETURNING id");
    const foreign = env.service.tickets.issue({
      workspaceId: ws?.id as string,
      deviceId: env.deviceId,
      sessionId: o.sessionId,
    });
    if (foreign === "limit") throw new Error("limite");
    expect(await connect(o.sessionId, foreign.ticket).closed).toBe(4401);

    expect(await connect(o.sessionId).closed).toBe(4401);
    const wrong = connect(o.sessionId);
    wrong.ws.onopen = () => wrong.ws.send(JSON.stringify({ type: "input", event: { kind: "text", text: TYPED } }));
    expect(await wrong.closed).toBe(4401);
  });

  test("dono no controle: só o socket mais recente dele envia entrada e só o dispositivo dele vê quadros", async () => {
    const o = await opened();
    const watcher = connect(o.sessionId, await ticket(o.sessionId, env.token2));
    const older = connect(o.sessionId, await ticket(o.sessionId));
    await waitFor(() => watcher.messages.length > 0 && older.messages.length > 0);

    // Antes de assumir ninguém controla: a entrada é descartada.
    older.ws.send(JSON.stringify({ type: "input", event: { kind: "text", text: TYPED } }));
    await Bun.sleep(30);
    expect(o.runner.of("browser.input")).toHaveLength(0);

    const take = await env.request("POST", `/api/v1/browser/${o.sessionId}/take`, { version: await version(o.botId) });
    expect(take.status).toBe(200);
    await waitFor(() => watcher.messages.some((m) => m.type === "state" && m.holder === "owner"));
    const newer = connect(o.sessionId, await ticket(o.sessionId));
    await waitFor(() => newer.messages.length > 0);

    // O outro dispositivo e o socket antigo não controlam.
    watcher.ws.send(JSON.stringify({ type: "input", event: { kind: "text", text: TYPED } }));
    older.ws.send(JSON.stringify({ type: "input", event: { kind: "text", text: TYPED } }));
    await Bun.sleep(30);
    expect(o.runner.of("browser.input")).toHaveLength(0);

    newer.ws.send(JSON.stringify({ type: "input", event: { kind: "mouse", type: "move", x: 1, y: 1 } }));
    newer.ws.send(JSON.stringify({ type: "input", event: { kind: "mouse", type: "move", x: 5, y: 5 } }));
    newer.ws.send(JSON.stringify({ type: "input", event: { kind: "text", text: TYPED } }));
    await waitFor(() => o.runner.of("browser.input").length >= 2);
    expect(o.runner.of("browser.input").map((f) => f.event)).toEqual([
      { kind: "mouse", type: "move", x: 5, y: 5 },
      { kind: "text", text: TYPED },
    ]);

    o.runner.send({ type: "browser.frame", sessionId: o.sessionId, seq: 7, data: PIXELS, width: 1280, height: 800 });
    await waitFor(() => newer.frames() > 0);
    expect(older.frames()).toBe(1);
    expect(watcher.frames()).toBe(0);

    // A entrada nunca vai para o banco.
    for (const table of ["audit_log", "workspace_event", "browser_session", "browser_handoff", "message"]) {
      const rows = await env.client.query<{ row: string }>(`SELECT row_to_json(t)::text AS row FROM ${table} t`);
      expect(rows.map((r) => r.row).join("\n")).not.toContain(TYPED);
    }
  });

  test("quadro inválido depois de autenticar fecha com 4400; sessão fechada fecha com 4410", async () => {
    const o = await opened();
    const bad = connect(o.sessionId, await ticket(o.sessionId));
    await waitFor(() => bad.messages.length > 0);
    bad.ws.send(JSON.stringify({ type: "input", event: { kind: "text", text: "" } }));
    expect(await bad.closed).toBe(4400);

    const viewer = connect(o.sessionId, await ticket(o.sessionId));
    await waitFor(() => viewer.messages.length > 0);
    const close = await env.request("POST", `/api/v1/browser/${o.sessionId}/close`, {
      version: await version(o.botId),
    });
    expect(close.status).toBe(200);
    expect(await viewer.closed).toBe(4410);
    expect(viewer.messages.at(-1)).toMatchObject({ type: "state", state: "closed" });
  });
});
