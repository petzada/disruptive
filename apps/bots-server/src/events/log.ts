import type { SqlExecutor } from "../db/client.ts";

/** Envelope da versão 1: `{v:1, eventId, seq, type, at, data}`. */
export interface EventEnvelope {
  v: 1;
  eventId: string;
  seq: number;
  type: string;
  at: string;
  data: Record<string, unknown>;
}

/** Quantos eventos ficam por workspace. Cursor anterior ao que restou recebe `resync.required`. */
export const EVENT_RETENTION = 10_000;

interface EventRow extends Record<string, unknown> {
  id: string;
  seq: string | number;
  type: string;
  data: Record<string, unknown>;
  created_at: Date | string;
}

const toEnvelope = (row: EventRow): EventEnvelope => ({
  v: 1,
  eventId: row.id,
  seq: Number(row.seq),
  type: row.type,
  at: (row.created_at instanceof Date ? row.created_at : new Date(row.created_at)).toISOString(),
  data: row.data,
});

/**
 * Grava um evento durável na transação da alteração que ele descreve. A linha do contador é travada até o
 * commit, então os `seq` ficam visíveis na mesma ordem em que crescem. Avisar os assinantes só depois do commit.
 */
export async function appendEvent(
  tx: SqlExecutor,
  workspaceId: string,
  type: string,
  data: Record<string, unknown>,
  retention: number = EVENT_RETENTION,
): Promise<EventEnvelope> {
  const [counter] = await tx.query<{ last_seq: string | number }>(
    `INSERT INTO workspace_event_seq (workspace_id, last_seq) VALUES ($1, 1)
     ON CONFLICT (workspace_id) DO UPDATE SET last_seq = workspace_event_seq.last_seq + 1
     RETURNING last_seq`,
    [workspaceId],
  );
  const seq = Number(counter?.last_seq);
  // O JSON vai como texto e o Postgres converte. Com `$4::jsonb`, o postgres.js serializa de novo a string e
  // o banco recebe um escalar JSON (`jsonb_typeof = 'string'`), que o CHECK recusa. Assim vale nos dois drivers.
  const [row] = await tx.query<EventRow>(
    `INSERT INTO workspace_event (workspace_id, seq, type, data) VALUES ($1, $2, $3, $4::text::jsonb)
     RETURNING id, seq, type, data, created_at`,
    [workspaceId, seq, type, JSON.stringify(data)],
  );
  if (row === undefined) throw new Error("event_insert");
  if (seq > retention) {
    await tx.query("DELETE FROM workspace_event WHERE workspace_id = $1 AND seq <= $2", [workspaceId, seq - retention]);
  }
  return toEnvelope(row);
}

/** Eventos com `seq` maior que `afterSeq`, em ordem, no máximo `limit`. */
export async function readEventsAfter(
  sql: SqlExecutor,
  workspaceId: string,
  afterSeq: number,
  limit = 200,
): Promise<EventEnvelope[]> {
  const rows = await sql.query<EventRow>(
    `SELECT id, seq, type, data, created_at FROM workspace_event
      WHERE workspace_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`,
    [workspaceId, afterSeq, limit],
  );
  return rows.map(toEnvelope);
}

/** Último `seq` emitido e o primeiro ainda guardado (`null` sem eventos guardados). */
export async function eventStreamState(
  sql: SqlExecutor,
  workspaceId: string,
): Promise<{ lastSeq: number; firstSeq: number | null }> {
  const [row] = await sql.query<{ last_seq: string | number | null; first_seq: string | number | null }>(
    `SELECT (SELECT last_seq FROM workspace_event_seq WHERE workspace_id = $1) AS last_seq,
            (SELECT min(seq) FROM workspace_event WHERE workspace_id = $1) AS first_seq`,
    [workspaceId],
  );
  return {
    lastSeq: row?.last_seq == null ? 0 : Number(row.last_seq),
    firstSeq: row?.first_seq == null ? null : Number(row.first_seq),
  };
}

/**
 * Decide como começar a entregar a quem chegou com `afterSeq`: repetir a partir dele, ou pedir recarga quando não
 * há cursor, o cursor está à frente do servidor (banco restaurado) ou os eventos seguintes já foram podados.
 */
export function startPoint(
  state: { lastSeq: number; firstSeq: number | null },
  afterSeq: number | undefined,
): { kind: "replay"; afterSeq: number } | { kind: "resync"; throughSeq: number } {
  if (afterSeq === undefined || afterSeq > state.lastSeq) return { kind: "resync", throughSeq: state.lastSeq };
  if (afterSeq === state.lastSeq) return { kind: "replay", afterSeq };
  // Há eventos depois do cursor: o primeiro deles precisa ainda estar guardado.
  if (state.firstSeq === null || state.firstSeq > afterSeq + 1) return { kind: "resync", throughSeq: state.lastSeq };
  return { kind: "replay", afterSeq };
}
