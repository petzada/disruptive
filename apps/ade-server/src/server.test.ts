import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig, SERVER_VERSION } from "./config.ts";
import { type RunningServer, startServer } from "./server.ts";

const TOKEN = "ab".repeat(32);

let dataDir: string;
let server: RunningServer;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "disruptive-ade-test-"));
  // Port 0: the OS picks a free port.
  const config = loadConfig(["--port", "0", "--token", TOKEN, "--data-dir", dataDir], { NODE_ENV: "production" });
  server = await startServer(config);
  // Startup now also creates and migrates the database file, which a slow disk or antivirus can delay.
}, 20_000);

afterAll(async () => {
  await server?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const wsUrl = (token?: string) =>
  `ws://127.0.0.1:${server.port}/ws${token === undefined ? "" : `?token=${encodeURIComponent(token)}`}`;

/** Opens a WebSocket and resolves with "open" or with the failure. */
const connect = (url: string) =>
  new Promise<{ readonly opened: true; readonly ws: WebSocket } | { readonly opened: false }>((resolve) => {
    const ws = new WebSocket(url);
    ws.addEventListener("open", () => resolve({ opened: true, ws }), { once: true });
    ws.addEventListener("error", () => resolve({ opened: false }), { once: true });
  });

describe("ade-server", () => {
  test("listens on loopback on a free port", () => {
    expect(server.port).toBeGreaterThan(0);
    expect(server.url).toBe(`http://127.0.0.1:${server.port}`);
  });

  test("opens the database in the data directory on startup", () => {
    expect(existsSync(join(dataDir, "ade.sqlite"))).toBe(true);
  });

  test("GET /health answers without auth", async () => {
    const response = await fetch(`${server.url}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, version: SERVER_VERSION });
  });

  test("WebSocket with the right token connects (and echoes for now)", async () => {
    const result = await connect(wsUrl(TOKEN));
    expect(result.opened).toBe(true);
    if (!result.opened) return;
    const echoed = new Promise<string>((resolve) =>
      result.ws.addEventListener("message", (event) => resolve(String(event.data)), { once: true }),
    );
    result.ws.send("ping");
    expect(await echoed).toBe("ping");
    result.ws.close();
  });

  test("WebSocket with a wrong token is refused", async () => {
    const result = await connect(wsUrl("cd".repeat(32)));
    expect(result.opened).toBe(false);
  });

  test("GET /ws answers 401 for a wrong, short or missing token", async () => {
    for (const token of ["cd".repeat(32), TOKEN.slice(0, -1), "", undefined]) {
      const response = await fetch(wsUrl(token).replace("ws://", "http://"), {
        headers: { connection: "Upgrade", upgrade: "websocket" },
      });
      expect(response.status).toBe(401);
    }
  });

  test("logs JSON lines to ade-<date>.log, never the token", async () => {
    await fetch(`${server.url}/ws?token=${TOKEN}`);
    const logDir = join(dataDir, "logs");
    const files = readdirSync(logDir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^ade-\d{4}-\d{2}-\d{2}\.log$/);
    const content = readFileSync(join(logDir, files[0] ?? ""), "utf8");
    const lines = content.trim().split("\n");
    expect(lines.length).toBeGreaterThan(0);
    const events = lines.map((line) => JSON.parse(line) as { message: unknown });
    expect(events.map((event) => event.message)).toContain("server.started");
    expect(content).not.toContain(TOKEN);
  });
});
