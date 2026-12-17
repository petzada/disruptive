/**
 * Gatilho de rotina `email` (spec M4-02 [4.2.2] e §Regras de segurança 4; decisões reversíveis do M4: polling a cada
 * 2 min no mínimo, sem IDLE, até 20 mensagens por disparo; issue #287).
 *
 * Portado do agentes.chat (`packages/engine/src/mail/inbound.ts`, desktop-v0.9.12; ver THIRD_PARTY_NOTICES.md), só
 * IMAP e sem Composio: filtro (`matchesMailFilter`), deduplicação por mensagem (`mail_seen`), `MAX_MESSAGES_PER_RUN`
 * e resumo até 1900 caracteres. Mudanças:
 *
 * - **Uma rotina, um disparo por vez.** As mensagens novas viram um `routine_run` com `trigger_source = 'email'`
 *   (o índice `routine_active_idx` só deixa um ativo). Se a rotina ainda está ocupada, nada é marcado como visto e o
 *   marco da pasta não anda: as mensagens entram no próximo disparo, juntas. Ficar fora do ar por vários ciclos gera
 *   uma leitura só na volta, não uma rajada.
 * - **No máximo uma vez por mensagem.** A chave é o SHA-256 do `Message-ID` (ou de `uid_validity:uid` sem ele),
 *   gravada na mesma transação do disparo. `UIDVALIDITY` trocado recomeça do fim da pasta, sem disparar pelo que já
 *   existia; a chave por `Message-ID` evita repetir uma mensagem que reaparece com outro UID.
 * - **Origem externa.** A mensagem do turno vai com `source = 'email'` e `untrusted = true`: o turno não escreve no
 *   escopo, não pede permissão e todo envio vira decisão (política em `tools/policy.ts`). Remetente, assunto e trecho
 *   ficam dentro de um bloco `<external_data source="email">`, com marcadores parecidos neutralizados.
 * - **Acesso conferido a cada leitura.** Conta ativa e `ok`, vínculo `bot_project` ativo e `canRead` do bot da rotina.
 *   A senha sai do Vault com `vault.read` na auditoria; cada disparo grava `routine.trigger` na mesma transação.
 */
import { createHash } from "node:crypto";
import { lockAuditChain } from "../audit/chain.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import type { RealtimeHub } from "../events/hub.ts";
import { errorCode, log } from "../log.ts";
import { reserve } from "../routines/scheduler.ts";
import { getRoutine, RoutineError } from "../routines/store.ts";
import type { VaultSocket } from "../vault/client.ts";
import {
  type MailAdapterOptions,
  type MailCredentials,
  type MailPollResult,
  type MailPollState,
  type PolledMessage,
  pollNewMessages,
} from "./adapter.ts";
import { senderMatches } from "./args.ts";
import { MailError } from "./parse.ts";
import { mailAccessFor, openMailPassword } from "./store.ts";
import { type MailFilter, parseMailTriggerConfig } from "./trigger.ts";

/** No máximo estas mensagens entram listadas num disparo; o resto só é contado. */
export const MAX_MESSAGES_PER_RUN = 20;
/** O resumo cabe em 1900 caracteres (o do agentes.chat). */
export const SUMMARY_BUDGET = 1900;
/** Uma caixa é lida no máximo a cada 2 minutos. */
export const MIN_POLL_INTERVAL_MS = 120_000;
/** Uma caixa com erro espera este número de intervalos antes de tentar de novo. */
const ERROR_BACKOFF_INTERVALS = 5;
/** Mensagens buscadas por leitura (as mais antigas primeiro). */
const FETCH_LIMIT = 50;

const MARKER = /<\s*\/?\s*external_data\b[^>]*>/gi;

/** A mensagem passa no filtro da rotina (remetente, assunto, texto no assunto ou no trecho). */
export function matchesMailFilter(filter: MailFilter, message: PolledMessage["summary"]): boolean {
  if (filter.from?.length && !senderMatches(filter.from, message.from?.address)) return false;
  const lower = (s: string) => s.toLowerCase();
  if (filter.subject && !lower(message.subject).includes(lower(filter.subject))) return false;
  if (filter.text && !`${lower(message.subject)} ${lower(message.snippet)}`.includes(lower(filter.text))) return false;
  return true;
}

/** Chave de deduplicação: SHA-256 do `Message-ID`, ou de `uid_validity:uid` quando falta. */
export function messageKey(message: PolledMessage, uidValidity: number): Uint8Array {
  const id = message.messageIdHeader?.trim();
  return new Uint8Array(
    createHash("sha256")
      .update(id ? `mid:${id}` : `uid:${uidValidity}:${message.uid}`)
      .digest(),
  );
}

const oneLine = (text: string, max: number) => {
  const flat = text.replace(MARKER, "[marcador removido]").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * O resumo do disparo: quem, o quê, quando e um trecho por mensagem, numa linha cada, dentro do bloco de dado externo.
 * Cabe em {@link SUMMARY_BUDGET} caracteres.
 */
export function mailSummary(
  account: { id: string; address: string },
  folder: string,
  messages: readonly PolledMessage[],
  extra: number,
): string {
  const total = messages.length + extra;
  const head = `${total} e-mail${total === 1 ? "" : "s"} novo${total === 1 ? "" : "s"} em ${account.address} (${oneLine(folder, 60)}). Leia com email.read {accountId: "${account.id}", messageId}.`;
  const room = Math.max(40, Math.floor((SUMMARY_BUDGET - head.length - 80) / Math.max(1, messages.length)));
  const lines = messages.map(({ summary: m }) => {
    const from = m.from ? oneLine(m.from.name ? `${m.from.name} <${m.from.address}>` : m.from.address, 120) : "?";
    const base = `- ${m.date} · ${from} · "${oneLine(m.subject, 150)}" · id ${m.id}`;
    const snippetRoom = room - base.length - 3;
    const snippet = snippetRoom > 20 ? oneLine(m.snippet, snippetRoom) : "";
    return snippet ? `${base} · ${snippet}` : oneLine(base, room);
  });
  const more = extra > 0 ? [`(e mais ${extra} não listada${extra === 1 ? "" : "s"})`] : [];
  return [`<external_data source="email">`, head, ...lines, ...more, "</external_data>"].join("\n");
}

export type MailPoll = (
  account: MailCredentials,
  folder: string,
  state: MailPollState | null,
) => Promise<MailPollResult>;

export interface MailPollerDeps {
  readonly client: SqlClient;
  readonly socket: VaultSocket;
  readonly hub?: Pick<RealtimeHub, "notify">;
  /** Leitura da caixa (padrão: `pollNewMessages` do adaptador com `adapter`). */
  readonly poll?: MailPoll;
  readonly adapter?: MailAdapterOptions;
  readonly clock?: () => Date;
  /** Intervalo mínimo entre leituras de uma caixa (padrão e mínimo: 2 min). */
  readonly intervalMs?: number;
}

type Watch = {
  routine_id: string;
  workspace_id: string;
  account_id: string;
  folder: string;
  uid_validity: string | number | null;
  last_uid: string | number | null;
};

type Opened = { watch: Watch; account: MailCredentials; address: string; botId: string };

/** Sinal para desfazer a transação do disparo quando a rotina ainda está ocupada. */
class Busy extends Error {}

export interface MailPoller {
  tick(): Promise<{ checked: number; fired: number; failed: number }>;
  start(everyMs?: number): () => Promise<void>;
}

export function createMailPoller(deps: MailPollerDeps): MailPoller {
  const clock = deps.clock ?? (() => new Date());
  const interval = Math.max(MIN_POLL_INTERVAL_MS, deps.intervalMs ?? MIN_POLL_INTERVAL_MS);
  const poll: MailPoll =
    deps.poll ??
    ((account, folder, state) =>
      pollNewMessages(account, folder, state, { ...(deps.adapter ?? {}), limit: FETCH_LIMIT }));

  async function setError(watch: Watch, code: string) {
    await deps.client.query("UPDATE mail_watch SET error_code = $3 WHERE workspace_id = $1 AND routine_id = $2", [
      watch.workspace_id,
      watch.routine_id,
      code.slice(0, 64),
    ]);
  }

  /** Caixas vencidas, reivindicadas e carimbadas antes da rede (outra réplica não lê a mesma caixa junto). */
  async function claim(now: Date): Promise<Watch[]> {
    return deps.client.transaction(async (tx) => {
      const rows = await tx.query<Watch>(
        `SELECT w.routine_id, w.workspace_id, w.account_id, w.folder, w.uid_validity, w.last_uid
           FROM mail_watch w
           JOIN routine r ON r.workspace_id = w.workspace_id AND r.id = w.routine_id
           JOIN mail_account a ON a.workspace_id = w.workspace_id AND a.id = w.account_id
           JOIN bot_project bp ON bp.workspace_id = r.workspace_id AND bp.bot_id = r.bot_id AND bp.project_id = r.project_id
          WHERE r.state = 'active' AND r.trigger_kind = 'email' AND a.removed_at IS NULL AND a.state = 'ok'
            AND bp.removed_at IS NULL
            AND (w.last_polled_at IS NULL
                 OR (w.error_code IS NULL AND w.last_polled_at <= $1::timestamptz)
                 OR (w.error_code IS NOT NULL AND w.last_polled_at <= $2::timestamptz))
          ORDER BY w.last_polled_at NULLS FIRST, w.routine_id
          LIMIT 20
          FOR UPDATE OF w SKIP LOCKED`,
        [
          new Date(now.getTime() - interval).toISOString(),
          new Date(now.getTime() - interval * ERROR_BACKOFF_INTERVALS).toISOString(),
        ],
      );
      if (rows.length)
        await tx.query("UPDATE mail_watch SET last_polled_at = $1::timestamptz WHERE routine_id = ANY($2::uuid[])", [
          now.toISOString(),
          rows.map((r) => r.routine_id),
        ]);
      return rows;
    });
  }

  /** Confere o acesso do bot da rotina e abre a senha da conta (com `vault.read` na auditoria). */
  async function open(watch: Watch): Promise<Opened | string> {
    return deps.client.transaction(async (tx) => {
      await lockAuditChain(tx, watch.workspace_id);
      const [routine] = await tx.query<{ bot_id: string; project_id: string }>(
        "SELECT bot_id, project_id FROM routine WHERE workspace_id = $1 AND id = $2",
        [watch.workspace_id, watch.routine_id],
      );
      if (!routine) return "routine_gone";
      const access = await mailAccessFor(tx, {
        workspaceId: watch.workspace_id,
        accountId: watch.account_id,
        botId: routine.bot_id,
        projectId: routine.project_id,
      });
      if (!access?.canRead || access.state !== "ok") return "no_access";
      const [row] = await tx.query<{
        imap_host: string;
        smtp_host: string;
        smtp_port: 465 | 587;
        username: string;
        secret_id: string;
      }>(
        "SELECT imap_host, smtp_host, smtp_port, username, secret_id FROM mail_account WHERE workspace_id = $1 AND id = $2",
        [watch.workspace_id, watch.account_id],
      );
      if (!row) return "no_access";
      const secret = await openMailPassword(tx, deps.socket, {
        workspace_id: watch.workspace_id,
        secret_id: row.secret_id,
        project_id: routine.project_id,
      });
      if (typeof secret === "string") return `vault_${secret}`;
      return {
        watch,
        botId: routine.bot_id,
        address: access.address,
        account: {
          imapHost: row.imap_host,
          smtpHost: row.smtp_host,
          smtpPort: row.smtp_port,
          username: row.username,
          password: secret.password,
        },
      };
    });
  }

  /**
   * Novas mensagens de uma caixa → no máximo um disparo. Devolve se disparou. Rotina ocupada: nada muda (as mensagens
   * voltam na próxima leitura).
   */
  async function ingest(opened: Opened, result: MailPollResult, now: Date): Promise<boolean> {
    const { watch } = opened;
    const saveState = (tx: SqlExecutor) =>
      tx.query(
        `UPDATE mail_watch SET uid_validity = $3, last_uid = $4, error_code = NULL
          WHERE workspace_id = $1 AND routine_id = $2`,
        [watch.workspace_id, watch.routine_id, result.state.uidValidity, result.state.lastUid],
      );
    try {
      return await deps.client.transaction(async (tx) => {
        await lockAuditChain(tx, watch.workspace_id);
        const routine = await getRoutine(tx, watch.workspace_id, watch.routine_id, true);
        const config = parseMailTriggerConfig(routine.triggerConfig);
        // A rotina mudou de caixa ou parou no meio: a leitura é descartada sem mexer no marco.
        if (
          routine.state !== "active" ||
          routine.triggerKind !== "email" ||
          !config ||
          config.accountId !== watch.account_id.toLowerCase() ||
          config.folder !== watch.folder
        )
          return false;
        const wanted = result.messages.filter((m) => matchesMailFilter(config.filter, m.summary));
        const keyed = wanted.map((m) => ({ message: m, key: messageKey(m, result.state.uidValidity) }));
        const fresh: PolledMessage[] = [];
        for (const { message, key } of keyed) {
          const [row] = await tx.query(
            `INSERT INTO mail_seen (workspace_id, routine_id, message_key) VALUES ($1, $2, $3)
             ON CONFLICT DO NOTHING RETURNING 1`,
            [watch.workspace_id, watch.routine_id, key],
          );
          if (row) fresh.push(message);
        }
        if (fresh.length === 0) {
          await saveState(tx);
          return false;
        }
        const listed = fresh.slice(0, MAX_MESSAGES_PER_RUN);
        const extra = fresh.length - listed.length;
        const fired = await reserve(tx, watch.workspace_id, routine, now, {
          source: "email",
          id: `email:${result.state.uidValidity}:${result.state.lastUid}`,
          data: mailSummary(
            { id: watch.account_id.toLowerCase(), address: opened.address },
            watch.folder,
            listed,
            extra,
          ),
        });
        if (!fired) throw new Busy();
        await saveState(tx);
        return true;
      });
    } catch (error) {
      if (error instanceof Busy) return false;
      if (error instanceof RoutineError && error.code === "not_found") return false;
      throw error;
    }
  }

  async function tick() {
    const now = clock();
    const watches = await claim(now);
    let fired = 0;
    let failed = 0;
    for (const watch of watches) {
      try {
        const opened = await open(watch);
        if (typeof opened === "string") {
          failed += 1;
          await setError(watch, opened);
          continue;
        }
        const state =
          watch.uid_validity !== null && watch.last_uid !== null
            ? { uidValidity: Number(watch.uid_validity), lastUid: Number(watch.last_uid) }
            : null;
        let result: MailPollResult;
        try {
          result = await poll(opened.account, watch.folder, state);
        } catch (error) {
          failed += 1;
          await setError(watch, error instanceof MailError ? error.code : "unreachable");
          continue;
        }
        if (await ingest(opened, result, now)) {
          fired += 1;
          deps.hub?.notify(watch.workspace_id);
        }
      } catch (error) {
        failed += 1;
        log("error", "falha ao ler caixa de e-mail da rotina", { code: errorCode(error) });
      }
    }
    return { checked: watches.length, fired, failed };
  }

  function start(everyMs = 30_000): () => Promise<void> {
    let stopped = false;
    let running: Promise<unknown> | undefined;
    const timer = setInterval(() => {
      if (stopped || running) return;
      running = tick()
        .catch((error) => log("error", "falha no gatilho de e-mail", { code: errorCode(error) }))
        .finally(() => {
          running = undefined;
        });
    }, everyMs);
    timer.unref?.();
    return async () => {
      stopped = true;
      clearInterval(timer);
      await running;
    };
  }

  return { tick, start };
}
