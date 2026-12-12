/**
 * The manager over the real `BunPtyAdapter`: PowerShell on Windows, bash on Linux/macOS.
 * Skipped only where this Bun build has no `Bun.Terminal`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { isBunTerminalAvailable } from "./BunPtyAdapter.ts";
import { POWERSHELL_UTF8_SETUP, resolveDefaultShell, type ShellCommand } from "./shell.ts";
import { layerBun } from "./TerminalManager.ts";
import { type Harness, makeHarness, stripAnsi } from "./testing.ts";

const windows = process.platform === "win32";
const TIMEOUT = 120_000;

/** The default shell without the user's profile, so tests do not depend on it. */
function testShell(): ShellCommand {
  const { shell } = resolveDefaultShell();
  if (windows) return { shell, args: ["-NoLogo", "-NoProfile", "-NoExit", "-Command", POWERSHELL_UTF8_SETUP] };
  return { shell: Bun.which("bash") ?? "/bin/sh", args: ["--norc", "--noprofile"] };
}

const PROMPT = windows ? /PS [^\r\n>]*> / : /[$#] /;
/** Enter, as a terminal sends it. */
const ENTER = "\r";

/** A command whose output contains `marker` but whose echoed input line does not. */
const echoCommand = (marker: string) => {
  const [a, b] = [marker.slice(0, 4), marker.slice(4)];
  return windows ? `echo ('${a}' + '${b}')` : `echo ${a}''${b}`;
};

const sizeCommand = windows
  ? `echo ('SI' + 'ZE=' + $Host.UI.RawUI.WindowSize.Width + 'x' + $Host.UI.RawUI.WindowSize.Height)`
  : `echo "SI""ZE=$(stty size | awk '{print $2 "x" $1}')"`;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function windowsChildren(pid: number): Promise<Array<{ pid: number; name: string }>> {
  const query = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | ForEach-Object { "$($_.ProcessId) $($_.Name)" }`;
  const out = await Bun.$`powershell.exe -NoProfile -Command ${query}`.quiet().nothrow().text();
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [p, ...name] = line.split(" ");
      return { pid: Number(p), name: name.join(" ").toLowerCase() };
    });
}

describe.skipIf(!isBunTerminalAvailable())("TerminalManager over Bun.Terminal", () => {
  let harness: Harness;
  let dir: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "dsr-term-"));
    harness = await makeHarness(layerBun({ shell: testShell(), defaultCwd: dir }));
  });

  afterEach(async () => {
    await harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  test(
    "create, write a command and receive its output",
    async () => {
      const terminal = await harness.run(harness.manager.create({ cols: 100, rows: 30 }));
      expect(terminal.status).toBe("running");
      expect(terminal.cwd).toBe(dir);
      expect(terminal.cols).toBe(100);
      await harness.waitFor(terminal.id, PROMPT);
      const from = harness.text(terminal.id).length;
      await harness.run(harness.manager.write(terminal.id, echoCommand("MARCADOR_42") + ENTER));
      await harness.waitFor(terminal.id, /MARCADOR_42\r?\n/, { from });
    },
    TIMEOUT,
  );

  test(
    "resize changes the columns the shell sees",
    async () => {
      const terminal = await harness.run(harness.manager.create({ cols: 80, rows: 24 }));
      await harness.waitFor(terminal.id, PROMPT);
      let from = harness.text(terminal.id).length;
      await harness.run(harness.manager.write(terminal.id, sizeCommand + ENTER));
      expect((await harness.waitFor(terminal.id, /SIZE=(\d+)x(\d+)/, { from }))[1]).toBe("80");

      await harness.run(harness.manager.resize(terminal.id, 132, 40));
      expect(await harness.run(harness.manager.get(terminal.id))).toMatchObject({ cols: 132, rows: 40 });
      // The resize is asynchronous in ConPTY: ask until the shell sees it.
      let size: RegExpExecArray | undefined;
      for (let i = 0; i < 20 && size?.[1] !== "132"; i++) {
        from = harness.text(terminal.id).length;
        await harness.run(harness.manager.write(terminal.id, sizeCommand + ENTER));
        size = await harness.waitFor(terminal.id, /SIZE=(\d+)x(\d+)/, { from });
      }
      expect(size?.[1]).toBe("132");
      expect(size?.[2]).toBe("40");
    },
    TIMEOUT,
  );

  test(
    "close kills the whole process tree, not only the shell",
    async () => {
      const terminal = await harness.run(harness.manager.create());
      await harness.waitFor(terminal.id, PROMPT);
      let child: number;
      if (windows) {
        let from = harness.text(terminal.id).length;
        await harness.run(harness.manager.write(terminal.id, `echo ('SHELL' + 'PID=' + $PID)${ENTER}`));
        const shellPid = Number((await harness.waitFor(terminal.id, /SHELLPID=(\d+)/, { from }))[1]);
        from = harness.text(terminal.id).length;
        await harness.run(harness.manager.write(terminal.id, `ping -t 127.0.0.1${ENTER}`));
        await harness.waitFor(terminal.id, /127\.0\.0\.1.*\r?\n[^\r\n]*\S/, { from });
        const ping = (await windowsChildren(shellPid)).find((p) => p.name === "ping.exe");
        if (ping === undefined) throw new Error("ping.exe did not start under the shell");
        child = ping.pid;
      } else {
        const from = harness.text(terminal.id).length;
        // `exec` keeps the pid, so the foreground `sleep` is the process that printed it.
        await harness.run(harness.manager.write(terminal.id, `sh -c 'echo "CHI""LD=$$"; exec sleep 1000'${ENTER}`));
        child = Number((await harness.waitFor(terminal.id, /CHILD=(\d+)/, { from }))[1]);
      }
      expect(isAlive(child)).toBe(true);

      await harness.run(harness.manager.close(terminal.id));

      // Give the OS a moment to reap it.
      for (let i = 0; i < 20 && isAlive(child); i++) await Bun.sleep(100);
      expect(isAlive(child)).toBe(false);
      expect(harness.events.some((e) => e.type === "terminal.exited" && e.id === terminal.id)).toBe(true);
      const missing = await harness.run(Effect.flip(harness.manager.get(terminal.id)));
      expect(missing._tag).toBe("NotFound");
    },
    TIMEOUT,
  );

  test(
    "Ctrl+C (\\x03) interrupts the foreground command within 3 s and the shell lives on",
    async () => {
      const terminal = await harness.run(harness.manager.create());
      await harness.waitFor(terminal.id, PROMPT);
      let from = harness.text(terminal.id).length;
      if (windows) {
        // `ping -t` runs until interrupted (issue #126: it used to ignore Ctrl+C).
        await harness.run(harness.manager.write(terminal.id, `ping -t 127.0.0.1${ENTER}`));
        await harness.waitFor(terminal.id, /127\.0\.0\.1.*\r?\n[^\r\n]*\S/, { from });
      } else {
        await harness.run(harness.manager.write(terminal.id, `echo "SLE""EPING"; sleep 60${ENTER}`));
        await harness.waitFor(terminal.id, /SLEEPING\r?\n/, { from });
        await Bun.sleep(200);
      }
      from = harness.text(terminal.id).length;
      const sent = Date.now();
      await harness.run(harness.manager.write(terminal.id, "\x03"));
      // The prompt comes back: the command ended and the shell is in charge again.
      await harness.waitFor(terminal.id, PROMPT, { from, timeoutMs: 3_000 });
      expect(Date.now() - sent).toBeLessThan(3_000);
      expect((await harness.run(harness.manager.get(terminal.id))).status).toBe("running");

      from = harness.text(terminal.id).length;
      await harness.run(harness.manager.write(terminal.id, echoCommand("VIVO_DEPOIS") + ENTER));
      await harness.waitFor(terminal.id, /VIVO_DEPOIS\r?\n/, { from });
    },
    TIMEOUT,
  );

  test(
    "the recent output comes back as a snapshot at the start of events",
    async () => {
      const terminal = await harness.run(harness.manager.create());
      await harness.waitFor(terminal.id, PROMPT);
      await harness.run(harness.manager.write(terminal.id, echoCommand("HISTORICO_1") + ENTER));
      await harness.waitFor(terminal.id, /HISTORICO_1\r?\n/);
      const first = await harness.run(harness.manager.events.pipe(Stream.take(1), Stream.runCollect));
      const snapshot = first[0];
      expect(snapshot?.type).toBe("terminal.snapshot");
      expect(snapshot?.id).toBe(terminal.id);
      expect(stripAnsi(snapshot?.type === "terminal.snapshot" ? snapshot.data : "")).toContain("HISTORICO_1");
    },
    TIMEOUT,
  );

  test(
    "several terminals in parallel keep their output apart",
    async () => {
      const terminals = await harness.run(
        Effect.all(
          Array.from({ length: 3 }, () => harness.manager.create()),
          { concurrency: "unbounded" },
        ),
      );
      expect(new Set(terminals.map((t) => t.id)).size).toBe(3);
      expect(await harness.run(harness.manager.list)).toHaveLength(3);
      await Promise.all(terminals.map((t) => harness.waitFor(t.id, PROMPT)));
      await Promise.all(
        terminals.map((t, i) => harness.run(harness.manager.write(t.id, echoCommand(`TERM_N${i}_OK`) + ENTER))),
      );
      await Promise.all(terminals.map((t, i) => harness.waitFor(t.id, new RegExp(`TERM_N${i}_OK\\r?\\n`))));
      for (const [i, t] of terminals.entries()) {
        for (const j of [0, 1, 2].filter((j) => j !== i)) {
          expect(harness.text(t.id)).not.toContain(`TERM_N${j}_OK`);
        }
      }
    },
    TIMEOUT,
  );

  test(
    "the shell exiting on its own reports the exit code and keeps the terminal as exited",
    async () => {
      const terminal = await harness.run(harness.manager.create());
      await harness.waitFor(terminal.id, PROMPT);
      await harness.run(harness.manager.write(terminal.id, `exit 7${ENTER}`));
      expect(await harness.waitForExit(terminal.id)).toBe(7);
      expect(await harness.run(harness.manager.get(terminal.id))).toMatchObject({ status: "exited", exitCode: 7 });
      // Writing to an exited terminal is a no-op, not an error.
      await harness.run(harness.manager.write(terminal.id, `echo hi${ENTER}`));
      await harness.run(harness.manager.close(terminal.id));
      expect(await harness.run(harness.manager.list)).toHaveLength(0);
    },
    TIMEOUT,
  );

  test(
    "shutting the manager down kills every terminal",
    async () => {
      const terminals = await harness.run(
        Effect.all([harness.manager.create(), harness.manager.create()], { concurrency: "unbounded" }),
      );
      await Promise.all(terminals.map((t) => harness.waitFor(t.id, PROMPT)));
      await harness.dispose();
      expect(await Promise.all(terminals.map((t) => harness.waitForExit(t.id, 2_000)))).toHaveLength(2);
      // afterEach disposes again: closing a closed scope must be harmless.
    },
    TIMEOUT,
  );
});
