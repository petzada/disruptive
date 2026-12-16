/**
 * Persistência e consulta consolidada de uso de modelos por workspace (spec M2-12, issue #188).
 *
 * Regras invariantes:
 * - Deduplicação idempotente por `(workspace_id, run_id, frame_id)`: repetição do mesmo quadro após retomada
 *   não duplica tokens nem custo.
 * - Preço ausente fica `NULL` (`amount: null, currency: null`), distinto de zero (`amount: "0", currency: "USD"`).
 * - Moedas distintas nunca são somadas entre si.
 * - Período filtrado com intervalo fechado no início e aberto no fim: `[from, to)`.
 * - Somente leitura nas consultas; nenhum teto de gastos ou mutação de histórico.
 */
import type {
  UsageBotTotal,
  UsageCurrencyTotal,
  UsageItem,
  UsageTotals,
} from "../../../../packages/contracts/src/bots/usage-audit.ts";
import type { SqlExecutor } from "../db/client.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURRENCY_RE = /^[A-Z]{3}$/;
const DECIMAL_RE = /^\d+(?:\.\d{1,6})?$/;

export interface UsageCost {
  readonly amount: string;
  readonly currency: string;
}

export type UsagePricer = (input: {
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
}) => UsageCost | null;

export const unknownCostPricer: UsagePricer = () => null;

export interface RecordUsageInput {
  readonly workspaceId: string;
  readonly botId: string;
  readonly projectId: string;
  readonly runId: string;
  readonly frameId: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cost?: UsageCost | null;
  readonly recordedAt?: Date;
}

export interface UsageCursor {
  readonly botId: string;
  readonly model: string;
  readonly currency: string | null;
}

export interface UsageQuery {
  readonly from?: string;
  readonly to?: string;
  readonly botId?: string;
  readonly after?: UsageCursor;
  readonly limit: number;
}

export interface UsageQueryResult {
  readonly items: UsageItem[];
  readonly totals: UsageTotals;
  readonly hasMore: boolean;
}

/** Normaliza decimal positivo/zero em string, removendo zeros finais na fração (`"0.000000"` -> `"0"`). */
export function normalizeDecimalAmount(raw: string): string {
  const trimmed = raw.trim();
  if (!DECIMAL_RE.test(trimmed)) throw new RangeError("invalid_decimal_amount");
  if (!trimmed.includes(".")) {
    const stripped = trimmed.replace(/^0+(?=\d)/, "");
    return stripped.length === 0 ? "0" : stripped;
  }
  const [intPartRaw, fracPartRaw] = trimmed.split(".");
  const intPart = (intPartRaw ?? "0").replace(/^0+(?=\d)/, "") || "0";
  const fracPart = (fracPartRaw ?? "").replace(/0+$/, "");
  return fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
}

function assertUuid(value: string, field: string): string {
  if (!UUID_RE.test(value)) throw new RangeError(`invalid_${field}`);
  return value.toLowerCase();
}

function assertNonNegativeInt(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`invalid_${field}`);
  return value;
}

/**
 * Grava um evento de uso de modelo. Retorna `{ recorded: false }` quando `(workspaceId, runId, frameId)`
 * já foi registrado anteriormente (idempotente).
 */
export async function recordUsage(
  sql: SqlExecutor,
  input: RecordUsageInput,
): Promise<{ recorded: boolean; id?: string }> {
  const workspaceId = assertUuid(input.workspaceId, "workspaceId");
  const botId = assertUuid(input.botId, "botId");
  const projectId = assertUuid(input.projectId, "projectId");
  const runId = assertUuid(input.runId, "runId");
  const frameId = assertUuid(input.frameId, "frameId");
  const model = input.model.trim();
  if (model.length < 1 || model.length > 200) throw new RangeError("invalid_model");
  const inputTokens = assertNonNegativeInt(input.inputTokens, "inputTokens");
  const outputTokens = assertNonNegativeInt(input.outputTokens, "outputTokens");

  let costAmount: string | null = null;
  let costCurrency: string | null = null;
  if (input.cost !== undefined && input.cost !== null) {
    if (!CURRENCY_RE.test(input.cost.currency)) throw new RangeError("invalid_cost_currency");
    costAmount = normalizeDecimalAmount(input.cost.amount);
    costCurrency = input.cost.currency;
  }

  const recordedAt = input.recordedAt ?? new Date();
  if (Number.isNaN(recordedAt.getTime())) throw new RangeError("invalid_recordedAt");

  const [row] = await sql.query<{ id: string }>(
    `INSERT INTO usage_event
       (workspace_id, bot_id, project_id, run_id, frame_id, model, input_tokens, output_tokens, cost_amount, cost_currency, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::numeric, $10, $11::timestamptz)
     ON CONFLICT (workspace_id, run_id, frame_id) DO NOTHING
     RETURNING id`,
    [
      workspaceId,
      botId,
      projectId,
      runId,
      frameId,
      model,
      inputTokens,
      outputTokens,
      costAmount,
      costCurrency,
      recordedAt.toISOString(),
    ],
  );
  if (row === undefined) return { recorded: false };
  return { recorded: true, id: row.id.toLowerCase() };
}

interface UsageGroupedRow extends Record<string, unknown> {
  bot_id: string;
  model: string;
  cost_currency: string | null;
  input_tokens: string | number;
  output_tokens: string | number;
  cost_amount: string | null;
}

interface UsageBotCurrencyRow extends Record<string, unknown> {
  bot_id: string;
  cost_currency: string | null;
  input_tokens: string | number;
  output_tokens: string | number;
  cost_amount: string | null;
}

interface UsageCurrencyRow extends Record<string, unknown> {
  cost_currency: string;
  cost_amount: string;
}

/**
 * Consulta uso consolidado por `(botId, model, currency)` no intervalo `[from, to)` com paginação por cursor
 * e totais consolidados por bot e por moeda sobre todo o período filtrado.
 */
export async function queryUsage(sql: SqlExecutor, workspaceId: string, query: UsageQuery): Promise<UsageQueryResult> {
  const ws = assertUuid(workspaceId, "workspaceId");
  const filterClauses: string[] = ["workspace_id = $1"];
  const filterParams: unknown[] = [ws];

  if (query.from !== undefined) {
    filterParams.push(query.from);
    filterClauses.push(`recorded_at >= $${filterParams.length}::timestamptz`);
  }
  if (query.to !== undefined) {
    filterParams.push(query.to);
    filterClauses.push(`recorded_at < $${filterParams.length}::timestamptz`);
  }
  if (query.botId !== undefined) {
    filterParams.push(assertUuid(query.botId, "botId"));
    filterClauses.push(`bot_id = $${filterParams.length}`);
  }
  const whereSql = filterClauses.join(" AND ");

  const itemParams = [...filterParams];
  let cursorSql = "";
  if (query.after !== undefined) {
    const cBotIdx = itemParams.push(assertUuid(query.after.botId, "cursor.botId"));
    const cModelIdx = itemParams.push(query.after.model);
    if (query.after.currency !== null) {
      const cCurrIdx = itemParams.push(query.after.currency);
      cursorSql = `WHERE (g.bot_id > $${cBotIdx})
        OR (g.bot_id = $${cBotIdx} AND g.model > $${cModelIdx})
        OR (g.bot_id = $${cBotIdx} AND g.model = $${cModelIdx} AND (g.cost_currency IS NULL OR g.cost_currency > $${cCurrIdx}))`;
    } else {
      cursorSql = `WHERE (g.bot_id > $${cBotIdx})
        OR (g.bot_id = $${cBotIdx} AND g.model > $${cModelIdx})`;
    }
  }
  const limitIdx = itemParams.push(query.limit + 1);

  const groupedRows = await sql.query<UsageGroupedRow>(
    `SELECT g.bot_id, g.model, g.cost_currency, g.input_tokens, g.output_tokens, g.cost_amount
       FROM (
         SELECT bot_id,
                model,
                cost_currency,
                SUM(input_tokens)::bigint AS input_tokens,
                SUM(output_tokens)::bigint AS output_tokens,
                CASE WHEN cost_currency IS NULL THEN NULL ELSE SUM(cost_amount)::text END AS cost_amount
           FROM usage_event
          WHERE ${whereSql}
          GROUP BY bot_id, model, cost_currency
       ) g
       ${cursorSql}
      ORDER BY g.bot_id ASC, g.model ASC, g.cost_currency ASC NULLS LAST
      LIMIT $${limitIdx}`,
    itemParams,
  );

  const hasMore = groupedRows.length > query.limit;
  const pageRows = hasMore ? groupedRows.slice(0, query.limit) : groupedRows;
  const items: UsageItem[] = pageRows.map((row) => ({
    botId: row.bot_id.toLowerCase(),
    model: row.model,
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    amount: row.cost_amount === null ? null : normalizeDecimalAmount(row.cost_amount),
    currency: row.cost_currency,
  }));

  const botRows = await sql.query<UsageBotCurrencyRow>(
    `SELECT bot_id,
            cost_currency,
            SUM(input_tokens)::bigint AS input_tokens,
            SUM(output_tokens)::bigint AS output_tokens,
            CASE WHEN cost_currency IS NULL THEN NULL ELSE SUM(cost_amount)::text END AS cost_amount
       FROM usage_event
      WHERE ${whereSql}
      GROUP BY bot_id, cost_currency
      ORDER BY bot_id ASC, cost_currency ASC NULLS LAST`,
    filterParams,
  );

  const currencyRows = await sql.query<UsageCurrencyRow>(
    `SELECT cost_currency,
            SUM(cost_amount)::text AS cost_amount
       FROM usage_event
      WHERE ${whereSql} AND cost_currency IS NOT NULL
      GROUP BY cost_currency
      ORDER BY cost_currency ASC`,
    filterParams,
  );

  const botMap = new Map<
    string,
    {
      botId: string;
      inputTokens: number;
      outputTokens: number;
      costs: UsageCurrencyTotal[];
      hasUnknownCost: boolean;
    }
  >();
  let hasUnknownCost = false;

  for (const row of botRows) {
    const botId = row.bot_id.toLowerCase();
    let entry = botMap.get(botId);
    if (entry === undefined) {
      entry = { botId, inputTokens: 0, outputTokens: 0, costs: [], hasUnknownCost: false };
      botMap.set(botId, entry);
    }
    entry.inputTokens += Number(row.input_tokens);
    entry.outputTokens += Number(row.output_tokens);
    if (row.cost_currency === null || row.cost_amount === null) {
      entry.hasUnknownCost = true;
      hasUnknownCost = true;
    } else {
      entry.costs.push({
        currency: row.cost_currency,
        amount: normalizeDecimalAmount(row.cost_amount),
      });
    }
  }

  const byBot: UsageBotTotal[] = [...botMap.values()];
  const byCurrency: UsageCurrencyTotal[] = currencyRows.map((row) => ({
    currency: row.cost_currency,
    amount: normalizeDecimalAmount(row.cost_amount),
  }));

  return {
    items,
    totals: { byBot, byCurrency, hasUnknownCost },
    hasMore,
  };
}
