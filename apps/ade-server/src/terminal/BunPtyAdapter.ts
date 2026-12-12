/**
 * `PtyAdapter` over Bun's own terminal API (`Bun.Terminal` + `Bun.spawn({ terminal })`), which uses
 * ConPTY on Windows and a regular pty on POSIX. No `node-pty`, no Node child process (ADR 0001,
 * verification 0.5.1, `spikes/0.5.1-pty/RESULTADO.md`).
 *
 * What the verification taught, and this adapter handles:
 * - `proc.kill()` only kills the shell. A foreground child (e.g. `ping -t`) survives while the
 *   pseudo-console exists, so `kill()` ends the whole tree first (`taskkill /T /F` on Windows,
 *   SIGKILL to the shell and its descendants on POSIX) and only then closes the terminal.
 * - The terminal's own `exit` callback only fires after `close()`: the end of the shell is
 *   observed through `proc.exited`.
 * - `bun-types` 1.4.5 says `terminal` is POSIX only. It works on Windows; keep Bun pinned.
 * - Ctrl+C on Windows (issue #126): ConPTY does turn `\x03` into a `CTRL_C_EVENT` for the console's
 *   processes, but a process whose "ignore Ctrl+C" flag is set never sees it. That flag
 *   (`CONSOLE_IGNORE_CTRL_C` in the process parameters) is inherited by every child, and the server
 *   often starts with it set: whatever launched it (`CREATE_NEW_PROCESS_GROUP`, a sidecar launcher, a
 *   dev runner) disabled Ctrl+C for its group. The shell and its `ping -t` then inherit it and ignore
 *   the event. Before the first spawn the server clears the flag on itself with
 *   `SetConsoleCtrlHandler(NULL, FALSE)` (through `bun:ffi`), so the shells start with Ctrl+C enabled.
 * - Ctrl+C on Linux: `Bun.spawn({ terminal })` does not make the pty the shell's controlling terminal
 *   ("bash: no job control in this shell"), so the line discipline has no foreground process group
 *   to send `SIGINT` to. The shell is started through util-linux `setsid -w -c` (new session, the pty
 *   on stdin becomes its controlling terminal, `-w` keeps the exit code). Where that `setsid` is
 *   missing (macOS), the shell starts as before.
 */
import { dlopen, FFIType } from "bun:ffi";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { PtyAdapter, type PtyExitEvent, type PtyProcess, PtySpawnError, type PtySpawnInput } from "./PtyAdapter.ts";

const ADAPTER = "Bun.Terminal";

/** How long `kill()` waits for the shell to go away before giving up on it. */
const KILL_WAIT_MS = 3_000;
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
    const ps = Bun.spawn(["ps", "-A", "-o", "pid=,ppid="], {
      env: process.env,
      stdout: "pipe",
      stderr: "ignore",
    });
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
      env: process.env,
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
    });
    await within(taskkill.exited, KILL_WAIT_MS);
  } catch {
    // taskkill missing or failed: closing the pseudo-console below still ends the console clients.
  }
}

async function killTreePosix(pid: number): Promise<void> {
  const descendants = await posixDescendants(pid);
  // SIGKILL only. No SIGHUP: the shell may share the server's process group (Bun does not always give
  // it a session of its own), and bash answers SIGHUP by sending SIGHUP to its "jobs", which then
  // means the server itself. The shell goes first, so it cannot start anything new.
  signal(pid, "SIGKILL");
  for (const child of descendants) signal(child, "SIGKILL");
}

/**
 * Kills `pid` and every descendant: `taskkill /T /F` on Windows, SIGKILL on POSIX. Also used by the
 * worktree setup (`worktreeSetup/`).
 */
export const killProcessTree = (pid: number): Promise<void> =>
  process.platform === "win32" ? killTreeWindows(pid) : killTreePosix(pid);

let ctrlCEnabled = false;
let setsidPath: string | null | undefined;

/** util-linux `setsid` with `--ctty` (Linux only), or `null`. Probed once. */
function setsidWithCtty(): string | null {
  if (setsidPath !== undefined) return setsidPath;
  setsidPath = null;
  if (process.platform !== "linux") return setsidPath;
  const path = Bun.which("setsid");
  if (path === null) return setsidPath;
  try {
    const help = Bun.spawnSync([path, "--help"], { env: process.env, stdout: "pipe", stderr: "pipe" });
    const text = `${help.stdout.toString()}${help.stderr.toString()}`;
    if (text.includes("--ctty") && text.includes("--wait")) setsidPath = path;
  } catch {
    // No usable setsid: the shell starts without a controlling terminal.
  }
  return setsidPath;
}

/** The argv of the shell: on Linux behind `setsid -w -c`, so Ctrl+C reaches the foreground job. */
export function shellArgv(shell: string, args: ReadonlyArray<string>): string[] {
  const setsid = setsidWithCtty();
  return setsid === null ? [shell, ...args] : [setsid, "-w", "-c", shell, ...args];
}

/**
 * Windows: lets the children of this process receive Ctrl+C again (see the header). Runs once, before
 * the first shell; a failure (no `kernel32`, FFI unavailable) only leaves the old behavior. The server
 * itself keeps its own Ctrl+C handlers: this only drops the inherited "ignore" flag.
 */
export function enableCtrlCForChildren(): void {
  if (ctrlCEnabled || process.platform !== "win32") return;
  ctrlCEnabled = true;
  try {
    const kernel32 = dlopen("kernel32.dll", {
      SetConsoleCtrlHandler: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    });
    try {
      kernel32.symbols.SetConsoleCtrlHandler(null, 0);
    } finally {
      kernel32.close();
    }
  } catch {
    // Without FFI the shells keep whatever the server inherited.
  }
}

const spawn = (input: PtySpawnInput): Effect.Effect<PtyProcess, PtySpawnError> =>
  Effect.try({
    try: (): PtyProcess => {
      enableCtrlCForChildren();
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
        proc = Bun.spawn(shellArgv(input.shell, input.args ?? []), {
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
      let killing: Promise<void> | undefined;
      const kill = () => {
        killing ??= (async () => {
          if (exitEvent === undefined) {
            if (process.platform === "win32") await killTreeWindows(proc.pid);
            else await killTreePosix(proc.pid);
            if (!(await within(exited, KILL_WAIT_MS))) proc.kill("SIGKILL");
          }
          // Closing the pseudo-console ends any console client still attached to it.
          if (!terminal.closed) terminal.close();
          await within(exited, KILL_WAIT_MS);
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
