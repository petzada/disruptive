/**
 * A CLI child process behind a small interface, so the driver runs on a scripted fake in tests. The real one is
 * spawned with an argv (no shell), its stdout read line by line and its stderr discarded: provider and CLI text never
 * reaches the runner's logs.
 */

export interface CliSpawnOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** One line of stdout (without the newline). */
  readonly onLine: (line: string) => void;
  /** The process ended (code null: killed by a signal). Called once. */
  readonly onExit: (code: number | null) => void;
}

export interface CliProcess {
  /** Writes to stdin. False when stdin is closed. */
  write(data: string): boolean;
  /** Ends the process: SIGTERM, then SIGKILL after a grace period. */
  kill(): void;
}

/** Throws when the process cannot start (for example, the CLI is missing). */
export type SpawnCli = (opts: CliSpawnOptions) => CliProcess;

/** Lines longer than this are dropped whole (a runaway line is never buffered without limit). */
export const MAX_LINE_CHARS = 8 * 1024 * 1024;
export const KILL_GRACE_MS = 5_000;

export const bunSpawnCli: SpawnCli = (opts) => {
  const proc = Bun.spawn([opts.command, ...opts.args], {
    cwd: opts.cwd,
    env: { ...opts.env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  let open = true;
  let exited = false;
  void (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    let skipping = false;
    try {
      for await (const chunk of proc.stdout) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (!skipping) opts.onLine(line);
          skipping = false;
          nl = buffer.indexOf("\n");
        }
        if (buffer.length > MAX_LINE_CHARS) {
          buffer = "";
          skipping = true;
        }
      }
      if (buffer && !skipping) opts.onLine(buffer);
    } catch {
      // stream ended with the process
    }
  })();
  void proc.exited.then((code) => {
    exited = true;
    open = false;
    opts.onExit(proc.signalCode ? null : code);
  });
  return {
    write(data) {
      if (!open) return false;
      try {
        proc.stdin.write(data);
        proc.stdin.flush();
        return true;
      } catch {
        open = false;
        return false;
      }
    },
    kill() {
      if (exited) return;
      open = false;
      try {
        proc.stdin.end();
      } catch {
        // already closed
      }
      proc.kill("SIGTERM");
      const timer = setTimeout(() => {
        if (!exited) proc.kill("SIGKILL");
      }, KILL_GRACE_MS);
      timer.unref?.();
    },
  };
};
