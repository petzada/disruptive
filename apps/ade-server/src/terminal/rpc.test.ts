/** `terminal.*` end to end: client → WebSocket → RPC handlers → TerminalManager → real shell. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type AdeClient, createAdeClient, localEndpoint } from "@disruptive/contracts/client";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { loadConfig } from "../config.ts";
import { type RunningServer, startServer } from "../server.ts";
import { isBunTerminalAvailable } from "./BunPtyAdapter.ts";
import { stripAnsi } from "./testing.ts";

// DIAGNÓSTICO TEMPORÁRIO (CI Linux): remover antes do merge.
if (process.env.CI && process.platform !== "win32") {
  console.error(`[diag] loaded ${import.meta.path} at ${new Date().toISOString()}`);
  setTimeout(() => {
    console.error(`[diag] watchdog fired in ${import.meta.path}`);
    process.exit(3);
  }, 240_000).unref();
}

const TOKEN = "ef".repeat(32);
const windows = process.platform === "win32";

let dataDir: string;
let server: RunningServer;
let client: AdeClient;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "disruptive-ade-terminal-rpc-"));
  const config = loadConfig(["--port", "0", "--token", TOKEN, "--data-dir", dataDir], { NODE_ENV: "production" });
  server = await startServer(config);
  client = createAdeClient({ endpoint: localEndpoint(server.port, TOKEN) });
});

afterAll(async () => {
  await client.close();
  await server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe.skipIf(
  !isBunTerminalAvailable() || (process.platform !== "win32" && !!process.env.CI && !process.env.DSR_INNER),
)("terminal.* over RPC", () => {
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
