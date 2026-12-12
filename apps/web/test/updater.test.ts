import { describe, expect, test } from "bun:test";

import {
  createUpdater,
  type UpdateDownloadEvent,
  type UpdateHandle,
  type UpdaterPort,
  type UpdaterState,
  type UpdaterTimers,
  updaterErrorMessage,
} from "../src/lib/updater/machine.ts";

/** An update from the server, in memory. `chunks` are the download's progress events. */
function fakeUpdate(
  options: {
    readonly version?: string;
    readonly body?: string;
    readonly total?: number;
    readonly chunks?: ReadonlyArray<number>;
    readonly failDownload?: unknown;
    readonly failInstall?: unknown;
  } = {},
) {
  const calls = { download: 0, install: 0, close: 0 };
  const handle: UpdateHandle = {
    version: options.version ?? "0.5.0",
    currentVersion: "0.4.2",
    body: options.body,
    async download(onEvent?: (event: UpdateDownloadEvent) => void) {
      calls.download++;
      if (options.failDownload !== undefined) throw options.failDownload;
      onEvent?.({ event: "Started", data: { contentLength: options.total } });
      for (const chunk of options.chunks ?? [60, 40]) onEvent?.({ event: "Progress", data: { chunkLength: chunk } });
      onEvent?.({ event: "Finished" });
    },
    async install() {
      calls.install++;
      if (options.failInstall !== undefined) throw options.failInstall;
    },
    async close() {
      calls.close++;
    },
  };
  return { handle, calls };
}

function fakePort(options: { enabled?: boolean | Error; check?: () => Promise<UpdateHandle | null> } = {}) {
  const calls = { enabled: 0, check: 0 };
  const port: UpdaterPort = {
    async enabled() {
      calls.enabled++;
      if (options.enabled instanceof Error) throw options.enabled;
      return options.enabled ?? true;
    },
    async check() {
      calls.check++;
      return options.check === undefined ? null : options.check();
    },
  };
  return { port, calls };
}

/** Records every state the controller goes through. */
function record(updater: ReturnType<typeof createUpdater>) {
  const seen: UpdaterState[] = [];
  updater.subscribe((state) => seen.push(state));
  return seen;
}

const kinds = (states: ReadonlyArray<UpdaterState>) => states.map((state) => state.kind);

describe("updater state machine", () => {
  test("without a port (browser): unavailable, and check does nothing", async () => {
    const updater = createUpdater(undefined);
    expect(updater.state()).toEqual({ kind: "unavailable", reason: "browser" });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "unavailable", reason: "browser" });
  });

  test("without the public key: unavailable in this build, quietly, without asking the server", async () => {
    const { port, calls } = fakePort({ enabled: false });
    const updater = createUpdater(port);
    const seen = record(updater);
    await updater.check();
    expect(kinds(seen)).toEqual(["checking", "unavailable"]);
    expect(updater.state()).toEqual({ kind: "unavailable", reason: "noKey" });
    expect(calls.check).toBe(0);
    // Checking again stays put (it never turns into an error).
    await updater.check();
    expect(calls.enabled).toBe(1);
    expect(updater.state()).toEqual({ kind: "unavailable", reason: "noKey" });
  });

  test("an old shell without the command counts as no key", async () => {
    const { port } = fakePort({ enabled: new Error("command updater_enabled not found") });
    const updater = createUpdater(port);
    await updater.check();
    expect(updater.state()).toEqual({ kind: "unavailable", reason: "noKey" });
  });

  test("no update: up to date, with the time of the check", async () => {
    const { port } = fakePort({ check: async () => null });
    const updater = createUpdater(port, { now: () => 1234 });
    const seen = record(updater);
    await updater.check();
    expect(kinds(seen)).toEqual(["checking", "upToDate"]);
    expect(updater.state()).toEqual({ kind: "upToDate", checkedAt: 1234 });
  });

  test("with an update: available, downloading with progress, then ready", async () => {
    const update = fakeUpdate({ version: "0.5.0", body: "Notas\n- uma coisa", total: 100, chunks: [25, 25, 50] });
    const { port } = fakePort({ check: async () => update.handle });
    const updater = createUpdater(port);
    const seen = record(updater);
    await updater.check();
    expect(kinds(seen)).toEqual([
      "checking",
      "available",
      "downloading",
      "downloading",
      "downloading",
      "downloading",
      "downloading",
      "downloading",
      "ready",
    ]);
    const progress = seen.flatMap((state) => (state.kind === "downloading" ? [[state.downloaded, state.total]] : []));
    expect(progress).toEqual([
      [0, undefined],
      [0, 100],
      [25, 100],
      [50, 100],
      [100, 100],
      [100, 100],
    ]);
    expect(updater.state()).toEqual({ kind: "ready", version: "0.5.0", notes: "Notas\n- uma coisa" });
    expect(update.calls.download).toBe(1);
  });

  test("a size the server does not send stays unknown", async () => {
    const update = fakeUpdate({ chunks: [10] });
    const { port } = fakePort({ check: async () => update.handle });
    const updater = createUpdater(port);
    const seen = record(updater);
    await updater.check();
    const last = seen.filter((state) => state.kind === "downloading").at(-1);
    expect(last).toMatchObject({ downloaded: 10, total: undefined });
  });

  test("a downloaded update is kept: checking again does not download it twice", async () => {
    const update = fakeUpdate();
    const { port, calls } = fakePort({ check: async () => update.handle });
    const updater = createUpdater(port);
    await updater.check();
    await updater.check();
    expect(calls.check).toBe(1);
    expect(update.calls.download).toBe(1);
    expect(updater.state().kind).toBe("ready");
  });

  test("check error: error with the first line of the message, and a retry checks again", async () => {
    let fail = true;
    const { port, calls } = fakePort({
      check: async () => {
        if (fail) throw "error sending request for url (https://github.com/x/latest.json)\ncaused by: timeout";
        return null;
      },
    });
    const updater = createUpdater(port);
    await updater.check();
    expect(updater.state()).toEqual({
      kind: "error",
      step: "check",
      message: "error sending request for url (https://github.com/x/latest.json)",
    });
    fail = false;
    await updater.check();
    expect(calls.check).toBe(2);
    expect(updater.state().kind).toBe("upToDate");
  });

  test("download error: error, and the update is released", async () => {
    const update = fakeUpdate({ failDownload: new Error("signature verification failed") });
    const { port } = fakePort({ check: async () => update.handle });
    const updater = createUpdater(port);
    await updater.check();
    expect(updater.state()).toEqual({ kind: "error", step: "download", message: "signature verification failed" });
    expect(update.calls.close).toBe(1);
  });

  test("restart with no turns running installs right away", async () => {
    const update = fakeUpdate();
    const { port } = fakePort({ check: async () => update.handle });
    const updater = createUpdater(port);
    await updater.check();
    const seen = record(updater);
    await updater.restart();
    expect(kinds(seen)).toEqual(["installing"]);
    expect(update.calls.install).toBe(1);
  });

  test("restart with turns running waits for them, then installs", async () => {
    const update = fakeUpdate();
    const { port } = fakePort({ check: async () => update.handle });
    const updater = createUpdater(port);
    updater.setRunningTurns(2);
    await updater.check();
    await updater.restart();
    expect(updater.state()).toEqual({ kind: "waiting", version: "0.5.0", running: 2 });
    expect(update.calls.install).toBe(0);
    updater.setRunningTurns(1);
    expect(updater.state()).toEqual({ kind: "waiting", version: "0.5.0", running: 1 });
    updater.setRunningTurns(0);
    await Promise.resolve();
    expect(update.calls.install).toBe(1);
    expect(updater.state()).toEqual({ kind: "installing", version: "0.5.0" });
  });

  test("restart does nothing unless an update is ready", async () => {
    const { port } = fakePort({ check: async () => null });
    const updater = createUpdater(port);
    await updater.restart();
    expect(updater.state().kind).toBe("idle");
  });

  test("install error: error at the install step", async () => {
    const update = fakeUpdate({ failInstall: "installer exited with 1603" });
    const { port } = fakePort({ check: async () => update.handle });
    const updater = createUpdater(port);
    await updater.check();
    await updater.restart();
    expect(updater.state()).toEqual({ kind: "error", step: "install", message: "installer exited with 1603" });
  });

  test("a check while another runs is ignored", async () => {
    let answer: (value: UpdateHandle | null) => void = () => undefined;
    const { port, calls } = fakePort({ check: () => new Promise((resolve) => (answer = resolve)) });
    const updater = createUpdater(port);
    const first = updater.check();
    await Promise.resolve();
    await updater.check();
    answer(null);
    await first;
    expect(calls.check).toBe(1);
  });

  test("timers: first check after the delay, then on the interval; stop clears them", async () => {
    const scheduled: Array<{ kind: "timeout" | "interval"; ms: number; run: () => void; cleared: boolean }> = [];
    const timers: UpdaterTimers = {
      setTimeout: (run, ms) => scheduled.push({ kind: "timeout", ms, run, cleared: false }) - 1,
      setInterval: (run, ms) => scheduled.push({ kind: "interval", ms, run, cleared: false }) - 1,
      clearTimeout: (id) => {
        const entry = scheduled[id as number];
        if (entry !== undefined) entry.cleared = true;
      },
      clearInterval: (id) => {
        const entry = scheduled[id as number];
        if (entry !== undefined) entry.cleared = true;
      },
    };
    const { port, calls } = fakePort({ check: async () => null });
    const updater = createUpdater(port, { timers, initialDelayMs: 15_000, intervalMs: 6 * 60 * 60 * 1000 });
    updater.start();
    updater.start(); // once
    expect(scheduled.map(({ kind, ms }) => [kind, ms])).toEqual([
      ["timeout", 15_000],
      ["interval", 21_600_000],
    ]);
    scheduled[0]?.run();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls.check).toBe(1);
    updater.stop();
    expect(scheduled.every((entry) => entry.cleared)).toBe(true);
  });

  test("without a port the timers never start", () => {
    let started = 0;
    const timers: UpdaterTimers = {
      setTimeout: () => started++,
      setInterval: () => started++,
      clearTimeout: () => undefined,
      clearInterval: () => undefined,
    };
    createUpdater(undefined, { timers }).start();
    expect(started).toBe(0);
  });

  test("error messages: one line, short, never an object dump", () => {
    expect(updaterErrorMessage(new Error("a\nb"))).toBe("a");
    expect(updaterErrorMessage("x".repeat(300))).toHaveLength(200);
    expect(updaterErrorMessage({ token: "secret" })).toBe("");
  });
});
