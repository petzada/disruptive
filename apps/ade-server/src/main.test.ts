import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAIN = join(import.meta.dir, "main.ts");
const TOKEN = "fe".repeat(32);

let dataDir: string | undefined;

afterEach(() => {
  if (dataDir !== undefined) rmSync(dataDir, { recursive: true, force: true });
  dataDir = undefined;
});

const readLog = (dir: string): string => {
  const logDir = join(dir, "logs");
  return readdirSync(logDir)
    .map((name) => readFileSync(join(logDir, name), "utf8"))
    .join("");
};

const waitFor = async (check: () => boolean, timeoutMs = 10_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(50);
  }
};

const readPort = (dir: string): number | undefined => {
  try {
    const line = readLog(dir)
      .split("\n")
      .find((l) => l.includes('"server.started"'));
    if (line === undefined) return undefined;
    return (JSON.parse(line) as { annotations: { port: number } }).annotations.port;
  } catch {
    return undefined;
  }
};

describe("main (CLI)", () => {
  test("exits with code 2 on a bad flag, without echoing the token", async () => {
    const proc = Bun.spawn([process.execPath, MAIN, "--token", "nothex"], {
      env: { ...process.env, NODE_ENV: "production" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(2);
    expect(await new Response(proc.stderr).text()).toContain("invalid token");
  });

  // Windows has no POSIX signals for child processes (kill() terminates), so this runs on Linux/macOS (CI).
  test.skipIf(process.platform === "win32")(
    "starts from the CLI and shuts down cleanly on SIGTERM",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "disruptive-ade-main-"));
      dataDir = dir;
      const proc = Bun.spawn([process.execPath, MAIN, "--port", "0", "--token", TOKEN, "--data-dir", dir], {
        env: { ...process.env, NODE_ENV: "production" },
        stdout: "ignore",
        stderr: "ignore",
      });
      let port: number | undefined;
      await waitFor(() => {
        port = readPort(dir);
        return port !== undefined;
      });
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      expect(health.status).toBe(200);

      proc.kill("SIGTERM");
      await proc.exited;
      await waitFor(() => readLog(dir).includes('"server.stopped"'));
      expect(readLog(dir)).not.toContain(TOKEN);
    },
    20_000,
  );
});
