/** `terminal.*` end to end: client → WebSocket → RPC handlers → TerminalManager → real shell. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type AdeClient, createAdeClient, localEndpoint } from "@disruptive/contracts/client";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { loadConfig } from "../config.ts";
import { ProviderAdapter } from "../provider/ProviderAdapter.ts";
import { type RunningServer, startServer } from "../server.ts";
import { TitleGenerator } from "../textGeneration/TitleGenerator.ts";
import { isBunTerminalAvailable } from "./BunPtyAdapter.ts";
import { stripAnsi } from "./testing.ts";

const TOKEN = "ef".repeat(32);
const windows = process.platform === "win32";

/** No real model nor CLI: the threads of these tests never reach an agent. */
const fakeTitles = Layer.succeed(TitleGenerator, TitleGenerator.of({ generate: () => Effect.succeed("Título fixo") }));
const fakeProvider = Layer.succeed(
  ProviderAdapter,
  ProviderAdapter.of({
    provider: "claude",
    status: async () => ({
      claude: { installed: false, loggedIn: false, outdated: false, minVersion: "2.1.326" },
      git: { installed: true, version: "2.52.0" },
    }),
    open: () => {
      throw new Error("not installed");
    },
  }),
);

let dataDir: string;
let server: RunningServer;
let client: AdeClient;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "disruptive-ade-terminal-rpc-"));
  const config = loadConfig(["--port", "0", "--token", TOKEN, "--data-dir", dataDir], { NODE_ENV: "production" });
  server = await startServer(config, { titleGenerator: fakeTitles, provider: fakeProvider });
  client = createAdeClient({ endpoint: localEndpoint(server.port, TOKEN) });
});

afterAll(async () => {
  await client.close();
  await server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe.skipIf(!isBunTerminalAvailable())("terminal.* over RPC", () => {
  test("create, subscribe, write, see the output, list and close", async () => {
    let text = "";
    // Subscribe before creating, so no output is missed.
    const seen = client.run((rpc) =>
      rpc["terminal.subscribe"]({}).pipe(
        Stream.takeUntil((event) => {
          if (event.type === "terminal.output") text = stripAnsi(text + event.data);
          return /RPC_OK\r?\n/.test(text);
        }),
        Stream.runDrain,
      ),
    );
    await Bun.sleep(300);

    const terminal = await client.run((rpc) => rpc["terminal.create"]({ cwd: dataDir, cols: 100, rows: 30 }));
    expect(terminal).toMatchObject({ cwd: dataDir, cols: 100, rows: 30, status: "running" });
    const command = windows ? "echo ('RPC' + '_OK')" : "echo RPC''_OK";
    await client.run((rpc) => rpc["terminal.write"]({ id: terminal.id, data: `${command}\r` }));
    await seen;

    await client.run((rpc) => rpc["terminal.resize"]({ id: terminal.id, cols: 90, rows: 20 }));
    const listed = await client.run((rpc) => rpc["terminal.list"]({}));
    expect(listed).toEqual([expect.objectContaining({ id: terminal.id, cols: 90, rows: 20 })]);

    expect(await client.run((rpc) => rpc["terminal.close"]({ id: terminal.id }))).toEqual({});
    expect(await client.run((rpc) => rpc["terminal.list"]({}))).toEqual([]);
  }, 60_000);

  test("without cwd, threadId opens the terminal in the thread's folder; cwd still wins", async () => {
    const folder = join(dataDir, "workspace", "terminal-thread");
    mkdirSync(folder, { recursive: true });
    const project = await client.run((rpc) => rpc["project.addFolder"]({ path: folder }));
    const thread = await client.run((rpc) => rpc["thread.create"]({ projectId: project.id, mode: "folder" }));
    expect(thread.workspace).toMatchObject({ kind: "folder", path: project.path });

    const inThread = await client.run((rpc) => rpc["terminal.create"]({ threadId: thread.id }));
    expect(inThread.cwd).toBe(project.path);
    const explicit = await client.run((rpc) => rpc["terminal.create"]({ threadId: thread.id, cwd: dataDir }));
    expect(explicit.cwd).toBe(dataDir);
    const missing = await client.run((rpc) => Effect.flip(rpc["terminal.create"]({ threadId: "no-such-thread" })));
    expect(missing._tag).toBe("NotFound");

    for (const id of [inThread.id, explicit.id]) await client.run((rpc) => rpc["terminal.close"]({ id }));
  }, 60_000);

  test("terminal.subscribe starts with a snapshot of the recent output", async () => {
    const terminal = await client.run((rpc) => rpc["terminal.create"]({ cwd: dataDir }));
    const command = windows ? "echo ('SNAP' + '_OK')" : "echo SNAP''_OK";
    await client.run((rpc) => rpc["terminal.write"]({ id: terminal.id, data: `${command}\r` }));

    // Each new subscriber (a reloaded page) gets the output so far before anything live.
    const firstEvent = () => client.run((rpc) => rpc["terminal.subscribe"]({}).pipe(Stream.take(1), Stream.runCollect));
    let snapshot = "";
    for (let i = 0; i < 100 && !/SNAP_OK\r?\n/.test(snapshot); i++) {
      const [first] = await firstEvent();
      // Before the shell printed anything there is no snapshot yet: the first event is live.
      if (first?.type === "terminal.snapshot") {
        expect(first.id).toBe(terminal.id);
        snapshot = stripAnsi(first.data);
      }
      if (!/SNAP_OK\r?\n/.test(snapshot)) await Bun.sleep(100);
    }
    expect(snapshot).toMatch(/SNAP_OK\r?\n/);
    await client.run((rpc) => rpc["terminal.close"]({ id: terminal.id }));
  }, 60_000);

  test("typed errors: NotFound for an unknown id, NotAFolder for a missing cwd", async () => {
    const errors = await client.run((rpc) =>
      Effect.all([
        Effect.flip(rpc["terminal.write"]({ id: "missing", data: "x" })),
        Effect.flip(rpc["terminal.close"]({ id: "missing" })),
        Effect.flip(rpc["terminal.create"]({ cwd: join(dataDir, "nope") })),
      ]),
    );
    expect(errors.map((error) => error._tag)).toEqual(["NotFound", "NotFound", "NotAFolder"]);
  }, 30_000);
});
