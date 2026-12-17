/**
 * The Claude Code brain of a bot's container (spec M2-04 §Manter sessões Claude no runner; ADR 0004 "Bot como sessão
 * de CLI"). After agentes.chat's `apps/server/runner/brain.ts` (one `claude` process per session kept between turns,
 * stream-json in and out, `--resume` after the process is gone) and DougBot's `packages/engine/src/cli-session`
 * (the CLI drives the loop; the server hands messages and keeps the session stable), reduced to one bot per
 * container and no tools:
 *
 * - A run is one turn. `session.start` binds the run to a CLI session (the journal, by project) and warms the
 *   process; each `message` goes to the CLI's stdin as one user line, in order, and the run is `done` when the CLI
 *   answered every message, with the CLI's session id as `resumeId`.
 * - Incremental history: only the new message is written. The history is the CLI's, in its session; a process kept
 *   between turns keeps the prompt cache warm, and a new process resumes the session with `--resume`.
 * - Stable prefix: the instructions file is rewritten only when its content changes, and a process whose prefix,
 *   model or project differs from the run's is replaced, never reused.
 * - No sign-in (no credentials file written by the device-code login): the run fails with `login_required` and no
 *   process starts. A refused or expired sign-in reported by the CLI gives the same code. There is no other account
 *   and no paid fallback (see `launch.ts`).
 * - Interrupt (the run's signal) stops the process; the next turn resumes the session. A process that dies mid-turn
 *   fails the run with `brain_exited`; one silent for `silenceMs` is stopped and fails it with `brain_stalled`. Nothing
 *   is retried by itself: the server decides, so no effect happens twice.
 * - Tools (M4-01): without `run.tools` a `tool_use` from the model is a breach: the process is stopped and the run
 *   fails with `tool_blocked`. With them, the process gets the runner's `disruptive-tools` MCP server, registered on
 *   the bridge for this process; a call reaches the process's current run as `requestTool` (a `tool.request` to the
 *   server), and a `tool_use` of one of those tools is proof of work, any other still `tool_blocked`. While a call
 *   waits for the server (an approval may take long) the silence timer is paused. The tool list is part of what a
 *   process must match to be reused.
 * - Each message's fate is in the journal, so a message the server sends again (the runner restarted, the socket
 *   fell) has no effect twice:
 *   - accepted only on proof the model is working on it (a delta, its reply or a tool request); never on `init`, and
 *     never when the CLI refuses the turn before the model sees it (sign-in, plan limit, unknown model). Such a
 *     message is written again in full;
 *   - an accepted message is not written again: the CLI is asked to go on from where it was instead;
 *   - a completed message (its turn succeeded) asks for no other turn: the run is `done` at once.
 * - The CLI session is the one the journal bound: an `init` or `result` naming another session id fails the run with
 *   `session_mismatch` and stops the process, and nothing is recorded for it. Nothing is bound before the run really
 *   starts (`session_busy`, a full runner or a failed spawn leave the journal as it was).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { type Logger, silentLogger } from "../log.ts";
import { realScheduler, type Scheduler } from "../scheduler.ts";
import type { BrainDriver, RunInfo, RunIO, ToolSettlement } from "../sessions.ts";
import { type BridgeHandle, CLAUDE_TOOL_PREFIX, hasTools, type ToolBridge, toolsKey } from "../tools/bridge.ts";
import { type Binding, canonicalUuid, type SessionJournal } from "./journal.ts";
import {
  type ClaudePaths,
  claudeArgs,
  claudeEnv,
  claudeMcpConfig,
  credentialsFile,
  instructionsFile,
  LaunchError,
  mcpConfigFile,
  projectDir,
} from "./launch.ts";
import type { CliProcess, SpawnCli } from "./process.ts";
import { ClaudeStreamParser, type StreamEvent, userMessageLine } from "./stream.ts";

/** Written instead of a message the CLI already read (it is in the session's history already). */
export const ALREADY_DELIVERED_NOTE =
  "(A conexão com o servidor caiu e voltou. A mensagem anterior já está nesta conversa: continue de onde parou, sem repetir o que já fez.)";

export const DEFAULT_IDLE_MS = 10 * 60_000;
export const DEFAULT_SILENCE_MS = 15 * 60_000;
export const DEFAULT_MAX_PROCESSES = 4;

export interface ClaudeDriverOptions {
  readonly paths: ClaudePaths;
  readonly journal: SessionJournal;
  readonly spawn: SpawnCli;
  /** The runner's environment, filtered by `claudeEnv` before any CLI sees it. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly command?: string;
  readonly scheduler?: Scheduler;
  readonly log?: Logger;
  /** A process without a turn this long is stopped (the next turn resumes the session). */
  readonly idleMs?: number;
  /** A turn whose CLI prints nothing this long is stopped. */
  readonly silenceMs?: number;
  /** Most CLI processes alive at once (2.5 GB per container). */
  readonly maxProcesses?: number;
  /** The tool bridge and the command that starts `mcp-server.ts`. Absent: runs never get tools. */
  readonly tools?: { readonly bridge: ToolBridge; readonly command: string; readonly args: readonly string[] };
}

interface Turn {
  readonly run: RunInfo;
  readonly io: RunIO;
  readonly queue: { messageId: string; text: string }[];
  /** The message written and not answered yet; `accepted` once the model is provably working on it. */
  current: { messageId: string; accepted: boolean } | undefined;
  silence: unknown;
  /** Tool calls waiting for the server: the silence timer stays off meanwhile. */
  pendingTools: number;
}

interface Proc {
  readonly cli: CliProcess;
  readonly parser: ClaudeStreamParser;
  readonly sessionId: string;
  readonly projectId: string;
  /** The CLI's session id (canonical): the one it was started with. It never changes for a process. */
  readonly cliSession: string;
  readonly model: string;
  readonly prefix: string;
  /** `toolsKey` of the tools the process was started with ("" for none). */
  readonly toolsKey: string;
  /** The process's registration on the bridge, and its tools' exposed names. */
  readonly bridge: BridgeHandle | undefined;
  readonly exposed: ReadonlySet<string>;
  readonly mcpFile: string | undefined;
  turn: Turn | undefined;
  idle: unknown;
  usedAt: number;
  dead: boolean;
}

export class ClaudeCodeDriver implements BrainDriver {
  private readonly procs = new Map<string, Proc>();
  private readonly turns = new Map<string, Proc>();
  private readonly scheduler: Scheduler;
  private readonly log: Logger;

  constructor(private readonly opts: ClaudeDriverOptions) {
    this.scheduler = opts.scheduler ?? realScheduler;
    this.log = opts.log ?? silentLogger;
  }

  /** CLI processes alive now. */
  get processes(): number {
    return this.procs.size;
  }

  start(run: RunInfo, io: RunIO): void {
    if (run.brain.kind !== "claude") {
      io.failed("brain_unavailable");
      return;
    }
    // The device-code sign-in writes this file. Without it nothing starts: no other account, no paid fallback.
    if (!existsSync(credentialsFile(this.opts.paths))) {
      this.log("warn", "claude is not signed in", { runId: run.runId });
      io.failed("login_required");
      return;
    }
    // Busy first: a refused run changes nothing (not the journal, not the process).
    const sessionKey = canonicalUuid(run.sessionId) ?? run.sessionId;
    let proc = this.procs.get(sessionKey);
    if (proc?.turn) {
      io.failed("session_busy");
      return;
    }
    const bound = this.opts.journal.plan(run.sessionId, run.projectId, run.resumeId);
    if (!bound.ok) {
      this.log("warn", "session binding refused", { runId: run.runId, code: bound.code });
      io.failed(bound.code);
      return;
    }
    let promptFile: string;
    let cwd: string;
    try {
      promptFile = this.writeInstructions(bound.sessionId, run.instructions);
      cwd = projectDir(this.opts.paths, bound.projectId);
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
    } catch {
      io.failed("runner_error");
      return;
    }
    const prefix = createHash("sha256").update(run.instructions).digest("hex");
    const tools = this.opts.tools && hasTools(run.tools) ? run.tools : undefined;
    const key = toolsKey(tools);
    if (
      proc &&
      (proc.cliSession !== bound.cliSession ||
        proc.model !== run.brain.model ||
        proc.prefix !== prefix ||
        proc.projectId !== bound.projectId ||
        proc.toolsKey !== key)
    ) {
      this.stop(proc, "replaced");
      proc = undefined;
    }
    if (!proc) {
      if (!this.makeRoom()) {
        io.failed("capacity");
        return;
      }
      try {
        proc = this.spawn(run, bound, promptFile, cwd, prefix, key);
      } catch (error) {
        io.failed(error instanceof LaunchError ? "invalid_brain" : "brain_unavailable");
        return;
      }
    }
    // The run starts now: only now is its binding recorded.
    this.opts.journal.commit(bound);
    if (proc.idle !== undefined) this.scheduler.clear(proc.idle);
    proc.idle = undefined;
    const turn: Turn = { run, io, queue: [], current: undefined, silence: undefined, pendingTools: 0 };
    proc.turn = turn;
    proc.usedAt = this.scheduler.now();
    this.turns.set(run.runId, proc);
    // A run whose message never comes does not hold the process forever.
    this.armSilence(proc, turn);
    run.signal.addEventListener("abort", () => this.aborted(run.runId, turn), { once: true });
  }

  message(runId: string, messageId: string, text: string): void {
    const proc = this.turns.get(runId);
    const turn = proc?.turn;
    if (!proc || !turn || turn.run.runId !== runId) return;
    turn.queue.push({ messageId, text });
    if (!turn.current) this.writeNext(proc, turn);
  }

  /** Stops every process (the runner is stopping). Runs still open were already aborted by the session host. */
  close(): void {
    for (const proc of [...this.procs.values()]) this.stop(proc, "closed");
  }

  private spawn(
    run: RunInfo,
    bound: Extract<Binding, { ok: true }>,
    promptFile: string,
    cwd: string,
    prefix: string,
    key: string,
  ): Proc {
    let self: Proc | undefined;
    const toolsOpt = this.opts.tools;
    const tools = toolsOpt && hasTools(run.tools) ? run.tools : undefined;
    let handle: BridgeHandle | undefined;
    let mcpFile: string | undefined;
    let args: string[];
    try {
      if (tools && toolsOpt) {
        handle = toolsOpt.bridge.register(tools, (name, toolArgs) => this.toolCall(self, name, toolArgs), "claude");
        mcpFile = this.writeMcpConfig(
          bound.sessionId,
          claudeMcpConfig(handle.mcpServer(toolsOpt.command, toolsOpt.args)),
        );
      }
      args = claudeArgs({
        model: run.brain.model,
        instructionsFile: promptFile,
        cliSession: bound.cliSession,
        resume: bound.resume,
        ...(handle && mcpFile
          ? { tools: { mcpConfigFile: mcpFile, allowed: handle.tools.map((t) => `${CLAUDE_TOOL_PREFIX}${t.name}`) } }
          : {}),
      });
    } catch (error) {
      handle?.close();
      if (mcpFile) rmSync(mcpFile, { force: true });
      throw error;
    }
    const parser = new ClaudeStreamParser();
    let cli: CliProcess;
    try {
      cli = this.opts.spawn({
        command: this.opts.command ?? "claude",
        args,
        cwd,
        env: claudeEnv(this.opts.paths, this.opts.env ?? {}),
        onLine: (line) => {
          if (self && !self.dead) this.onLine(self, line);
        },
        onExit: (code) => {
          if (self) this.onExit(self, code);
        },
      });
    } catch (error) {
      handle?.close();
      if (mcpFile) rmSync(mcpFile, { force: true });
      throw error;
    }
    self = {
      cli,
      parser,
      sessionId: bound.sessionId,
      projectId: bound.projectId,
      cliSession: bound.cliSession,
      model: run.brain.model,
      prefix,
      toolsKey: key,
      bridge: handle,
      exposed: new Set(handle?.tools.map((t) => t.name) ?? []),
      mcpFile,
      turn: undefined,
      idle: undefined,
      usedAt: this.scheduler.now(),
      dead: false,
    };
    this.procs.set(self.sessionId, self);
    this.log("info", "claude session started", {
      runId: run.runId,
      resume: bound.resume,
      tools: handle?.tools.length ?? 0,
    });
    return self;
  }

  /** A call from the process's MCP server: it goes to the process's current run, never to another. */
  private async toolCall(proc: Proc | undefined, name: string, args: Record<string, unknown>): Promise<ToolSettlement> {
    const turn = proc?.turn;
    if (!proc || proc.dead || !turn) return { outcome: "expired" };
    turn.pendingTools++;
    if (turn.silence !== undefined) this.scheduler.clear(turn.silence);
    turn.silence = undefined;
    try {
      return await turn.io.requestTool(name, args);
    } finally {
      turn.pendingTools--;
      if (proc.turn === turn && turn.pendingTools === 0) this.armSilence(proc, turn);
    }
  }

  private writeMcpConfig(sessionId: string, content: string): string {
    const file = mcpConfigFile(this.opts.paths, sessionId);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = join(dirname(file), `.${crypto.randomUUID()}.tmp`);
    writeFileSync(tmp, content, { mode: 0o600 });
    renameSync(tmp, file);
    return file;
  }

  /** Forgets the process's bridge registration and its MCP config (it holds the token). */
  private releaseTools(proc: Proc): void {
    proc.bridge?.close();
    if (proc.mcpFile) {
      try {
        rmSync(proc.mcpFile, { force: true });
      } catch {
        // best effort: the next process of the session overwrites it
      }
    }
  }

  private writeNext(proc: Proc, turn: Turn): void {
    for (;;) {
      const next = turn.queue.shift();
      if (!next) {
        // Every message of the run was answered in an earlier run: done, with no other turn.
        if (!turn.current) this.finish(proc, turn);
        return;
      }
      const state = this.opts.journal.messageState(proc.sessionId, next.messageId);
      if (state === "completed") {
        this.log("info", "message already answered; no new turn", { runId: turn.run.runId });
        continue;
      }
      const accepted = state === "accepted";
      if (accepted) this.log("info", "message already in the session; asking to go on", { runId: turn.run.runId });
      proc.parser.beginTurn();
      turn.current = { messageId: next.messageId, accepted };
      this.armSilence(proc, turn);
      if (!proc.cli.write(userMessageLine(accepted ? ALREADY_DELIVERED_NOTE : next.text)))
        this.fail(proc, turn, "brain_exited");
      return;
    }
  }

  private onLine(proc: Proc, line: string): void {
    const turn = proc.turn;
    for (const event of proc.parser.push(line)) {
      if ((event.kind === "init" || event.kind === "result") && event.session !== undefined) {
        if (!this.sameSession(proc, event.session)) return;
        if (event.kind === "init") this.opts.journal.markCreated(proc.sessionId, proc.cliSession);
      }
      if (!turn || proc.turn !== turn) continue;
      this.armSilence(proc, turn);
      if (
        turn.current &&
        !turn.current.accepted &&
        (event.kind === "delta" || event.kind === "reply" || event.kind === "tool_use")
      ) {
        // Proof the model is working on the message: it is in the session's history now.
        turn.current.accepted = true;
        this.opts.journal.markMessage(proc.sessionId, turn.current.messageId, "accepted");
      }
      this.onEvent(proc, turn, event);
      if (proc.turn !== turn) return;
    }
  }

  /** The CLI named another session than the one it was started with: stop it, record nothing. */
  private sameSession(proc: Proc, session: string): boolean {
    if (canonicalUuid(session) === proc.cliSession) return true;
    this.log("warn", "claude named another session; stopping", {});
    if (proc.turn) this.fail(proc, proc.turn, "session_mismatch");
    else this.stop(proc, "session_mismatch");
    return false;
  }

  private onEvent(proc: Proc, turn: Turn, event: StreamEvent): void {
    switch (event.kind) {
      case "init":
        this.checkInit(proc, turn, event);
        return;
      case "reply":
        return;
      case "delta":
        turn.io.delta(event.text);
        return;
      case "tool_use":
        if (event.name.startsWith(CLAUDE_TOOL_PREFIX) && proc.exposed.has(event.name.slice(CLAUDE_TOOL_PREFIX.length)))
          return;
        this.log("warn", "model asked for a tool it was not given; stopping", { runId: turn.run.runId });
        this.fail(proc, turn, "tool_blocked");
        return;
      case "result": {
        if (event.session !== undefined) this.opts.journal.markCreated(proc.sessionId, proc.cliSession);
        if (event.usage) turn.io.usage(event.usage.model, event.usage.inputTokens, event.usage.outputTokens);
        if (event.failure) {
          if (event.failure === "resume_unavailable") this.opts.journal.reset(proc.sessionId);
          this.fail(proc, turn, event.failure);
          return;
        }
        if (turn.current) this.opts.journal.markMessage(proc.sessionId, turn.current.messageId, "completed");
        turn.current = undefined;
        this.writeNext(proc, turn);
        return;
      }
    }
  }

  /**
   * What the CLI says it started with (issue #347). The run's tools must all be there: a bridge the MCP server could
   * not reach (a proxy in the way, a refused token) used to leave the model with no tool and no warning, and it made
   * some up. Then the turn fails with `tools_unavailable` before the model answers. Built-in tools and a memory folder
   * should never show: they are only logged (the `tool_use` guard still stops any call to them).
   */
  private checkInit(proc: Proc, turn: Turn, event: Extract<StreamEvent, { kind: "init" }>): void {
    const runId = turn.run.runId;
    if (event.memory) this.log("warn", "claude reports a memory folder; auto-memory should be off", { runId });
    if (event.tools === undefined) return;
    const builtin = event.tools.filter((name) => !name.startsWith(CLAUDE_TOOL_PREFIX));
    if (builtin.length > 0)
      this.log("warn", "claude reports built-in tools; they should be off", {
        runId,
        count: builtin.length,
        tools: builtin.slice(0, 20).join(","),
      });
    if (proc.exposed.size === 0) return;
    const offered = new Set(
      event.tools.filter((name) => name.startsWith(CLAUDE_TOOL_PREFIX)).map((n) => n.slice(CLAUDE_TOOL_PREFIX.length)),
    );
    const missing = [...proc.exposed].filter((name) => !offered.has(name)).length;
    if (missing === 0) return;
    // Counts and a yes/no only: never the token, the bridge's URL or the tools' arguments.
    this.log("error", "claude started without the run's tools; failing the turn", {
      runId,
      expected: proc.exposed.size,
      missing,
      bridgeReached: proc.bridge?.listed() ?? false,
    });
    this.fail(proc, turn, "tools_unavailable");
  }

  private onExit(proc: Proc, code: number | null): void {
    if (proc.dead) return;
    proc.dead = true;
    this.releaseTools(proc);
    if (this.procs.get(proc.sessionId) === proc) this.procs.delete(proc.sessionId);
    if (proc.idle !== undefined) this.scheduler.clear(proc.idle);
    const turn = proc.turn;
    if (!turn) return;
    this.log("warn", "claude exited during a turn", { runId: turn.run.runId, code: code ?? -1 });
    this.release(proc, turn);
    turn.io.failed("brain_exited");
  }

  /** The run's signal fired: interrupt, the run ended elsewhere, or the runner stops. */
  private aborted(runId: string, turn: Turn): void {
    const proc = this.turns.get(runId);
    if (!proc || proc.turn !== turn) return;
    // The turn was still open: the session host already sent its result (`interrupted`), so only stop the CLI.
    this.release(proc, turn);
    this.stop(proc, "interrupted");
  }

  /** Every message of the turn was answered: the run is done, and the next turn resumes this session. */
  private finish(proc: Proc, turn: Turn): void {
    this.release(proc, turn);
    turn.io.done(proc.cliSession);
  }

  private fail(proc: Proc, turn: Turn, code: string): void {
    this.release(proc, turn);
    this.stop(proc, code);
    turn.io.failed(code);
  }

  /** Detaches the turn from its process; the process waits for the next turn of its session. */
  private release(proc: Proc, turn: Turn): void {
    if (turn.silence !== undefined) this.scheduler.clear(turn.silence);
    turn.silence = undefined;
    if (this.turns.get(turn.run.runId) === proc) this.turns.delete(turn.run.runId);
    if (proc.turn !== turn) return;
    proc.turn = undefined;
    proc.usedAt = this.scheduler.now();
    if (proc.dead) return;
    proc.idle = this.scheduler.set(() => this.stop(proc, "idle"), this.opts.idleMs ?? DEFAULT_IDLE_MS);
  }

  private stop(proc: Proc, why: string): void {
    if (proc.idle !== undefined) this.scheduler.clear(proc.idle);
    proc.idle = undefined;
    if (proc.turn) {
      const turn = proc.turn;
      if (turn.silence !== undefined) this.scheduler.clear(turn.silence);
      this.turns.delete(turn.run.runId);
      proc.turn = undefined;
    }
    if (this.procs.get(proc.sessionId) === proc) this.procs.delete(proc.sessionId);
    if (proc.dead) return;
    proc.dead = true;
    this.releaseTools(proc);
    this.log("info", "claude session stopped", { why });
    proc.cli.kill();
  }

  private armSilence(proc: Proc, turn: Turn): void {
    if (turn.silence !== undefined) this.scheduler.clear(turn.silence);
    turn.silence = undefined;
    if (turn.pendingTools > 0) return;
    turn.silence = this.scheduler.set(() => {
      if (proc.turn !== turn) return;
      this.log("warn", "claude silent too long; stopping", { runId: turn.run.runId });
      this.fail(proc, turn, "brain_stalled");
    }, this.opts.silenceMs ?? DEFAULT_SILENCE_MS);
  }

  /** Frees a slot for a new process: the least recently used idle one goes. False when all are busy. */
  private makeRoom(): boolean {
    const max = this.opts.maxProcesses ?? DEFAULT_MAX_PROCESSES;
    while (this.procs.size >= max) {
      const idle = [...this.procs.values()].filter((p) => !p.turn).sort((a, b) => a.usedAt - b.usedAt)[0];
      if (!idle) return false;
      this.stop(idle, "capacity");
    }
    return true;
  }

  /** Writes the session's instruction file only when its content changed (same bytes, warm cache). */
  private writeInstructions(sessionId: string, instructions: string): string {
    const file = instructionsFile(this.opts.paths, sessionId);
    let current: string | undefined;
    try {
      current = readFileSync(file, "utf8");
    } catch {
      current = undefined;
    }
    if (current !== instructions) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = join(dirname(file), `.${crypto.randomUUID()}.tmp`);
      writeFileSync(tmp, instructions, { mode: 0o600 });
      renameSync(tmp, file);
    }
    return file;
  }
}
