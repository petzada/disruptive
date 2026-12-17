import type { SqlClient } from "../db/client.ts";
import type { Admission, ChannelEvent, MachineChannel } from "../machine/channel.ts";
import type { ToolSpec } from "../machine/contracts.ts";
import type { MachineLogger } from "../machine/supervisor.ts";
import { maintenance } from "../maintenance.ts";
import { withToolsNotice } from "./prefix.ts";
import { claim, closeTurn, enqueue, queuedScopes, turnFailure } from "./queue.ts";
import { type BrainKind, clearResume, recordDone, type SessionScope } from "./store.ts";

export interface TurnFallback {
  readonly kind: BrainKind;
  readonly model: string;
  readonly authorized: boolean;
}

export interface TurnRequest {
  readonly workspaceId: string;
  readonly botId: string;
  readonly projectId: string;
  readonly conversationId: string;
  /** Correções e respostas indicam a execução alvo ou um slot conhecido. */
  readonly replyToRunId?: string;
  readonly slot?: number;
  readonly runId: string;
  readonly messageId: string;
  readonly text: string;
  readonly brain: { readonly kind: BrainKind; readonly model: string };
  readonly fallback?: TurnFallback;
  /** The fixed prefix (`buildInstructionPrefix`). */
  readonly instructions: string;
}

export type TurnStart =
  | {
      readonly ok: true;
      readonly queued?: boolean;
      readonly runId?: string;
      readonly sessionId: string;
      readonly resumed: boolean;
      readonly duplicate: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "bot_not_in_project" | Extract<Admission, { ok: false }>["reason"];
      readonly sessionId?: string;
    };

/** A channel event with the workspace, project and conversation of its run. */
export type TurnEvent = ChannelEvent & {
  readonly workspaceId: string;
  readonly projectId?: string;
  readonly conversationId?: string;
  readonly messageId?: string;
};

export interface RunStartedInfo {
  readonly workspaceId: string;
  readonly botId: string;
  readonly projectId: string;
  readonly conversationId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly messageId: string;
}

interface ActiveRun extends SessionScope {
  sessionId: string;
  messageId: string;
  startedAt: number;
  resumed: boolean;
}

/** Um coordenador por servidor de máquinas. Só os comandos e as escritas são
 * serializados. Os runners trabalham em paralelo enquanto o banco está livre. */
export class SessionCoordinator {
  private readonly waiting = new Set<string>();
  private readonly active = new Map<string, ActiveRun>();
  private readonly listeners = new Set<(event: TurnEvent) => void>();
  private readonly limit: number;
  private readonly now: () => number;
  private pending: Promise<void> = Promise.resolve();

  constructor(
    private readonly sql: SqlClient,
    private readonly channel: MachineChannel,
    private readonly opts: {
      log?: MachineLogger;
      now?: () => number;
      maxSessions?: number;
      deferRecover?: boolean;
      onRunStarted?: (run: RunStartedInfo) => void;
      /**
       * As ferramentas do turno (`session.start.tools`), calculadas pelo gateway para o bot e o projeto do turno.
       * Ausente, ou se falhar: o turno começa sem ferramenta alguma (falha fechada).
       */
      toolsFor?: (run: { botId: string; runId: string; sessionId: string }) => Promise<readonly ToolSpec[]>;
    } = {},
  ) {
    this.limit = opts.maxSessions ?? 2;
    if (!Number.isInteger(this.limit) || this.limit < 1 || this.limit > 8) throw new RangeError("maxSessions");
    this.now = opts.now ?? Date.now;
    channel.subscribe((event) => this.onEvent(event));
    channel.onAvailable((botId) => void this.serial(() => this.resume(botId)));
    if (!opts.deferRecover) void this.serial(() => this.recoverRuns());
  }

  /** Recupera turnos em aberto após as migrações (usado quando `deferRecover: true`). */
  recover(): Promise<void> {
    return this.serial(() => this.recoverRuns());
  }

  subscribe(listener: (event: TurnEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.pending.then(work);
    this.pending = result.then(
      () => {},
      () => this.opts.log?.("error", "falha ao processar fila de sessões"),
    );
    return result;
  }

  settled() {
    return this.pending;
  }

  private async recoverRuns() {
    // O supervisor substitui as instâncias ao reiniciar. A entrega de algo já
    // em execução é incerta e não se pode reenviar nem confiar em um ack antigo.
    const lost = await this.sql.query<{
      workspace_id: string;
      bot_id: string;
      conversation_id: string;
      session_id: string;
      run_id: string;
      message_id: string;
    }>(
      `UPDATE bot_turn SET state='lost',payload=NULL WHERE state='running'
       RETURNING workspace_id,bot_id,conversation_id,session_id,run_id,message_id`,
    );
    for (const row of lost)
      this.publish({
        type: "lost",
        workspaceId: row.workspace_id,
        botId: row.bot_id,
        conversationId: row.conversation_id,
        sessionId: row.session_id,
        runId: row.run_id,
        messageId: row.message_id,
      });
    for (const row of await this.sql.query<{ run_id: string }>("SELECT run_id FROM bot_turn WHERE state='queued'"))
      this.waiting.add(row.run_id);
    await this.resume();
  }

  private async resume(botId?: string) {
    for (const scope of await queuedScopes(this.sql, botId)) await this.drain(scope);
  }

  private canFork = (runId: string): boolean => {
    const run = this.active.get(runId);
    return !!run && this.now() - run.startedAt > 60_000 && this.channel.requestedTool(run.botId, runId);
  };

  startTurn(req: TurnRequest): Promise<TurnStart> {
    return maintenance.admit(() => this.enqueueTurn(req));
  }

  private enqueueTurn(req: TurnRequest): Promise<TurnStart> {
    return this.serial(async (): Promise<TurnStart> => {
      if (!this.channel.available(req.botId)) return { ok: false, reason: "offline" };
      let entry: Awaited<ReturnType<typeof enqueue>>;
      try {
        entry = await enqueue(this.sql, req, this.limit, this.canFork);
      } catch (error) {
        if ((error as { code?: string }).code === "23503") return { ok: false, reason: "bot_not_in_project" };
        throw error;
      }
      if (entry.error) return { ok: false, reason: entry.error };
      const previous = entry.existing;
      if (previous) {
        const runId = previous.run_id;
        if (previous.state === "queued")
          return { ok: true, queued: true, runId, sessionId: previous.session_id, resumed: false, duplicate: true };
        const run = this.active.get(runId);
        if (!run) return { ok: false, reason: "finished" };
        return { ok: true, queued: false, runId, sessionId: run.sessionId, resumed: run.resumed, duplicate: true };
      }
      this.waiting.add(req.runId);
      const { workspaceId, botId, projectId, conversationId } = req;
      return (
        (await this.drain({ workspaceId, botId, projectId, conversationId }, req.runId)) ?? {
          ok: true,
          queued: true,
          sessionId: entry.sessionId,
          resumed: false,
          duplicate: false,
          runId: req.runId,
        }
      );
    });
  }

  private async drain(scope: SessionScope, requested?: string): Promise<TurnStart | undefined> {
    let result: TurnStart | undefined;
    const { botId, projectId } = scope;
    while (this.channel.canStartTurn(botId)) {
      const turn = await claim(this.sql, scope, this.limit, this.canFork);
      if (!turn) break;
      const { sessionId, runId, messageId, brain, fallback, instructions, resumeId } = turn;
      if (!this.waiting.has(runId) || !this.channel.canStartTurn(botId)) {
        await this.sql.query("UPDATE bot_turn SET state='queued' WHERE run_id=$1", [runId]);
        break;
      }
      this.waiting.delete(runId);
      let tools: readonly ToolSpec[] = [];
      try {
        tools = (await this.opts.toolsFor?.({ botId, runId, sessionId })) ?? [];
      } catch {
        this.opts.log?.("warn", "falha ao calcular ferramentas do turno; turno sem ferramentas");
      }
      const started = this.channel.startRun(botId, {
        runId,
        sessionId,
        projectId,
        brain,
        ...(fallback !== undefined ? { fallback } : {}),
        // O aviso "sem ferramentas" só entra quando o `session.start` sai sem `tools` (#324).
        instructions: withToolsNotice(instructions, tools.length > 0),
        ...(resumeId !== undefined ? { resumeId } : {}),
        ...(tools.length > 0 ? { tools } : {}),
      });
      const resumed = resumeId !== undefined;
      const run = { ...scope, sessionId, messageId, startedAt: this.now(), resumed };
      if (started.ok) this.active.set(runId, run);
      const sent = started.ok ? this.channel.message(botId, runId, sessionId, messageId, turn.text) : started;
      if (!sent.ok) {
        this.active.delete(runId);
        if (started.ok) this.channel.interrupt(botId, runId, sessionId);
        await closeTurn(this.sql, runId, "failed", turnFailure(sent.reason));
        this.publish({
          type: "failed",
          workspaceId: scope.workspaceId,
          botId,
          conversationId: scope.conversationId,
          sessionId,
          runId,
          messageId,
          code: sent.reason,
        });
        if (runId === requested) result = { ok: false, reason: sent.reason, sessionId };
      } else {
        try {
          this.opts.onRunStarted?.({
            workspaceId: scope.workspaceId,
            botId,
            projectId,
            conversationId: scope.conversationId,
            runId,
            sessionId,
            messageId,
          });
        } catch {
          this.opts.log?.("error", "falha ao notificar início de turno");
        }
        if (runId === requested) result = { ok: true, queued: false, runId, sessionId, resumed, duplicate: false };
      }
    }
    return result;
  }

  interrupt(runId: string): Admission {
    const run = this.active.get(runId);
    if (run) return this.channel.interrupt(run.botId, runId, run.sessionId);
    if (!this.waiting.delete(runId)) return { ok: true, duplicate: true };
    void this.serial(async () => {
      const [scope] = await this.sql.query<
        SessionScope & Record<string, unknown> & { messageId: string; sessionId: string }
      >(
        `UPDATE bot_turn SET state='interrupted',payload=NULL WHERE run_id=$1 AND state='queued'
         RETURNING workspace_id AS "workspaceId",bot_id AS "botId",project_id AS "projectId",conversation_id AS "conversationId",message_id AS "messageId",session_id AS "sessionId"`,
        [runId],
      );
      if (scope) {
        this.publish({
          type: "failed",
          code: "interrupted",
          runId,
          botId: scope.botId,
          conversationId: scope.conversationId,
          sessionId: scope.sessionId,
          messageId: scope.messageId,
          workspaceId: scope.workspaceId,
        });
        await this.drain(scope);
      }
    });
    return { ok: true, duplicate: false };
  }

  private onEvent(event: ChannelEvent) {
    const run = this.active.get(event.runId);
    if (!run || run.botId !== event.botId || run.sessionId !== event.sessionId) return;
    if (event.type === "done" || event.type === "failed" || event.type === "lost") {
      this.active.delete(event.runId);
      void this.serial(async () => {
        await this.sql.transaction(async (tx) => {
          if (event.type === "done" && event.resumeId !== undefined)
            await recordDone(tx, { ...run, runId: event.runId, resumeId: event.resumeId });
          if (event.type === "failed" && event.code === "resume_unavailable") await clearResume(tx, run);
          await closeTurn(
            tx,
            event.runId,
            event.type === "done"
              ? "completed"
              : event.type === "failed" && event.code === "interrupted"
                ? "interrupted"
                : event.type,
            event.type === "failed" ? turnFailure(event.code) : undefined,
          );
        });
        await this.drain(run);
      });
    }
    this.publish({
      ...event,
      workspaceId: run.workspaceId,
      projectId: run.projectId,
      conversationId: run.conversationId,
      messageId: run.messageId,
    });
  }

  private publish(event: TurnEvent) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        this.opts.log?.("error", "falha no ouvinte de sessão", { type: event.type });
      }
    }
  }
}
