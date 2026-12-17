/**
 * A scripted Claude Code for tests: every spawn is recorded with its argv, folder and environment, every stdin write
 * is kept, and the test plays the CLI's stream-json lines and its exit. No real CLI, sign-in or network is involved.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type ClaudePaths, claudePaths, credentialsFile } from "../claude/launch.ts";
import type { CliProcess, CliSpawnOptions, SpawnCli } from "../claude/process.ts";
import type { RunIO, ToolSettlement } from "../sessions.ts";

export class FakeCli implements CliProcess {
  readonly writes: string[] = [];
  killed = false;
  exited = false;

  constructor(readonly opts: CliSpawnOptions) {}

  write(data: string): boolean {
    if (this.killed || this.exited) return false;
    this.writes.push(data);
    return true;
  }

  kill(): void {
    if (this.killed) return;
    this.killed = true;
    this.exit(null);
  }

  /** The user messages written to stdin, as text. */
  get messages(): string[] {
    return this.writes.map((w) => (JSON.parse(w) as { message: { content: string } }).message.content);
  }

  get args(): readonly string[] {
    return this.opts.args;
  }

  /** The value after a flag in the argv. */
  flag(name: string): string | undefined {
    const i = this.opts.args.indexOf(name);
    return i === -1 ? undefined : this.opts.args[i + 1];
  }

  /** The session the CLI was started with (`--session-id` or `--resume`). */
  get session(): string {
    return this.flag("--session-id") ?? this.flag("--resume") ?? "";
  }

  line(event: Record<string, unknown>): void {
    if (!this.exited) this.opts.onLine(JSON.stringify(event));
  }

  /** `extra`: more fields of the `init` line (`tools`, `memory_paths`), as the CLI prints them. */
  init(session: string, extra: Record<string, unknown> = {}): void {
    this.line({ type: "system", subtype: "init", session_id: session, ...extra });
  }

  delta(text: string): void {
    this.line({
      type: "stream_event",
      parent_tool_use_id: null,
      event: { type: "content_block_delta", delta: { type: "text_delta", text } },
    });
  }

  /** A successful turn end. */
  result(session: string, usage = { input_tokens: 10, output_tokens: 5 }, model = "claude-sonnet-5-5"): void {
    this.line({ type: "stream_event", event: { type: "message_start", message: { model } } });
    this.line({ type: "result", subtype: "success", is_error: false, session_id: session, usage });
  }

  error(session: string, text: string): void {
    this.line({ type: "result", subtype: "error_during_execution", is_error: true, session_id: session, result: text });
  }

  /**
   * What Claude Code 2.1.346 printed without an account (seen on a throwaway container, no network): `init`, `status`,
   * an `assistant` error from the CLI itself and a `result` with `subtype: success` but `is_error: true`.
   */
  refused(error: string, text: string, session = this.session): void {
    this.line({ type: "system", subtype: "init", session_id: session, tools: [] });
    this.line({ type: "system", subtype: "status", session_id: session });
    this.line({
      type: "assistant",
      error,
      session_id: session,
      parent_tool_use_id: null,
      message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] },
    });
    this.line({ type: "result", subtype: "success", is_error: true, session_id: session, result: text });
  }

  exit(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    this.opts.onExit(code);
  }
}

export class FakeClaude {
  readonly spawned: FakeCli[] = [];
  failSpawn = false;

  readonly spawn: SpawnCli = (opts) => {
    if (this.failSpawn) throw new Error("ENOENT");
    const cli = new FakeCli(opts);
    this.spawned.push(cli);
    return cli;
  };

  get last(): FakeCli {
    const cli = this.spawned.at(-1);
    if (!cli) throw new Error("nothing spawned");
    return cli;
  }
}

/** A bot home in a temporary folder; `signedIn` writes a placeholder credentials file (never a real one). */
export function tempHome(signedIn = true): { paths: ClaudePaths; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "runner-claude-"));
  const paths = claudePaths(home.replaceAll("\\", "/"));
  if (signedIn) {
    mkdirSync(paths.configDir, { recursive: true });
    writeFileSync(credentialsFile(paths), "{}");
  }
  return { paths, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

export type IoEvent =
  | { type: "delta"; text: string }
  | { type: "usage"; model: string; inputTokens: number; outputTokens: number }
  | { type: "done"; resumeId?: string }
  | { type: "failed"; code: string };

/** A RunIO that records what the driver reported. */
export function recordingIo(): { io: RunIO; events: IoEvent[] } {
  const events: IoEvent[] = [];
  const io: RunIO = {
    delta: (text) => void events.push({ type: "delta", text }),
    usage: (model, inputTokens, outputTokens) => void events.push({ type: "usage", model, inputTokens, outputTokens }),
    requestTool: () => Promise.resolve<ToolSettlement>({ outcome: "denied" }),
    done: (resumeId) => void events.push(resumeId === undefined ? { type: "done" } : { type: "done", resumeId }),
    failed: (code) => void events.push({ type: "failed", code }),
  };
  return { io, events };
}
