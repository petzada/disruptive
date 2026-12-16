/**
 * Ponte entre `SessionCoordinator` + `TurnJudges` e a persistência/eventos do bots-server (`message`,
 * `workspace_event`, `RealtimeHub`). Serializa as escritas de eventos para preservar a ordem exata
 * `run.changed(queued/running) -> run.delta* -> message.created -> run.changed(completed|interrupted|failed)`.
 */
import type { SqlClient } from "../db/client.ts";
import type { RealtimeHub } from "../events/hub.ts";
import { appendEvent, type EventEnvelope } from "../events/log.ts";
import { errorCode, log } from "../log.ts";
import type { PushService } from "../push/service.ts";
import type { RunStartedInfo, SessionCoordinator, TurnEvent } from "../sessions/coordinator.ts";
import type { JudgeEvaluator } from "../sessions/judges/evaluator.ts";

/** Avaliador passivo padrão enquanto o Vault/modelo dos juízes (M2-08) não está configurado. */
export const passiveJudgeEvaluator: JudgeEvaluator = {
  name: "passive",
  async evaluate(request) {
    if (request.kind === "continuation") return { verdict: { choice: "done" } };
    if (request.kind === "question") return { verdict: { choice: "none" } };
    return { verdict: { choice: "clean" } };
  },
};

interface RunBuffer {
  conversationId: string;
  parentId?: string;
  replyMessageId?: string;
  text: string;
}

export class TurnBridge {
  private readonly runs = new Map<string, RunBuffer>();
  private queue: Promise<void> = Promise.resolve();
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly client: SqlClient,
    private readonly hub: RealtimeHub,
    private readonly push?: Pick<PushService, "notifyEvent">,
  ) {}

  attach(coordinator: Pick<SessionCoordinator, "subscribe">): void {
    this.unsubscribe?.();
    this.unsubscribe = coordinator.subscribe((event) => this.onTurnEvent(event));
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /** Registra metadados da mensagem de origem antes de enfileirar o turno (ex.: resposta em thread). */
  registerRun(runId: string, meta: { conversationId: string; parentId?: string }): void {
    if (this.runs.has(runId)) return;
    this.runs.set(runId, {
      conversationId: meta.conversationId,
      ...(meta.parentId !== undefined ? { parentId: meta.parentId } : {}),
      text: "",
    });
  }

  /** Chamado pelo `SessionCoordinator` quando um turno sai da fila e começa no runner. */
  onRunStarted(run: RunStartedInfo): void {
    if (!this.runs.has(run.runId)) {
      this.runs.set(run.runId, { conversationId: run.conversationId, text: "" });
    }
    this.enqueue(run.workspaceId, async () => {
      await this.client.transaction(async (tx) => {
        await appendEvent(tx, run.workspaceId, "run.changed", {
          conversationId: run.conversationId,
          runId: run.runId,
          sessionId: run.sessionId,
          state: "running",
        });
      });
    });
  }

  /** Registra `run.changed` com estado `queued` quando um turno entra na fila aguardando vaga. */
  recordQueued(workspaceId: string, conversationId: string, runId: string, sessionId: string): void {
    this.enqueue(workspaceId, async () => {
      await this.client.transaction(async (tx) => {
        await appendEvent(tx, workspaceId, "run.changed", {
          conversationId,
          runId,
          sessionId,
          state: "queued",
        });
      });
    });
  }

  settled(): Promise<void> {
    return this.queue;
  }

  private onTurnEvent(event: TurnEvent): void {
    const conversationId = event.conversationId ?? this.runs.get(event.runId)?.conversationId;
    if (conversationId === undefined) return;

    if (event.type === "delta") {
      let buf = this.runs.get(event.runId);
      if (buf === undefined) {
        buf = { conversationId, text: "" };
        this.runs.set(event.runId, buf);
      }
      buf.replyMessageId ??= crypto.randomUUID();
      buf.text += event.text;
      const messageId = buf.replyMessageId;
      this.enqueue(event.workspaceId, async () => {
        await this.client.transaction(async (tx) => {
          await appendEvent(tx, event.workspaceId, "run.delta", {
            conversationId,
            runId: event.runId,
            sessionId: event.sessionId,
            messageId,
            offset: event.offset,
            text: event.text,
          });
        });
      });
      return;
    }

    if (event.type === "done") {
      const buf = this.runs.get(event.runId);
      this.runs.delete(event.runId);
      const replyText = buf?.text ?? "";
      const replyMessageId = buf?.replyMessageId ?? crypto.randomUUID();
      const parentId = buf?.parentId ?? null;
      this.enqueue(event.workspaceId, async () => {
        let createdEvent: EventEnvelope | undefined;
        let botId: string | undefined;
        await this.client.transaction(async (tx) => {
          if (replyText.length > 0) {
            await tx.query(
              `INSERT INTO message (id, workspace_id, conversation_id, parent_id, role, text, run_id)
               VALUES ($1, $2, $3, $4, 'bot', $5, $6)
               ON CONFLICT (id) DO NOTHING`,
              [replyMessageId, event.workspaceId, conversationId, parentId, replyText, event.runId],
            );
            await tx.query("UPDATE conversation SET updated_at = now() WHERE workspace_id = $1 AND id = $2", [
              event.workspaceId,
              conversationId,
            ]);
            const [conv] = await tx.query<{ bot_id: string }>(
              "SELECT bot_id FROM conversation WHERE workspace_id = $1 AND id = $2",
              [event.workspaceId, conversationId],
            );
            botId = conv?.bot_id?.toLowerCase();
            createdEvent = await appendEvent(tx, event.workspaceId, "message.created", {
              conversationId,
              messageId: replyMessageId,
              runId: event.runId,
              sessionId: event.sessionId,
            });
          }
          await appendEvent(tx, event.workspaceId, "run.changed", {
            conversationId,
            runId: event.runId,
            sessionId: event.sessionId,
            state: "completed",
          });
        });
        if (createdEvent !== undefined) {
          void this.push?.notifyEvent(event.workspaceId, {
            kind: "message",
            conversationId,
            ...(botId !== undefined ? { botId } : {}),
            eventId: createdEvent.eventId,
          });
        }
      });
      return;
    }

    if (event.type === "failed" || event.type === "lost") {
      const buf = this.runs.get(event.runId);
      this.runs.delete(event.runId);
      const state = event.type === "failed" && event.code === "interrupted" ? "interrupted" : "failed";
      const replyText = buf?.text ?? "";
      const replyMessageId = buf?.replyMessageId ?? crypto.randomUUID();
      const parentId = buf?.parentId ?? null;
      this.enqueue(event.workspaceId, async () => {
        await this.client.transaction(async (tx) => {
          if (state === "interrupted" && replyText.length > 0) {
            await tx.query(
              `INSERT INTO message (id, workspace_id, conversation_id, parent_id, role, text, run_id)
               VALUES ($1, $2, $3, $4, 'bot', $5, $6)
               ON CONFLICT (id) DO NOTHING`,
              [replyMessageId, event.workspaceId, conversationId, parentId, replyText, event.runId],
            );
            await tx.query("UPDATE conversation SET updated_at = now() WHERE workspace_id = $1 AND id = $2", [
              event.workspaceId,
              conversationId,
            ]);
            await appendEvent(tx, event.workspaceId, "message.created", {
              conversationId,
              messageId: replyMessageId,
              runId: event.runId,
              sessionId: event.sessionId,
            });
          }
          await appendEvent(tx, event.workspaceId, "run.changed", {
            conversationId,
            runId: event.runId,
            sessionId: event.sessionId,
            state,
          });
        });
      });
    }
  }

  private enqueue(workspaceId: string, work: () => Promise<void>): void {
    this.queue = this.queue
      .then(async () => {
        await work();
        this.hub.notify(workspaceId);
      })
      .catch((err) => {
        log("error", "falha ao persistir evento de turno", { code: errorCode(err) });
      });
  }
}
