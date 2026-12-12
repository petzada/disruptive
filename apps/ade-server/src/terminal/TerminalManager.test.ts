/** The manager over a fake PTY: batching, state, errors and environment, with no real shell. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { PtyAdapter, type PtyExitEvent, type PtyProcess, type PtySpawnInput } from "./PtyAdapter.ts";
import { exitCodeOf, layer, type TerminalManagerOptions } from "./TerminalManager.ts";
import { type Harness, makeHarness } from "./testing.ts";

// DIAGNÓSTICO TEMPORÁRIO (CI Linux): remover antes do merge.
if (process.env.CI && process.platform !== "win32") {
  console.error(`[diag] loaded ${import.meta.path} at ${new Date().toISOString()}`);
  setTimeout(() => {
    console.error(`[diag] watchdog fired in ${import.meta.path}`);
    process.exit(3);
  }, 240_000).unref();
}

interface FakePty extends PtyProcess {
  readonly input: PtySpawnInput;
  readonly written: string[];
  readonly sizes: Array<[number, number]>;
  killed: boolean;
  emit(data: string): void;
  exit(event: PtyExitEvent): void;
}

function fakeAdapter() {
  const spawned: FakePty[] = [];
  let nextPid = 1000;
  const adapter = PtyAdapter.of({
    spawn: (input) =>
      Effect.sync(() => {
        const data = new Set<(d: string) => void>();
        const exits = new Set<(e: PtyExitEvent) => void>();
        const pty: FakePty = {
          input,
          pid: nextPid++,
          written: [],
          sizes: [],
          killed: false,
          write: (d) => pty.written.push(d),
          resize: (cols, rows) => pty.sizes.push([cols, rows]),
          kill: async () => {
            if (pty.killed) return;
            pty.killed = true;
            pty.exit({ exitCode: null, signal: "SIGTERM" });
          },
          onData: (cb) => {
            data.add(cb);
            return () => data.delete(cb);
          },
          onExit: (cb) => {
            exits.add(cb);
            return () => exits.delete(cb);
          },
          emit: (d) => {
            for (const cb of data) cb(d);
          },
          exit: (e) => {
            for (const cb of exits) cb(e);
          },
        };
        spawned.push(pty);
        return pty;
      }),
  });
  return { spawned, layer: Layer.succeed(PtyAdapter, adapter) };
}

describe("TerminalManager (fake PTY)", () => {
  let dir: string;
  let fake: ReturnType<typeof fakeAdapter>;
  let harness: Harness;

  const start = async (options: TerminalManagerOptions = {}) => {
    harness = await makeHarness(
      layer({ shell: { shell: "fake-shell", args: ["-x"] }, defaultCwd: dir, ...options }).pipe(
        Layer.provide(fake.layer),
      ),
    );
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dsr-term-unit-"));
    fake = fakeAdapter();
  });

  afterEach(async () => {
    await harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  test("create returns the Terminal model, titled after the folder", async () => {
    await start();
    const terminal = await harness.run(harness.manager.create());
    expect(terminal).toEqual({
      id: expect.any(String),
      title: dir.split(/[\\/]/).at(-1) as string,
      cwd: dir,
      cols: 120,
      rows: 30,
      status: "running",
    });
    expect(fake.spawned[0]?.input).toMatchObject({ shell: "fake-shell", args: ["-x"], cwd: dir, cols: 120, rows: 30 });
  });

  test("the environment is inherited without the server's own variables", async () => {
    await start({ env: { PATH: "/bin", ADE_TOKEN: "s3cr3t", ade_port: "1", DISRUPTIVE_X: "y", TERM: "dumb" } });
    await harness.run(harness.manager.create());
    const env = fake.spawned[0]?.input.env ?? {};
    expect(env.PATH).toBe("/bin");
    expect(env.TERM).toBe("xterm-256color");
    expect(env.COLORTERM).toBe("truecolor");
    expect(Object.keys(env).filter((k) => /^(ade|disruptive)_/i.test(k))).toEqual([]);
    expect(Object.values(env)).not.toContain("s3cr3t");
  });

  test("output is batched into one event per window", async () => {
    await start({ flushIntervalMs: 20 });
    const terminal = await harness.run(harness.manager.create());
    const pty = fake.spawned[0] as FakePty;
    for (let i = 0; i < 100; i++) pty.emit(`${i},`);
    await harness.waitFor(terminal.id, /99,$/);
    const outputs = harness.events.filter((e) => e.type === "terminal.output");
    expect(outputs).toHaveLength(1);
  });

  test("a large burst is flushed without waiting for the window", async () => {
    await start({ flushIntervalMs: 60_000, maxBufferedBytes: 1024 });
    const terminal = await harness.run(harness.manager.create());
    (fake.spawned[0] as FakePty).emit("x".repeat(2048));
    await harness.waitFor(terminal.id, /x{2048}/, { timeoutMs: 2_000 });
  });

  test("write and resize reach the PTY; resize updates the model and is clamped", async () => {
    await start();
    const terminal = await harness.run(harness.manager.create());
    const pty = fake.spawned[0] as FakePty;
    await harness.run(harness.manager.write(terminal.id, "ls\r"));
    await harness.run(harness.manager.resize(terminal.id, 90, 0));
    expect(pty.written).toEqual(["ls\r"]);
    expect(pty.sizes).toEqual([[90, 1]]);
    expect(await harness.run(harness.manager.get(terminal.id))).toMatchObject({ cols: 90, rows: 1 });
  });

  test("exit flushes pending output, then reports the exit code", async () => {
    await start({ flushIntervalMs: 60_000 });
    const terminal = await harness.run(harness.manager.create());
    const pty = fake.spawned[0] as FakePty;
    pty.emit("bye");
    pty.exit({ exitCode: 3, signal: null });
    expect(await harness.waitForExit(terminal.id)).toBe(3);
    expect(harness.events.map((e) => e.type)).toEqual(["terminal.output", "terminal.exited"]);
    expect(await harness.run(harness.manager.get(terminal.id))).toMatchObject({ status: "exited", exitCode: 3 });
  });

  test("close kills the process and forgets the terminal", async () => {
    await start();
    const terminal = await harness.run(harness.manager.create());
    await harness.run(harness.manager.close(terminal.id));
    expect(fake.spawned[0]?.killed).toBe(true);
    expect(await harness.run(harness.manager.list)).toEqual([]);
    expect(await harness.waitForExit(terminal.id)).toBe(143);
  });

  test("unknown ids fail with NotFound; a missing folder with NotAFolder", async () => {
    await start();
    const errors = await harness.run(
      Effect.all([
        Effect.flip(harness.manager.write("nope", "x")),
        Effect.flip(harness.manager.resize("nope", 1, 1)),
        Effect.flip(harness.manager.close("nope")),
        Effect.flip(harness.manager.create({ cwd: join(dir, "missing") })),
      ]),
    );
    expect(errors.map((e) => e._tag)).toEqual(["NotFound", "NotFound", "NotFound", "NotAFolder"]);
    expect(fake.spawned).toHaveLength(0);
  });

  test("shutting down kills every terminal", async () => {
    await start();
    await harness.run(Effect.all([harness.manager.create(), harness.manager.create()]));
    await harness.dispose();
    expect(fake.spawned.map((p) => p.killed)).toEqual([true, true]);
  });
});

describe("exitCodeOf", () => {
  test("keeps a real exit code and maps signals to 128 + n", () => {
    expect(exitCodeOf({ exitCode: 7, signal: null })).toBe(7);
    expect(exitCodeOf({ exitCode: null, signal: "SIGTERM" })).toBe(143);
    expect(exitCodeOf({ exitCode: null, signal: "SIGKILL" })).toBe(137);
    expect(exitCodeOf({ exitCode: null, signal: null })).toBe(1);
  });
});
