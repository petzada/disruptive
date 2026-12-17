// Ponte entre a API e a entrada de máquina (#337): dois processos ligados pelo socket Unix privado, runners simulados
// no socket de máquina. A API (bridge.fixture.ts) roda num processo à parte, com o único MachineChannel.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bridgePaths, ChannelBridgeClient, serveChannelBridge } from "./bridge.ts";
import { type ChannelEvent, MachineChannel } from "./channel.ts";
import { CredentialStore } from "./credentials.ts";
import { CLOSE_RETRY, createMachineSocket, type MachineSocketData } from "./socket.ts";

const BOT_A = "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9";
const BOT_B = "6f7a8b9c-0d1e-4f2a-b3c4-d5e6f7a8b9c0";
const PROJECT = "3b1f5e2d-4c6a-4d8e-9f0a-1b2c3d4e5f60";
const FIXTURE = join(import.meta.dir, "bridge.fixture.ts");
const TOOLS = [{ name: "echo", description: "Devolve os argumentos.", inputSchema: { type: "object" } }];

const uuid = () => crypto.randomUUID();
const until = async <T>(fn: () => T | undefined, what: string, timeoutMs = 5_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timeout: ${what}`);
    await Bun.sleep(10);
  }
};

/** Vista solta de um quadro ou evento JSON, só para as asserções. */
interface Json {
  readonly [key: string]: unknown;
  readonly evt?: string;
  readonly type?: string;
  readonly seq?: number;
  readonly runId?: string;
  readonly sessionId?: string;
  readonly botId?: string;
  readonly payload?: Record<string, unknown>;
}

/** O processo da API: stdin para comandos, stdout com o que o canal viu. */
class Api {
  readonly events: Json[] = [];
  private nextId = 1;
  private constructor(readonly proc: ReturnType<typeof Bun.spawn<"pipe", "pipe", "inherit">>) {}

  static async start(control: string): Promise<Api> {
    const proc = Bun.spawn(["bun", FIXTURE, control], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const api = new Api(proc);
    void api.read();
    await until(() => api.events.find((e) => e.evt === "listening"), "API ouvindo");
    return api;
  }

  private async read(): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of this.proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        this.events.push(JSON.parse(buffer.slice(0, end)));
        buffer = buffer.slice(end + 1);
      }
    }
  }

  async call(command: Json): Promise<unknown> {
    const id = this.nextId++;
    this.proc.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
    this.proc.stdin.flush();
    return (await until(() => this.events.find((e) => e.evt === "res" && e.id === id), `resposta ${command.cmd}`))
      .value;
  }

  of(evt: string): Json[] {
    return this.events.filter((e) => e.evt === evt);
  }

  async kill(): Promise<void> {
    this.proc.kill();
    await this.proc.exited;
  }
}

/** Um runner simulado: WebSocket no socket de máquina, com a própria credencial. */
interface Runner {
  ws: WebSocket;
  frames: Json[];
  closed: Promise<number>;
  seq: number;
  send(frame: Json): void;
}

function dial(url: string): Promise<Runner> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const frames: Json[] = [];
    let onClose: (code: number) => void = () => {};
    const closed = new Promise<number>((r) => {
      onClose = r;
    });
    ws.addEventListener("message", (e) => frames.push(JSON.parse(String(e.data))));
    ws.addEventListener("close", (e) => onClose(e.code));
    ws.addEventListener("error", () => reject(new Error("ws")));
    ws.addEventListener("open", () =>
      resolve({ ws, frames, closed, seq: 0, send: (frame) => ws.send(JSON.stringify(frame)) }),
    );
  });
}

let dir: string;
let api: Api | undefined;
let stops: Array<() => void | Promise<void>> = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bridge-"));
});

afterEach(async () => {
  for (const stop of stops.reverse()) await stop();
  stops = [];
  await api?.kill();
  api = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** A entrada de máquina real (credenciais, hello, endereço), com a ponte no lugar do canal local. */
function machine(control: string) {
  const store = new CredentialStore();
  const logs: string[] = [];
  const bridge: ChannelBridgeClient = new ChannelBridgeClient({
    ...bridgePaths(control),
    instances: () => store.liveInstances(),
    onDown: () => socket.dropAll("bridge_down"),
    retryMs: 20,
    requestTimeoutMs: 2_000,
    log: (_l, m) => logs.push(m),
  });
  const socket = createMachineSocket({ store, heartbeatMs: 5_000, helloTimeoutMs: 2_000, channel: bridge });
  const server = Bun.serve<MachineSocketData>({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, srv) => socket.upgrade(req, srv) ?? new Response(null, { status: 404 }),
    websocket: socket.websocket,
  });
  bridge.start();
  stops.push(
    () => bridge.stop(),
    () => void server.stop(true),
  );
  const url = `ws://127.0.0.1:${server.port}/api/machines/connect`;
  return {
    store,
    bridge,
    logs,
    url,
    /** Uma instância ativa do bot e seu runner já em `ready`. */
    async runner(botId: string, instance?: { instanceId: string; credential: string }, lastAck = 0) {
      const issued = instance ?? store.issue(botId);
      if (!instance) store.activate(issued.instanceId, "127.0.0.1");
      const r = await dial(url);
      r.send({ v: 1, type: "hello", instanceId: issued.instanceId, credential: issued.credential, lastAck });
      await until(() => r.frames.find((f) => f.type === "ready"), "ready");
      return Object.assign(r, { instance: issued });
    },
  };
}

const run = (tools = TOOLS) => ({
  runId: uuid(),
  sessionId: uuid(),
  projectId: PROJECT,
  instructions: "prefixo",
  brain: { kind: "claude" as const, model: "claude-sonnet-5-5" },
  tools,
});

const session = (r: Runner, type: string, runId: string, sessionId: string, payload: Json) => {
  r.seq += 1;
  r.send({ v: 1, id: uuid(), seq: r.seq, type, runId, sessionId, payload });
};

describe("ponte API ↔ entrada de máquina (dois processos)", () => {
  test(
    "turno com ferramentas, decisão, browser e isolamento entre bots",
    async () => {
      const control = join(dir, "control.sock");
      api = await Api.start(control);
      const m = machine(control);
      await until(() => (m.bridge.up ? true : undefined), "ponte de pé");
      expect(await api.call({ cmd: "connected" })).toBe(true);

      const a = await m.runner(BOT_A);
      const b = await m.runner(BOT_B);

      // Turno: session.start (com as ferramentas) e message chegam só ao runner do bot A.
      const turn = run();
      expect(await api.call({ cmd: "start", botId: BOT_A, run: turn })).toEqual({ ok: true, duplicate: false });
      const messageId = uuid();
      expect(
        await api.call({
          cmd: "message",
          botId: BOT_A,
          runId: turn.runId,
          sessionId: turn.sessionId,
          messageId,
          text: "oi",
        }),
      ).toEqual({ ok: true, duplicate: false });
      const start = await until(() => a.frames.find((f) => f.type === "session.start"), "session.start");
      expect(start).toMatchObject({ seq: 1, runId: turn.runId, sessionId: turn.sessionId });
      expect(start.payload?.tools).toEqual(TOOLS);
      expect(start.payload?.projectId).toBe(PROJECT);
      const message = await until(() => a.frames.find((f) => f.type === "message"), "message");
      expect(message).toMatchObject({ seq: 2, payload: { messageId, text: "oi" } });
      a.send({ v: 1, type: "ack", seq: 2 });

      // Decisão de ferramenta: pedida pelo runner A, decidida na API, devolvida ao runner A.
      const callId = uuid();
      session(a, "tool.request", turn.runId, turn.sessionId, { callId, name: "echo", args: { x: 1 } });
      const result = await until(() => a.frames.find((f) => f.type === "tool.result"), "tool.result");
      expect(result).toMatchObject({
        seq: 3,
        runId: turn.runId,
        payload: { callId, outcome: "allowed", result: { echoed: { x: 1 } } },
      });
      expect(a.frames.some((f) => f.type === "ack" && f.seq === 1)).toBe(true);
      expect(api.of("tool")).toEqual([{ evt: "tool", botId: BOT_A, runId: turn.runId, callId, name: "echo" }]);

      // Ferramenta do browser autorizada para o runner executar.
      const browserCall = uuid();
      session(a, "tool.request", turn.runId, turn.sessionId, { callId: browserCall, name: "browser.open", args: {} });
      const local = await until(
        () => a.frames.find((f) => f.type === "tool.result" && f.payload?.callId === browserCall),
        "tool.result do browser",
      );
      expect(local.payload).toEqual({ callId: browserCall, outcome: "allowed", executeLocally: true });

      // Quadros do browser nos dois sentidos, ligados ao bot da instância autenticada.
      const browserSession = uuid();
      expect(
        await api.call({
          cmd: "browser",
          botId: BOT_A,
          command: { type: "browser.granted", sessionId: browserSession },
        }),
      ).toBe(true);
      const granted = await until(() => a.frames.find((f) => f.type === "browser.granted"), "browser.granted");
      expect(granted.sessionId).toBe(browserSession);
      a.send({
        v: 1,
        id: uuid(),
        type: "browser.state",
        sessionId: browserSession,
        state: "active",
        host: "example.com",
      });
      const state = await until(() => api?.of("control")[0], "browser.state na API");
      expect(state.botId).toBe(BOT_A);
      expect(state.frame).toMatchObject({ type: "browser.state", sessionId: browserSession, state: "active" });

      // Isolamento: o runner B não vê nada do bot A, e um quadro dele para o turno de A é descartado sem decisão.
      session(b, "tool.request", turn.runId, turn.sessionId, { callId: uuid(), name: "echo", args: {} });
      await until(() => b.frames.find((f) => f.type === "ack" && f.seq === 1), "ack do runner B");
      expect(api.of("tool").map((e) => e.botId)).toEqual([BOT_A, BOT_A]);
      expect(b.frames.map((f) => f.type)).toEqual(["ready", "ack"]);
      expect(await api.call({ cmd: "browser", botId: BOT_B, command: { type: "browser.profile.clear" } })).toBe(true);
      await until(() => b.frames.find((f) => f.type === "browser.profile.clear"), "quadro do browser de B");
      expect(a.frames.some((f) => f.type === "browser.profile.clear")).toBe(false);

      // Fim do turno: delta e done chegam ao canal da API com o bot certo.
      session(a, "delta", turn.runId, turn.sessionId, { offset: 0, text: "olá" });
      session(a, "done", turn.runId, turn.sessionId, {});
      await until(() => api?.of("channel").find((e) => (e.event as ChannelEvent).type === "done"), "done na API");
      const events = api.of("channel").map((e) => e.event as ChannelEvent);
      expect(events.map((e) => [e.type, e.botId])).toEqual([
        ["delta", BOT_A],
        ["done", BOT_A],
      ]);
      a.ws.close();
      b.ws.close();
    },
    { timeout: 30_000 },
  );

  test(
    "ponte caída fecha os runners com 'tente de novo', recusa hello e volta sozinha",
    async () => {
      const control = join(dir, "control.sock");
      api = await Api.start(control);
      const m = machine(control);
      await until(() => (m.bridge.up ? true : undefined), "ponte de pé");
      const a = await m.runner(BOT_A);

      // A API cai: o runner é fechado com 1013 e nada é aceito enquanto a ponte estiver fora.
      await api.kill();
      api = undefined;
      expect(await a.closed).toBe(CLOSE_RETRY);
      await until(() => (m.bridge.up ? undefined : true), "ponte caída");
      const early = await dial(m.url);
      early.send({
        v: 1,
        type: "hello",
        instanceId: a.instance.instanceId,
        credential: a.instance.credential,
        lastAck: 0,
      });
      expect(await early.closed).toBe(CLOSE_RETRY);

      // A API volta (token novo): a ponte se reconecta sozinha e o runner retoma com a mesma instância.
      api = await Api.start(control);
      await until(() => (m.bridge.up ? true : undefined), "ponte de volta");
      expect(await api.call({ cmd: "connected" })).toBe(true);
      const again = await m.runner(BOT_A, a.instance);
      const turn = run();
      expect(await api.call({ cmd: "start", botId: BOT_A, run: turn })).toEqual({ ok: true, duplicate: false });
      const start = await until(() => again.frames.find((f) => f.type === "session.start"), "turno depois da volta");
      expect(start.runId).toBe(turn.runId);
      again.ws.close();
    },
    { timeout: 30_000 },
  );
});

describe("ponte: autenticação e estado", () => {
  test("token errado nunca liga o canal", async () => {
    const paths = bridgePaths(join(dir, "control.sock"));
    const channel = new MachineChannel();
    const server = await serveChannelBridge({ channel, ...paths, authTimeoutMs: 500 });
    stops.push(() => server.stop());
    const sock = connect(paths.socketPath);
    const received: string[] = [];
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => received.push(chunk));
    const closed = new Promise<void>((resolve) => sock.on("close", () => resolve()));
    sock.on("error", () => {});
    sock.write(`${JSON.stringify({ t: "auth", token: "0".repeat(64) })}\n`);
    sock.write(
      `${JSON.stringify({ t: "attach", req: 1, conn: uuid(), botId: BOT_A, instanceId: uuid(), lastAck: 0 })}\n`,
    );
    await closed;
    expect(received.join("")).toBe("");
    expect(server.connected()).toBe(false);
    expect(channel.available(BOT_A)).toBe(false);
  });

  test("entrada de máquina reiniciada: a API encerra como perdidos os turnos das instâncias que ela não conhece", async () => {
    const control = join(dir, "control.sock");
    const channel = new MachineChannel();
    const events: ChannelEvent[] = [];
    channel.subscribe((e) => void events.push(e));
    const server = await serveChannelBridge({ channel, ...bridgePaths(control) });
    stops.push(() => server.stop());

    const first = machine(control);
    await until(() => (first.bridge.up ? true : undefined), "primeira ponte");
    const a = await first.runner(BOT_A);
    const turn = run([]);
    expect(channel.startRun(BOT_A, turn)).toEqual({ ok: true, duplicate: false });
    const start = await until(() => a.frames.find((f) => f.type === "session.start"), "session.start");
    expect(start.payload?.tools).toBeUndefined();

    // Outra entrada (reiniciada, sem as credenciais antigas) assume a ponte: a anterior é desligada.
    first.bridge.stop();
    const second = machine(control);
    await until(() => (second.bridge.up ? true : undefined), "segunda ponte");
    await until(() => events.find((e) => e.type === "lost"), "turno perdido");
    expect(events).toEqual([{ type: "lost", botId: BOT_A, runId: turn.runId, sessionId: turn.sessionId }]);
    expect(channel.available(BOT_A)).toBe(false);
  });

  test("token gravado só para o dono do arquivo e regravado a cada início", async () => {
    const paths = bridgePaths(join(dir, "control.sock"));
    writeFileSync(paths.tokenPath, "antigo");
    const server = await serveChannelBridge({ channel: new MachineChannel(), ...paths });
    stops.push(() => server.stop());
    const token = await Bun.file(paths.tokenPath).text();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== "win32") {
      expect(statSync(paths.tokenPath).mode & 0o777).toBe(0o600);
      expect(statSync(paths.socketPath).mode & 0o777).toBe(0o600);
    }
  });
});
