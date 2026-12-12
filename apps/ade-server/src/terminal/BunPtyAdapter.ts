/**
 * `PtyAdapter` over Bun's own terminal API (`Bun.Terminal` + `Bun.spawn({ terminal })`), which uses
 * ConPTY on Windows and a regular pty on POSIX. No `node-pty`, no Node child process (ADR 0001,
 * verification 0.5.1, `spikes/0.5.1-pty/RESULTADO.md`).
 *
 * What the verification taught, and this adapter handles:
 * - `proc.kill()` only kills the shell. A foreground child (e.g. `ping -t`) survives while the
 *   pseudo-console exists, so `kill()` ends the whole tree first (`taskkill /T /F` on Windows,
 *   SIGHUP then SIGKILL to the descendants on POSIX) and only then closes the terminal.
 * - The terminal's own `exit` callback only fires after `close()`: the end of the shell is
 *   observed through `proc.exited`.
 * - `bun-types` 1.4.5 says `terminal` is POSIX only. It works on Windows; keep Bun pinned.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { PtyAdapter, type PtyExitEvent, type PtyProcess, PtySpawnError, type PtySpawnInput } from "./PtyAdapter.ts";

const ADAPTER = "Bun.Terminal";

// DIAGNÓSTICO TEMPORÁRIO (CI Linux): remover antes do merge.
const dbg = (...args: unknown[]) => {
  if (process.env.CI && process.platform !== "win32") console.error(`[pty ${new Date().toISOString()}]`, ...args);
};

/** How long `kill()` waits for the shell to go away before giving up on it. */
const KILL_WAIT_MS = 3_000;
/** POSIX: grace between SIGHUP and SIGKILL. */
const POSIX_HANGUP_GRACE_MS = 500;
/** After the shell ends on its own, how long the last output gets before the terminal is closed. */
const EXIT_DRAIN_MS = 250;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Resolves `true` if `promise` settled within `ms`. */
const within = (promise: Promise<unknown>, ms: number): Promise<boolean> =>
  Promise.race([promise.then(() => true), sleep(ms).then(() => false)]);

const signal = (pid: number, sig: NodeJS.Signals) => {
  try {
    process.kill(pid, sig);
  } catch {
    // Already gone.
  }
};

/** Every descendant of `root`, from `ps` (POSIX only). Deepest first is not needed: all get the signal. */
async function posixDescendants(root: number): Promise<number[]> {
  try {
    const ps = Bun.spawn(["ps", "-A", "-o", "pid=,ppid="], { stdout: "pipe", stderr: "ignore" });
    const out = await new Response(ps.stdout).text();
    await ps.exited;
    const children = new Map<number, number[]>();
    for (const line of out.split("\n")) {
      const [pid, ppid] = line.trim().split(/\s+/).map(Number);
      if (pid === undefined || ppid === undefined || !Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
      const list = children.get(ppid);
      if (list) list.push(pid);
      else children.set(ppid, [pid]);
    }
    const found: number[] = [];
    const stack = [root];
    while (stack.length > 0) {
      const next = stack.pop() as number;
      for (const child of children.get(next) ?? []) {
        found.push(child);
        stack.push(child);
      }
    }
    return found;
  } catch {
    return [];
  }
}

async function killTreeWindows(pid: number): Promise<void> {
  try {
    const taskkill = Bun.spawn(["taskkill", "/PID", String(pid), "/T", "/F"], {
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
    });
    await within(taskkill.exited, KILL_WAIT_MS);
  } catch {
    // taskkill missing or failed: closing the pseudo-console below still ends the console clients.
  }
}

async function killTreePosix(pid: number, exited: Promise<unknown>): Promise<void> {
  const descendants = await posixDescendants(pid);
  dbg("descendants", pid, descendants);
  // An interactive shell forwards SIGHUP to its jobs, which live in their own process groups.
  signal(pid, "SIGHUP");
  for (const child of descendants) signal(child, "SIGHUP");
  if (await within(exited, POSIX_HANGUP_GRACE_MS)) {
    for (const child of descendants) signal(child, "SIGKILL");
    return;
  }
  signal(pid, "SIGKILL");
  for (const child of descendants) signal(child, "SIGKILL");
}

const spawn = (input: PtySpawnInput): Effect.Effect<PtyProcess, PtySpawnError> =>
  Effect.try({
    try: (): PtyProcess => {
      const dataListeners = new Set<(data: string) => void>();
      const exitListeners = new Set<(event: PtyExitEvent) => void>();
      const decoder = new TextDecoder();
      let exitEvent: PtyExitEvent | undefined;

      const terminal = new Bun.Terminal({
        cols: input.cols,
        rows: input.rows,
        name: input.env.TERM ?? "xterm-256color",
        data: (_terminal, bytes) => {
          const text = decoder.decode(bytes, { stream: true });
          if (text.length === 0) return;
          for (const listener of dataListeners) listener(text);
        },
      });

      let proc: Bun.Subprocess;
      try {
        proc = Bun.spawn([input.shell, ...(input.args ?? [])], {
          cwd: input.cwd,
          env: { ...input.env },
          terminal,
        });
      } catch (error) {
        terminal.close();
        throw error;
      }

      const exited = proc.exited.then(() => {
        const signalCode: unknown = proc.signalCode;
        const event: PtyExitEvent = {
          exitCode: proc.exitCode,
          signal: typeof signalCode === "string" ? signalCode : null,
        };
        exitEvent = event;
        for (const listener of exitListeners) listener(event);
        exitListeners.clear();
        // The shell is gone: release the pseudo-console once its last output had time to drain.
        setTimeout(() => {
          if (!terminal.closed) terminal.close();
        }, EXIT_DRAIN_MS);
      });

      dbg("spawned", proc.pid, input.shell, input.args);
      let killing: Promise<void> | undefined;
      const kill = () => {
        killing ??= (async () => {
          dbg("kill start", proc.pid, exitEvent);
          if (exitEvent === undefined) {
            if (process.platform === "win32") await killTreeWindows(proc.pid);
            else await killTreePosix(proc.pid, exited);
            dbg("tree signalled", proc.pid);
            if (!(await within(exited, KILL_WAIT_MS))) proc.kill("SIGKILL");
            dbg("after wait", proc.pid, exitEvent);
          }
          // Closing the pseudo-console ends any console client still attached to it.
          if (!terminal.closed) terminal.close();
          dbg("closed", proc.pid);
          await within(exited, KILL_WAIT_MS);
          dbg("kill done", proc.pid, exitEvent);
        })();
        return killing;
      };

      return {
        pid: proc.pid,
        write: (data) => {
          if (!terminal.closed) terminal.write(data);
        },
        resize: (cols, rows) => {
          if (!terminal.closed) terminal.resize(cols, rows);
        },
        kill,
        onData: (callback) => {
          dataListeners.add(callback);
          return () => dataListeners.delete(callback);
        },
        onExit: (callback) => {
          if (exitEvent !== undefined) {
            const event = exitEvent;
            queueMicrotask(() => callback(event));
            return () => {};
          }
          exitListeners.add(callback);
          return () => exitListeners.delete(callback);
        },
      };
    },
    catch: (cause) => new PtySpawnError({ adapter: ADAPTER, shell: input.shell, cause }),
  });

/** Whether this Bun build has the terminal API at all. */
export const isBunTerminalAvailable = (): boolean =>
  typeof (Bun as unknown as { Terminal?: unknown }).Terminal === "function";

export const make = PtyAdapter.of({ spawn });

export const layer: Layer.Layer<PtyAdapter> = Layer.succeed(PtyAdapter, make);
