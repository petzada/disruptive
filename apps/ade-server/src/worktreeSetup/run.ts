/**
 * Runs one setup command in a worktree: stdout and stderr piped (no terminal, no stdin), with a time
 * limit and cancellation. Both end the whole process tree (`killProcessTree`, the same as the
 * terminals: `taskkill /T /F` on Windows), because installers start children of their own.
 */
import { killProcessTree } from "../terminal/BunPtyAdapter.ts";

export interface SetupRunInput {
  readonly argv: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** Output as it comes (stdout and stderr mixed, decoded as UTF-8). */
  readonly onOutput: (data: string) => void;
  /** Aborting kills the tree; the result is then `cancelled`. */
  readonly signal?: AbortSignal;
}

export type SetupRunResult =
  | { readonly outcome: "exited"; readonly exitCode: number }
  | { readonly outcome: "timeout" }
  | { readonly outcome: "cancelled" }
  | { readonly outcome: "spawn"; readonly message: string };

/** Starts a setup process and resolves when it ends. Never rejects. */
export type SetupRunner = (input: SetupRunInput) => Promise<SetupRunResult>;

/** How long the output gets to drain after the process ended (or was killed). */
const DRAIN_MS = 2_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function pump(stream: ReadableStream<Uint8Array>, onOutput: (data: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  try {
    for await (const chunk of stream) {
      const text = decoder.decode(chunk, { stream: true });
      if (text.length > 0) onOutput(text);
    }
  } catch {
    // The pipe broke when the tree was killed: what came before is already out.
  }
  const rest = decoder.decode();
  if (rest.length > 0) onOutput(rest);
}

export const runSetupProcess: SetupRunner = async (input) => {
  if (input.signal?.aborted) return { outcome: "cancelled" };
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn([...input.argv], {
      cwd: input.cwd,
      env: { ...input.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
  } catch (error) {
    return { outcome: "spawn", message: error instanceof Error ? error.message : String(error) };
  }

  const output = Promise.all([pump(proc.stdout, input.onOutput), pump(proc.stderr, input.onOutput)]);
  const state: { stopped: "timeout" | "cancelled" | null; killing: Promise<void> | null } = {
    stopped: null,
    killing: null,
  };
  const stop = (reason: "timeout" | "cancelled") => {
    if (state.stopped !== null) return;
    state.stopped = reason;
    state.killing = killProcessTree(proc.pid).then(() => {
      if (proc.exitCode === null) proc.kill("SIGKILL");
    });
  };
  const timer = setTimeout(() => stop("timeout"), input.timeoutMs);
  const onAbort = () => stop("cancelled");
  input.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const exitCode = await proc.exited;
    if (state.killing !== null) await state.killing;
    // A grandchild may keep the pipes open: the output gets a moment, not forever.
    await Promise.race([output, sleep(DRAIN_MS)]);
    if (state.stopped !== null) return { outcome: state.stopped };
    return { outcome: "exited", exitCode };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onAbort);
  }
};
