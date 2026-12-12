/**
 * The PTY seam of the terminal: the manager only talks to a `PtyAdapter`, so tests and other
 * runtimes can swap the implementation. The real one is `BunPtyAdapter` (verification 0.5.1).
 */
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";

export class PtySpawnError extends Data.TaggedError("PtySpawnError")<{
  readonly adapter: string;
  readonly shell: string;
  readonly cause: unknown;
}> {
  override get message(): string {
    return `failed to spawn the PTY process '${this.shell}' with ${this.adapter}`;
  }
}

export interface PtyExitEvent {
  /** Exit code of the shell; `null` when it was killed by a signal. */
  readonly exitCode: number | null;
  /** Signal that ended the shell (POSIX), if any. */
  readonly signal: string | null;
}

export interface PtyProcess {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  /**
   * Ends the shell and every process it started, then closes the pseudo-console.
   * Resolves once the shell is gone (or after a bounded wait). Safe to call twice.
   */
  kill(): Promise<void>;
  /** Decoded (UTF-8) output, as it arrives. Returns the unsubscribe function. */
  onData(callback: (data: string) => void): () => void;
  /** Fires once, when the shell process ends. Returns the unsubscribe function. */
  onExit(callback: (event: PtyExitEvent) => void): () => void;
}

export interface PtySpawnInput {
  readonly shell: string;
  readonly args?: ReadonlyArray<string>;
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly env: Readonly<Record<string, string>>;
}

export interface PtyAdapterShape {
  readonly spawn: (input: PtySpawnInput) => Effect.Effect<PtyProcess, PtySpawnError>;
}

export class PtyAdapter extends Context.Service<PtyAdapter, PtyAdapterShape>()("disruptive/ade/PtyAdapter") {}
