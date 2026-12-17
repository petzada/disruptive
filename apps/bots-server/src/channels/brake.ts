/**
 * Freio de trocas entre bots num canal (spec M4-07 §Regras de segurança 3; issue #301).
 *
 * Cada resposta de bot gravada no canal soma 1 em `channel.bot_streak`; uma mensagem do dono zera. Ao chegar a
 * {@link BOT_STREAK_LIMIT} mensagens seguidas de bots sem o dono, o canal pausa (`paused_at`) e emite `channel.changed`.
 * Pausado, uma menção de bot a outro bot não abre turno (fica registrada em `router_decision` com
 * `error_code = 'channel_paused'`). Só o dono tira a pausa, com `POST /channels/:id/resume`.
 *
 * A contagem vale para o canal inteiro, threads incluídas: uma mensagem do dono em qualquer lugar do canal zera. É a
 * leitura mais conservadora de "no canal (ou na thread)". O estado fica no banco, então um reinício no meio não perde a
 * conta.
 *
 * Uma resposta de bot só chama outros bots por menção explícita (nunca pelo roteador), e nunca a si mesma. A mensagem
 * de um bot é conteúdo não confiável para o bot chamado: o gateway trata o turno como de origem não confiável.
 */
import type { SqlExecutor } from "../db/client.ts";
import { appendEvent } from "../events/log.ts";
import { findMentions } from "./mentions.ts";
import { channelCandidates, recordDecision } from "./store.ts";

export const BOT_STREAK_LIMIT = 6;

export interface BotReplyOutcome {
  readonly channelId: string;
  readonly projectId: string;
  readonly conversationId: string;
  /** Bots a chamar depois do commit (vazio se pausado, arquivado ou sem menção). */
  readonly botIds: readonly string[];
  /** O canal pausou agora, com esta resposta. */
  readonly pausedNow: boolean;
}

/**
 * Registra a resposta de um bot no canal, na transação que a gravou: conta a troca, pausa no limite e resolve as
 * menções a outros membros ativos. `undefined` quando a conversa não é de canal.
 */
export async function recordBotReply(
  tx: SqlExecutor,
  reply: {
    readonly workspaceId: string;
    readonly conversationId: string;
    readonly messageId: string;
    readonly botId: string;
    readonly text: string;
  },
): Promise<BotReplyOutcome | undefined> {
  const [channel] = await tx.query<{
    id: string;
    project_id: string;
    paused_at: Date | string | null;
    bot_streak: number;
    archived_at: Date | string | null;
  }>(
    `SELECT id, project_id, paused_at, bot_streak, archived_at FROM channel
      WHERE workspace_id = $1 AND conversation_id = $2 FOR UPDATE`,
    [reply.workspaceId, reply.conversationId],
  );
  if (!channel) return undefined;
  const base = { channelId: channel.id, projectId: channel.project_id, conversationId: reply.conversationId };
  if (channel.archived_at !== null) return { ...base, botIds: [], pausedNow: false };

  const streak = Math.min(Number(channel.bot_streak) + 1, 1000);
  const pausedNow = channel.paused_at === null && streak >= BOT_STREAK_LIMIT;
  const [updated] = await tx.query<{ paused_at: Date | string | null }>(
    `UPDATE channel SET bot_streak = $3, paused_at = CASE WHEN $4 THEN now() ELSE paused_at END,
            version = CASE WHEN $4 THEN version + 1 ELSE version END,
            updated_at = CASE WHEN $4 THEN now() ELSE updated_at END
      WHERE workspace_id = $1 AND id = $2 RETURNING paused_at`,
    [reply.workspaceId, channel.id, streak, pausedNow],
  );
  const paused = updated?.paused_at != null;
  if (pausedNow && updated?.paused_at != null) {
    const pausedAt = (
      updated.paused_at instanceof Date ? updated.paused_at : new Date(updated.paused_at)
    ).toISOString();
    await appendEvent(tx, reply.workspaceId, "channel.changed", {
      channelId: channel.id,
      projectId: channel.project_id,
      pausedAt,
    });
  }

  const members = await channelCandidates(tx, reply.workspaceId, channel.id);
  // Um autor que já não é membro ativo não chama ninguém.
  if (!members.some((m) => m.botId === reply.botId)) return { ...base, botIds: [], pausedNow };
  const mentioned = findMentions(
    reply.text,
    members.filter((m) => m.botId !== reply.botId),
  );
  if (mentioned.length === 0) return { ...base, botIds: [], pausedNow };
  const { decision } = await recordDecision(tx, {
    workspaceId: reply.workspaceId,
    channelId: channel.id,
    conversationId: reply.conversationId,
    messageId: reply.messageId,
    decision: paused
      ? { strategy: "mention", botIds: [], errorCode: "channel_paused" }
      : { strategy: "mention", botIds: mentioned },
  });
  return { ...base, botIds: decision.botIds, pausedNow };
}
