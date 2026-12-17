/**
 * Ponte entre `SessionCoordinator` + `TurnJudges` e a persistência/eventos do bots-server (`message`,
 * `workspace_event`, `RealtimeHub`). Serializa as escritas de eventos para preservar a ordem exata
 * `run.changed(queued/running) -> run.delta* -> message.created -> run.changed(completed|interrupted|failed)`.
 */
import { type BotReplyOutcome, recordBotReply } from "../channels/brake.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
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

/**
 * Canais (#301): depois do commit da resposta de um bot num canal, abre os turnos dos bots que ela mencionou
 * (`channels/turns.ts`). Ligado pelas rotas de canais; sem ele, respostas em canal não chamam ninguém.
 */
export type ChannelReplyDispatcher = (
  outcome: BotReplyOutcome & { workspaceId: string; messageId: string },
) => Promise<void>;

/**
 * Autoria de uma resposta de bot numa conversa. Na DM, como antes (sem autor, origem do dono). No canal, `author_bot_id`
 * é o bot do turno e a origem é a do turno que a produziu: se a mensagem que chamou o bot era externa, de outro bot ou
 * não existe (continuação), a resposta também é marcada como não confiável e leva a mesma `source`.
 */
async function replyAuthorship(
  tx: SqlExecutor,
  workspaceId: string,
  conversationId: string,
  runId: string,
  botId: string,
): Promise<{
  channel: boolean;
  dmBotId?: string;
  authorBotId: string | null;
  source: string | null;
  untrusted: boolean;
}> {
  const [conv] = await tx.query<{ kind: string; bot_id: string | null }>(
    "SELECT kind, bot_id FROM conversation WHERE workspace_id = $1 AND id = $2",
    [workspaceId, conversationId],
  );
  if (conv?.kind !== "channel") {
    return {
      channel: false,
      ...(conv?.bot_id ? { dmBotId: conv.bot_id.toLowerCase() } : {}),
      authorBotId: null,
      source: null,
      untrusted: false,
    };
  }
  const [trigger] = await tx.query<{ source: string | null; untrusted: boolean; author_bot_id: string | null }>(
    `SELECT m.source, m.untrusted, m.author_bot_id
       FROM bot_turn t
       JOIN message m ON m.workspace_id = t.workspace_id AND m.conversation_id = t.conversation_id AND m.id = t.message_id
      WHERE t.workspace_id = $1 AND t.run_id = $2`,
    [workspaceId, runId],
  );
  const untrusted =
    trigger === undefined || trigger.untrusted || trigger.source !== null || trigger.author_bot_id !== null;
  return { channel: true, authorBotId: botId.toLowerCase(), source: trigger?.source ?? null, untrusted };
}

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
  private channelDispatcher: ChannelReplyDispatcher | undefined;

  constructor(
    private readonly client: SqlClient,
    private readonly hub: RealtimeHub,
    private readonly push?: Pick<PushService, "notifyEvent">,
  ) {}

  attach(coordinator: Pick<SessionCoordinator, "subscribe">): void {
    this.unsubscribe?.();
    this.unsubscribe = coordinator.subscribe((event) => this.onTurnEvent(event));
  }

  /** Liga o despacho de menções entre bots nos canais (#301). */
  useChannelDispatcher(dispatcher: ChannelReplyDispatcher): void {
    this.channelDispatcher = dispatcher;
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
        let channelOutcome: BotReplyOutcome | undefined;
        await this.client.transaction(async (tx) => {
          if (replyText.length > 0) {
            const author = await replyAuthorship(tx, event.workspaceId, conversationId, event.runId, event.botId);
            const inserted = await tx.query<{ id: string }>(
              `INSERT INTO message (id, workspace_id, conversation_id, parent_id, role, text, run_id, author_bot_id, source, untrusted)
               VALUES ($1, $2, $3, $4, 'bot', $5, $6, $7, $8, $9)
               ON CONFLICT (id) DO NOTHING
               RETURNING id`,
              [
                replyMessageId,
                event.workspaceId,
                conversationId,
                parentId,
                replyText,
                event.runId,
                author.authorBotId,
                author.source,
                author.untrusted,
              ],
            );
            await tx.query("UPDATE conversation SET updated_at = now() WHERE workspace_id = $1 AND id = $2", [
              event.workspaceId,
              conversationId,
            ]);
            botId = author.channel ? (author.authorBotId ?? undefined) : author.dmBotId;
            createdEvent = await appendEvent(tx, event.workspaceId, "message.created", {
              conversationId,
              messageId: replyMessageId,
              runId: event.runId,
              sessionId: event.sessionId,
            });
            // Canal: conta a troca no freio (pode emitir `channel.changed`) e resolve as menções, na mesma transação.
            if (author.channel && inserted.length > 0) {
              channelOutcome = await recordBotReply(tx, {
                workspaceId: event.workspaceId,
                conversationId,
                messageId: replyMessageId,
                botId: event.botId.toLowerCase(),
                text: replyText,
              });
            }
          }
          await appendEvent(tx, event.workspaceId, "run.changed", {
            conversationId,
            runId: event.runId,
            sessionId: event.sessionId,
            state: "completed",
          });
        });
        const dispatcher = this.channelDispatcher;
        if (channelOutcome !== undefined && channelOutcome.botIds.length > 0 && dispatcher !== undefined) {
          const outcome = { ...channelOutcome, workspaceId: event.workspaceId, messageId: replyMessageId };
          // Fora da fila de eventos: os turnos novos publicam os próprios eventos por ela.
          void dispatcher(outcome).catch((err: unknown) => {
            log("error", "falha ao chamar bots mencionados no canal", { code: errorCode(err) });
          });
        }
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
            // Resposta parcial: entra com autor no canal, mas não conta no freio nem chama ninguém.
            const author = await replyAuthorship(tx, event.workspaceId, conversationId, event.runId, event.botId);
            await tx.query(
              `INSERT INTO message (id, workspace_id, conversation_id, parent_id, role, text, run_id, author_bot_id, source, untrusted)
               VALUES ($1, $2, $3, $4, 'bot', $5, $6, $7, $8, $9)
               ON CONFLICT (id) DO NOTHING`,
              [
                replyMessageId,
                event.workspaceId,
                conversationId,
                parentId,
                replyText,
                event.runId,
                author.authorBotId,
                author.source,
                author.untrusted,
              ],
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
            // Falha que o dono resolve (#350): a DM mostra "Entrar no Claude" em vez de "O turno falhou".
            ...(event.type === "failed" && event.code === "login_required" ? { failure: "login_required" } : {}),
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
