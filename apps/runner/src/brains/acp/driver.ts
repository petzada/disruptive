/**
 * The ACP brain of a bot's container: Gemini CLI, or another agent of `ACP_AGENTS`, driven over the Agent Client
 * Protocol (spec M2-04 §Integrar cérebros por API e ACP; ADR 0004 "Gemini e outras CLIs via ACP"). `brain.model` is
 * `agent/model` (`gemini/<model>`). Same turn path and rules as Claude Code's driver:
 *
 * - The agent drives the loop. One process per server session, kept between turns (`idleMs`), in the project's own
 *   folder; a process of another project, agent, model or prefix is replaced, never reused. The ACP session id is the
 *   `resumeId`; a new process continues it with `session/load` when the agent can, and a session it cannot load ends
 *   the run with `resume_unavailable` (the next turn starts a new one in the same project).
 * - The key comes only from the `CredentialProvider` (the Vault, M2-08), into the agent's own environment, built from
 *   an allowlist. None: `credential_missing`, and no process starts.
 * - The client offers no file system and no terminal, ever: a file or terminal request stops the process and fails
 *   the run with `tool_blocked`. Without `run.tools` the agent gets no MCP server (`mcpServers: []`), every permission
 *   it asks is refused, and a tool call it reports stops it with `tool_blocked`. With them (M4-01) the agent gets the
 *   runner's `disruptive-tools` server in `mcpServers` (registered on the bridge for this process; its calls reach the
 *   process's current run as `tool.request`), and a tool call or permission request of one of those tools is let
 *   through (the permission answer is the agent's `allow_once` option). Anything else still stops it.
 *   How "one of those tools" is told (`isOurToolCall`): ACP names a call only by `toolCallId`, `title` and `kind`, and
 *   agents differ. A call is ours when its `kind` is not one of the agent's own effects (`execute`, `edit`, `delete`,
 *   `move`, `fetch`) and its `toolCallId` or `title` starts with an offered tool's exposed or real name, bare or behind
 *   the server's name (`disruptive-tools__x`, `mcp__disruptive-tools__x`, `mcp_disruptive-tools_x`), followed by
 *   nothing, `-`, a space or `(` (Gemini CLI ids are `<name>-<time>`). Updates of an id let through are let through.
 *   Letting a call through runs nothing by itself: our tools only run through the bridge, and the server decides.
 * - Stable prefix: ACP has no system prompt, so the bot's instructions go once, ahead of the first message of a new
 *   session, and stay in the agent's history.
 * - Interrupt sends `session/cancel` and stops the process. A process that dies mid-turn gives `brain_exited`, one
 *   silent too long `brain_stalled`. A model unavailable or a refused key end the run with a code and keep the session,
 *   so the conversation goes on. Nothing is retried here.
 * - Usage: the `usage` an agent reports with its prompt response, when it does.
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";

import { canonicalUuid } from "../../claude/journal.ts";
import { type ClaudePaths, projectDir } from "../../claude/launch.ts";
import type { CliProcess, SpawnCli } from "../../claude/process.ts";
import { classify } from "../../claude/stream.ts";
import { type Logger, silentLogger } from "../../log.ts";
import { realScheduler, type Scheduler } from "../../scheduler.ts";
import type { BrainDriver, RunInfo, RunIO, ToolSettlement } from "../../sessions.ts";
import { type BridgeHandle, hasTools, MCP_SERVER_NAME, type ToolBridge, toolsKey } from "../../tools/bridge.ts";
import { type CredentialProvider, fetchCredential } from "../credentials.ts";
import { splitRoute } from "../failures.ts";
import type { BrainStore } from "../store.ts";
import { type AcpAgent, acpAgent, acpEnv, isAcpModel } from "./agents.ts";
import { JSONRPC_METHOD_NOT_FOUND, JsonRpcPeer, RpcClosed, RpcError } from "./rpc.ts";

export const ACP_PROTOCOL_VERSION = 1;
export const DEFAULT_ACP_IDLE_MS = 10 * 60_000;
export const DEFAULT_ACP_SILENCE_MS = 15 * 60_000;
export const DEFAULT_ACP_MAX_PROCESSES = 2;
/** ACP's "authentication required" error. */
export const ACP_AUTH_REQUIRED = -32000;

const SESSION = /^[A-Za-z0-9._:-]{1,200}$/;

export interface AcpDriverOptions {
  readonly paths: ClaudePaths;
  readonly store: BrainStore;
  readonly credentials: CredentialProvider;
  readonly spawn: SpawnCli;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly scheduler?: Scheduler;
  readonly log?: Logger;
  readonly idleMs?: number;
  readonly silenceMs?: number;
  readonly maxProcesses?: number;
  /** The tool bridge and the command that starts `mcp-server.ts`. Absent: runs never get tools. */
  readonly tools?: { readonly bridge: ToolBridge; readonly command: string; readonly args: readonly string[] };
}

/** ACP tool kinds that are the agent's own effects, never one of ours. */
const AGENT_EFFECT_KINDS: ReadonlySet<string> = new Set(["execute", "edit", "delete", "move", "fetch"]);
const NAME_PREFIXES = ["", `${MCP_SERVER_NAME}__`, `mcp__${MCP_SERVER_NAME}__`, `mcp_${MCP_SERVER_NAME}_`];

/** See the header: whether a call the agent reports is one of the offered tools. */
export function isOurToolCall(names: ReadonlySet<string>, call: Record<string, unknown>): boolean {
  if (names.size === 0) return false;
  if (typeof call.kind === "string" && AGENT_EFFECT_KINDS.has(call.kind)) return false;
  for (const field of [call.toolCallId, call.title]) {
    if (typeof field !== "string") continue;
    for (const name of names)
      for (const prefix of NAME_PREFIXES) {
        const full = `${prefix}${name}`;
        if (field === full) return true;
        if (field.startsWith(full) && ["-", " ", "("].includes(field.charAt(full.length))) return true;
      }
  }
  return false;
}

interface Turn {
  readonly run: RunInfo;
  readonly io: RunIO;
  readonly sessionId: string;
  readonly agent: AcpAgent;
  readonly model: string;
  readonly queue: { messageId: string; text: string }[];
  received: number;
  current: string | undefined;
  proc: Proc | undefined;
  ended: boolean;
  silence: unknown;
  /** Tool calls waiting for the server: no silence timer meanwhile. */
  pendingTools: number;
}

interface Proc {
  readonly cli: CliProcess;
  readonly rpc: JsonRpcPeer;
  readonly sessionId: string;
  readonly projectId: string;
  readonly agentId: string;
  readonly model: string;
  readonly prefix: string;
  readonly toolsKey: string;
  readonly bridge: BridgeHandle | undefined;
  /** Exposed and real names of the process's tools (`isOurToolCall`). */
  readonly toolNames: ReadonlySet<string>;
  /** Tool call ids let through. */
  readonly allowedCalls: Set<string>;
  acpSession: string | undefined;
  /** The instructions still have to go ahead of the next message (a new ACP session). */
  needsPrefix: boolean;
  /** `session/load` is replaying the history: its updates are not this turn's. */
  loading: boolean;
  turn: Turn | undefined;
  idle: unknown;
  usedAt: number;
  dead: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

export class AcpBrainDriver implements BrainDriver {
  private readonly procs = new Map<string, Proc>();
  private readonly bySession = new Map<string, Turn>();
  private readonly byRun = new Map<string, Turn>();
  private readonly scheduler: Scheduler;
  private readonly log: Logger;

  constructor(private readonly opts: AcpDriverOptions) {
    this.scheduler = opts.scheduler ?? realScheduler;
    this.log = opts.log ?? silentLogger;
  }

  get processes(): number {
    return this.procs.size;
  }

  start(run: RunInfo, io: RunIO): void {
    if (run.brain.kind !== "acp") {
      io.failed("brain_unavailable");
      return;
    }
    const route = splitRoute(run.brain.model);
    const agent = route ? acpAgent(route.provider) : undefined;
    if (!route || !agent || !isAcpModel(route.model)) {
      io.failed("invalid_brain");
      return;
    }
    const key = canonicalUuid(run.sessionId) ?? run.sessionId;
    if (this.bySession.has(key)) {
      io.failed("session_busy");
      return;
    }
    const plan = this.opts.store.plan(run.sessionId, run.projectId, run.resumeId);
    if (!plan.ok) {
      this.log("warn", "acp session binding refused", { runId: run.runId, code: plan.code });
      io.failed(plan.code);
      return;
    }
    const turn: Turn = {
      run,
      io,
      sessionId: plan.sessionId,
      agent,
      model: route.model,
      queue: [],
      received: 0,
      current: undefined,
      proc: undefined,
      ended: false,
      silence: undefined,
      pendingTools: 0,
    };
    this.bySession.set(plan.sessionId, turn);
    this.byRun.set(run.runId, turn);
    run.signal.addEventListener("abort", () => this.aborted(turn), { once: true });
    this.armSilence(turn);
    void this.prepare(turn, plan.projectId, plan.entry?.resumeId);
  }

  message(runId: string, messageId: string, text: string): void {
    const turn = this.byRun.get(runId);
    if (!turn || turn.ended) return;
    turn.queue.push({ messageId, text });
    turn.received++;
    this.pump(turn);
  }

  close(): void {
    for (const turn of [...this.byRun.values()]) this.end(turn);
    for (const proc of [...this.procs.values()]) this.stop(proc, "closed");
  }

  private async prepare(turn: Turn, projectId: string, resumeId: string | undefined): Promise<void> {
    const controller = new AbortController();
    turn.run.signal.addEventListener("abort", () => controller.abort(), { once: true });
    const cred = await fetchCredential(this.opts.credentials, {
      provider: turn.agent.id,
      projectId,
      sessionId: turn.sessionId,
      signal: controller.signal,
    });
    if (turn.ended) return;
    if (!cred.ok) {
      this.log("warn", "no credential for the acp brain", { runId: turn.run.runId, agent: turn.agent.id });
      this.fail(turn, "credential_missing");
      return;
    }
    const prefix = createHash("sha256").update(turn.run.instructions).digest("hex");
    const key = toolsKey(this.opts.tools && hasTools(turn.run.tools) ? turn.run.tools : undefined);
    let proc = this.procs.get(turn.sessionId);
    if (
      proc &&
      (proc.dead ||
        proc.projectId !== projectId ||
        proc.agentId !== turn.agent.id ||
        proc.model !== turn.model ||
        proc.prefix !== prefix ||
        proc.toolsKey !== key ||
        proc.acpSession !== resumeId)
    ) {
      this.stop(proc, "replaced");
      proc = undefined;
    }
    if (proc) {
      this.attach(proc, turn);
      this.pump(turn);
      return;
    }
    if (!this.makeRoom()) {
      this.fail(turn, "capacity");
      return;
    }
    let cwd: string;
    try {
      cwd = projectDir(this.opts.paths, projectId);
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
    } catch {
      this.fail(turn, "runner_error");
      return;
    }
    try {
      proc = this.spawn(turn, projectId, prefix, key, cwd, cred.credential.secret.reveal());
    } catch {
      this.fail(turn, "brain_unavailable");
      return;
    }
    this.attach(proc, turn);
    try {
      const init = await proc.rpc.request("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        // No file system, no terminal: the agent gets nothing of the container through the client.
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
      if (turn.ended) return;
      const caps = isObj(init) && isObj(init.agentCapabilities) ? init.agentCapabilities : {};
      if (resumeId !== undefined) {
        if (caps.loadSession !== true) {
          this.opts.store.reset(turn.sessionId);
          this.fail(turn, "resume_unavailable");
          return;
        }
        proc.loading = true;
        let loaded = true;
        try {
          await proc.rpc.request("session/load", { sessionId: resumeId, cwd, mcpServers: this.mcpServers(proc) });
        } catch (error) {
          // The agent no longer has the session: start a new one next time. A dead agent or a refused key is not that.
          const code = this.failureOf(error);
          if (code !== "brain_failed" && code !== "resume_unavailable") throw error;
          loaded = false;
        } finally {
          proc.loading = false;
        }
        if (turn.ended) return;
        if (!loaded) {
          this.opts.store.reset(turn.sessionId);
          this.fail(turn, "resume_unavailable");
          return;
        }
        proc.acpSession = resumeId;
      } else {
        const created = await proc.rpc.request("session/new", { cwd, mcpServers: this.mcpServers(proc) });
        if (turn.ended) return;
        const id = isObj(created) && typeof created.sessionId === "string" ? created.sessionId : "";
        if (!SESSION.test(id)) {
          this.fail(turn, "brain_failed");
          return;
        }
        proc.acpSession = id;
        proc.needsPrefix = true;
        // The run really starts now: only now is the session bound.
        this.opts.store.bind(turn.sessionId, projectId, id);
      }
    } catch (error) {
      if (turn.ended) return;
      const code = this.failureOf(error);
      this.fail(turn, code);
      return;
    }
    this.pump(turn);
  }

  /** `disruptive-tools` when the process has tools, nothing otherwise. */
  private mcpServers(proc: Proc): unknown[] {
    const tools = this.opts.tools;
    if (!proc.bridge || !tools) return [];
    const server = proc.bridge.mcpServer(tools.command, tools.args);
    return [
      {
        name: MCP_SERVER_NAME,
        command: server.command,
        args: [...server.args],
        env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
      },
    ];
  }

  /** A call from the process's MCP server: it goes to the process's current run, never to another. */
  private async toolCall(proc: Proc | undefined, name: string, args: Record<string, unknown>): Promise<ToolSettlement> {
    const turn = proc?.turn;
    if (!proc || proc.dead || !turn || turn.ended) return { outcome: "expired" };
    turn.pendingTools++;
    if (turn.silence !== undefined) this.scheduler.clear(turn.silence);
    turn.silence = undefined;
    try {
      return await turn.io.requestTool(name, args);
    } finally {
      turn.pendingTools--;
      if (!turn.ended && turn.pendingTools === 0) this.armSilence(turn);
    }
  }

  private spawn(turn: Turn, projectId: string, prefix: string, key: string, cwd: string, secret: string): Proc {
    let self: Proc | undefined;
    const toolsOpt = this.opts.tools;
    const handle =
      toolsOpt && hasTools(turn.run.tools)
        ? toolsOpt.bridge.register(turn.run.tools, (name, args) => this.toolCall(self, name, args), "acp")
        : undefined;
    let cli: CliProcess;
    try {
      cli = this.opts.spawn({
        command: turn.agent.command,
        args: turn.agent.args(turn.model),
        cwd,
        env: acpEnv(turn.agent, this.opts.paths.home, secret, this.opts.env ?? {}),
        onLine: (line) => {
          if (self && !self.dead) self.rpc.receive(line);
        },
        onExit: (code) => {
          if (self) this.onExit(self, code);
        },
      });
    } catch (error) {
      handle?.close();
      throw error;
    }
    const rpc = new JsonRpcPeer((line) => cli.write(line), {
      onRequest: (method, params) => (self ? this.onRequest(self, method, params) : undefined),
      onNotification: (method, params) => {
        if (self) this.onNotification(self, method, params);
      },
    });
    self = {
      cli,
      rpc,
      sessionId: turn.sessionId,
      projectId,
      agentId: turn.agent.id,
      model: turn.model,
      prefix,
      toolsKey: key,
      bridge: handle,
      toolNames: new Set(handle?.tools.flatMap((t) => [t.name, t.realName]) ?? []),
      allowedCalls: new Set(),
      acpSession: undefined,
      needsPrefix: false,
      loading: false,
      turn: undefined,
      idle: undefined,
      usedAt: this.scheduler.now(),
      dead: false,
    };
    this.procs.set(turn.sessionId, self);
    this.log("info", "acp agent started", { runId: turn.run.runId, agent: turn.agent.id });
    return self;
  }

  private attach(proc: Proc, turn: Turn): void {
    if (proc.idle !== undefined) this.scheduler.clear(proc.idle);
    proc.idle = undefined;
    proc.turn = turn;
    proc.usedAt = this.scheduler.now();
    turn.proc = proc;
  }

  private pump(turn: Turn): void {
    const proc = turn.proc;
    if (turn.ended || turn.current || !proc || proc.dead || proc.acpSession === undefined) return;
    for (;;) {
      const next = turn.queue.shift();
      if (!next) {
        if (turn.received > 0) this.finish(turn, proc);
        return;
      }
      if (this.opts.store.isCompleted(turn.sessionId, next.messageId)) {
        this.log("info", "message already answered; no new prompt", { runId: turn.run.runId });
        continue;
      }
      turn.current = next.messageId;
      void this.prompt(turn, proc, proc.acpSession, next);
      return;
    }
  }

  private async prompt(
    turn: Turn,
    proc: Proc,
    acpSession: string,
    next: { messageId: string; text: string },
  ): Promise<void> {
    const text = proc.needsPrefix ? `${turn.run.instructions}\n\n---\n\n${next.text}` : next.text;
    this.armSilence(turn);
    let result: unknown;
    try {
      result = await proc.rpc.request("session/prompt", {
        sessionId: acpSession,
        prompt: [{ type: "text", text }],
      });
    } catch (error) {
      if (turn.ended) return;
      const code = this.failureOf(error);
      if (code === "resume_unavailable") this.opts.store.reset(turn.sessionId);
      this.log("warn", "acp prompt failed", { runId: turn.run.runId, code });
      this.fail(turn, code);
      return;
    }
    if (turn.ended) return;
    const res = isObj(result) ? result : {};
    const usage = isObj(res.usage) ? res.usage : {};
    const inputTokens = num(usage.inputTokens) + num(usage.cachedReadTokens) + num(usage.cachedWriteTokens);
    const outputTokens = num(usage.outputTokens) + num(usage.thoughtTokens);
    if (inputTokens > 0 || outputTokens > 0) turn.io.usage(turn.model, inputTokens, outputTokens);
    if (res.stopReason === "cancelled") {
      // Only this runner cancels: the turn is already over.
      this.fail(turn, "interrupted");
      return;
    }
    proc.needsPrefix = false;
    this.opts.store.complete(turn.sessionId, next.messageId);
    turn.current = undefined;
    this.pump(turn);
  }

  private onNotification(proc: Proc, method: string, params: unknown): void {
    if (method !== "session/update" || !isObj(params) || params.sessionId !== proc.acpSession) return;
    const turn = proc.turn;
    if (!turn || turn.ended || proc.loading) return;
    this.armSilence(turn);
    const update = isObj(params.update) ? params.update : {};
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const content = isObj(update.content) ? update.content : {};
        if (content.type === "text" && typeof content.text === "string" && content.text && turn.current)
          turn.io.delta(content.text);
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        const id = typeof update.toolCallId === "string" ? update.toolCallId : "";
        if (id && proc.allowedCalls.has(id)) return;
        if (update.sessionUpdate === "tool_call" && isOurToolCall(proc.toolNames, update)) {
          if (id) proc.allowedCalls.add(id);
          return;
        }
        this.blocked(proc, "tool call");
        return;
      }
      default:
        return;
    }
  }

  /** The agent's own requests: no permission, no file system, no terminal. */
  private onRequest(proc: Proc, method: string, params: unknown): unknown {
    if (method === "session/request_permission") {
      const options = isObj(params) && Array.isArray(params.options) ? params.options : [];
      const toolCall = isObj(params) && isObj(params.toolCall) ? params.toolCall : {};
      const id = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : "";
      if ((id && proc.allowedCalls.has(id)) || isOurToolCall(proc.toolNames, toolCall)) {
        const allow = options.find(
          (o): o is Record<string, unknown> => isObj(o) && typeof o.optionId === "string" && o.kind === "allow_once",
        );
        if (allow) {
          if (id) proc.allowedCalls.add(id);
          return { outcome: { outcome: "selected", optionId: allow.optionId } };
        }
      }
      const reject = options.find(
        (o): o is Record<string, unknown> =>
          isObj(o) && typeof o.optionId === "string" && (o.kind === "reject_once" || o.kind === "reject_always"),
      );
      queueMicrotask(() => this.blocked(proc, "permission"));
      return { outcome: reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" } };
    }
    if (method.startsWith("fs/") || method.startsWith("terminal/")) queueMicrotask(() => this.blocked(proc, method));
    throw new RpcError(JSONRPC_METHOD_NOT_FOUND, "method not found");
  }

  /** The agent wants a tool it was not given: stop it, fail the turn. */
  private blocked(proc: Proc, what: string): void {
    const turn = proc.turn;
    if (!turn || turn.ended) return;
    this.log("warn", "acp agent asked for a tool it was not given; stopping", {
      runId: turn.run.runId,
      what: what.slice(0, 32),
    });
    this.fail(turn, "tool_blocked");
  }

  private failureOf(error: unknown): string {
    if (error instanceof RpcClosed) return "brain_exited";
    if (!(error instanceof RpcError)) return "brain_failed";
    const data = typeof error.data === "string" ? error.data : isObj(error.data) ? JSON.stringify(error.data) : "";
    const text = `${error.message} ${data}`.slice(0, 4_000);
    if (error.code === ACP_AUTH_REQUIRED && /auth/i.test(text)) return "credential_rejected";
    const code = classify(text);
    // The key came from the Vault: an agent that refuses it asks for another key, not for a sign-in.
    return code === "login_required" ? "credential_rejected" : code;
  }

  private onExit(proc: Proc, code: number | null): void {
    if (proc.dead) return;
    proc.dead = true;
    proc.bridge?.close();
    proc.rpc.close();
    if (this.procs.get(proc.sessionId) === proc) this.procs.delete(proc.sessionId);
    if (proc.idle !== undefined) this.scheduler.clear(proc.idle);
    const turn = proc.turn;
    if (!turn || turn.ended) return;
    this.log("warn", "acp agent exited during a turn", { runId: turn.run.runId, code: code ?? -1 });
    this.end(turn);
    turn.io.failed("brain_exited");
  }

  /** Interrupt, or the run ended elsewhere: cancel the prompt and stop the agent. */
  private aborted(turn: Turn): void {
    if (turn.ended) return;
    const proc = turn.proc;
    this.end(turn);
    if (proc && !proc.dead) {
      if (proc.acpSession !== undefined) proc.rpc.notify("session/cancel", { sessionId: proc.acpSession });
      this.stop(proc, "interrupted");
    }
  }

  private finish(turn: Turn, proc: Proc): void {
    const resumeId = proc.acpSession;
    this.end(turn);
    turn.io.done(resumeId);
  }

  private fail(turn: Turn, code: string): void {
    const proc = turn.proc;
    this.end(turn);
    // The session stays bound (the conversation is kept); only this process goes.
    if (proc) this.stop(proc, code);
    turn.io.failed(code);
  }

  /** Detaches the turn; its process waits for the session's next turn. Idempotent. */
  private end(turn: Turn): void {
    if (turn.ended) return;
    turn.ended = true;
    if (turn.silence !== undefined) this.scheduler.clear(turn.silence);
    turn.silence = undefined;
    if (this.bySession.get(turn.sessionId) === turn) this.bySession.delete(turn.sessionId);
    if (this.byRun.get(turn.run.runId) === turn) this.byRun.delete(turn.run.runId);
    const proc = turn.proc;
    if (!proc || proc.turn !== turn) return;
    proc.turn = undefined;
    proc.usedAt = this.scheduler.now();
    if (proc.dead) return;
    proc.idle = this.scheduler.set(() => this.stop(proc, "idle"), this.opts.idleMs ?? DEFAULT_ACP_IDLE_MS);
  }

  private stop(proc: Proc, why: string): void {
    if (proc.idle !== undefined) this.scheduler.clear(proc.idle);
    proc.idle = undefined;
    if (this.procs.get(proc.sessionId) === proc) this.procs.delete(proc.sessionId);
    if (proc.dead) return;
    proc.dead = true;
    proc.bridge?.close();
    proc.rpc.close();
    this.log("info", "acp agent stopped", { why });
    proc.cli.kill();
  }

  private armSilence(turn: Turn): void {
    if (turn.silence !== undefined) this.scheduler.clear(turn.silence);
    turn.silence = undefined;
    if (turn.pendingTools > 0) return;
    turn.silence = this.scheduler.set(() => {
      if (turn.ended) return;
      this.log("warn", "acp agent silent too long; stopping", { runId: turn.run.runId });
      this.fail(turn, "brain_stalled");
    }, this.opts.silenceMs ?? DEFAULT_ACP_SILENCE_MS);
  }

  private makeRoom(): boolean {
    const max = this.opts.maxProcesses ?? DEFAULT_ACP_MAX_PROCESSES;
    while (this.procs.size >= max) {
      const idle = [...this.procs.values()].filter((p) => !p.turn).sort((a, b) => a.usedAt - b.usedAt)[0];
      if (!idle) return false;
      this.stop(idle, "capacity");
    }
    return true;
  }
}
