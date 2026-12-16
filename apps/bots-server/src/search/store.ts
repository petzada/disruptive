/**
 * Busca global (spec M3-08 §3.8.1): consultas textuais parametrizadas (`ILIKE` com escape) sobre as
 * tabelas já existentes, sempre filtradas pelo `workspace_id` do dispositivo.
 *
 * Escopo conservador:
 * - projetos arquivados ficam fora (e tudo o que pertence a eles: rotinas, tarefas e mensagens);
 * - rotinas e mensagens só aparecem enquanto o vínculo `bot_project` está ativo (`removed_at IS NULL`);
 * - mensagens de ferramenta (`role = 'tool'`) nunca entram, para não expor argumentos nem resultados;
 * - nada de `vault_secret`, `audit`, tokens, `ciphertext` ou `trigger_config`.
 */
import {
  BOT_SEARCH_PER_KIND_MAX,
  type BotSearchHit,
  type BotSearchKind,
  botSearchKinds,
} from "../../../../packages/contracts/src/bots/search.ts";
import type { SqlExecutor } from "../db/client.ts";

/** Teto de cada consulta da busca, para não segurar a VPS. */
export const SEARCH_STATEMENT_TIMEOUT_MS = 2000;
const SNIPPET_BEFORE = 40;
const SNIPPET_LENGTH = 160;
const SUBTITLE_MAX = 140;

/** Padrão de `ILIKE` que casa o texto literal, com `\`, `%` e `_` escapados. */
export function likePattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

interface Row extends Record<string, unknown> {
  id: string;
  title: string;
  subtitle: string | null;
  snippet: string | null;
  cut_start: boolean;
  cut_end: boolean;
  bot_id: string | null;
  project_id: string | null;
  conversation_id: string | null;
  updated_at: Date | string | null;
}

// Trecho de até 160 caracteres ao redor da primeira ocorrência ($4 é o termo sem curingas), com as
// marcas de corte no começo e no fim.
const snippetOf = (column: string) => {
  const start = `greatest(1, strpos(lower(${column}), lower($4::text)) - ${SNIPPET_BEFORE})`;
  return `substr(${column}, ${start}, ${SNIPPET_LENGTH}) AS snippet, ${start} > 1 AS cut_start,
          ${start} + ${SNIPPET_LENGTH} <= char_length(${column}) AS cut_end`;
};
const noSnippet = "NULL::text AS snippet, false AS cut_start, false AS cut_end";

/** Uma consulta por categoria; $1 = workspace, $2 = padrão ILIKE, $3 = limite, $4 = termo (só com trecho). */
const QUERIES: Record<BotSearchKind, string> = {
  bots: `
    SELECT b.id, b.name AS title, NULLIF(b.description, '') AS subtitle, ${noSnippet},
           b.id AS bot_id, NULL::uuid AS project_id, NULL::uuid AS conversation_id, b.updated_at
      FROM bot b
     WHERE b.workspace_id = $1 AND (b.name ILIKE $2 ESCAPE '\\' OR b.description ILIKE $2 ESCAPE '\\')
     ORDER BY b.updated_at DESC, b.id DESC
     LIMIT $3`,
  projects: `
    SELECT p.id, p.name AS title, NULLIF(p.description, '') AS subtitle, ${noSnippet},
           NULL::uuid AS bot_id, p.id AS project_id, NULL::uuid AS conversation_id, p.updated_at
      FROM project p
     WHERE p.workspace_id = $1 AND p.archived_at IS NULL
       AND (p.name ILIKE $2 ESCAPE '\\' OR p.description ILIKE $2 ESCAPE '\\')
     ORDER BY p.updated_at DESC, p.id DESC
     LIMIT $3`,
  routines: `
    SELECT r.id, r.name AS title, p.name AS subtitle,
           ${snippetOf("r.prompt")},
           r.bot_id, r.project_id, r.conversation_id, r.updated_at
      FROM routine r
      JOIN bot_project bp ON bp.workspace_id = r.workspace_id AND bp.bot_id = r.bot_id
                         AND bp.project_id = r.project_id AND bp.removed_at IS NULL
      JOIN project p ON p.workspace_id = r.workspace_id AND p.id = r.project_id AND p.archived_at IS NULL
     WHERE r.workspace_id = $1 AND (r.name ILIKE $2 ESCAPE '\\' OR r.prompt ILIKE $2 ESCAPE '\\')
     ORDER BY r.updated_at DESC, r.id DESC
     LIMIT $3`,
  tasks: `
    SELECT t.id, t.title, p.name AS subtitle,
           ${snippetOf("t.description")},
           CASE WHEN bp.bot_id IS NULL THEN NULL ELSE t.assigned_bot_id END AS bot_id,
           t.project_id,
           CASE WHEN bp.bot_id IS NULL THEN NULL ELSE t.conversation_id END AS conversation_id,
           t.updated_at
      FROM board_task t
      JOIN project p ON p.workspace_id = t.workspace_id AND p.id = t.project_id AND p.archived_at IS NULL
      LEFT JOIN bot_project bp ON bp.workspace_id = t.workspace_id AND bp.bot_id = t.assigned_bot_id
                              AND bp.project_id = t.project_id AND bp.removed_at IS NULL
     WHERE t.workspace_id = $1 AND (t.title ILIKE $2 ESCAPE '\\' OR t.description ILIKE $2 ESCAPE '\\')
     ORDER BY t.updated_at DESC, t.id DESC
     LIMIT $3`,
  messages: `
    SELECT m.id, b.name AS title, p.name AS subtitle, ${snippetOf("m.text")},
           c.bot_id, c.project_id, m.conversation_id, m.created_at AS updated_at
      FROM message m
      JOIN conversation c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
      JOIN bot_project bp ON bp.workspace_id = c.workspace_id AND bp.bot_id = c.bot_id
                         AND bp.project_id = c.project_id AND bp.removed_at IS NULL
      JOIN project p ON p.workspace_id = c.workspace_id AND p.id = c.project_id AND p.archived_at IS NULL
      JOIN bot b ON b.workspace_id = c.workspace_id AND b.id = c.bot_id
     WHERE m.workspace_id = $1 AND m.role IN ('owner', 'bot') AND m.text ILIKE $2 ESCAPE '\\'
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT $3`,
};

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function toHit(kind: BotSearchKind, row: Row, query: string): BotSearchHit {
  const title = clip(oneLine(row.title), 200);
  const subtitle = row.subtitle ? clip(oneLine(row.subtitle), SUBTITLE_MAX) : "";
  // Rotinas e tarefas: sem trecho quando o termo já está no título.
  const inTitle = kind !== "messages" && title.toLowerCase().includes(query.toLowerCase());
  const body = row.snippet && !inTitle ? oneLine(row.snippet) : "";
  const snippet = body ? `${row.cut_start ? "…" : ""}${body}${row.cut_end ? "…" : ""}` : "";
  const updatedAt = row.updated_at === null ? undefined : new Date(row.updated_at);
  return {
    kind,
    id: row.id,
    title,
    ...(subtitle ? { subtitle } : {}),
    ...(snippet ? { snippet } : {}),
    ...(row.bot_id ? { botId: row.bot_id } : {}),
    ...(row.project_id ? { projectId: row.project_id } : {}),
    ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
    ...(updatedAt && !Number.isNaN(updatedAt.getTime()) ? { updatedAt: updatedAt.toISOString() } : {}),
  };
}

/**
 * Distribui o limite total entre as categorias por rodadas (o 1º de cada, depois o 2º...), sem passar
 * de 10 por categoria, e devolve os itens agrupados na ordem de `botSearchKinds`.
 */
export function balance(groups: ReadonlyMap<BotSearchKind, readonly BotSearchHit[]>, limit: number): BotSearchHit[] {
  const taken = new Map<BotSearchKind, number>();
  let total = 0;
  for (let rank = 0; rank < BOT_SEARCH_PER_KIND_MAX && total < limit; rank++) {
    for (const kind of botSearchKinds) {
      if (total >= limit) break;
      if ((groups.get(kind)?.length ?? 0) > rank) {
        taken.set(kind, rank + 1);
        total++;
      }
    }
  }
  return botSearchKinds.flatMap((kind) => (groups.get(kind) ?? []).slice(0, taken.get(kind) ?? 0));
}

export interface SearchInput {
  workspaceId: string;
  query: string;
  kinds: readonly BotSearchKind[];
  limit: number;
}

/** Roda as consultas numa transação só de leitura, com `statement_timeout` local curto. */
export async function search(
  sql: { transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> },
  input: SearchInput,
): Promise<BotSearchHit[]> {
  const perKind = Math.min(BOT_SEARCH_PER_KIND_MAX, input.limit);
  const pattern = likePattern(input.query);
  const groups = await sql.transaction(async (tx) => {
    await tx.query("SET TRANSACTION READ ONLY");
    await tx.query("SELECT set_config('statement_timeout', $1, true)", [String(SEARCH_STATEMENT_TIMEOUT_MS)]);
    const found = new Map<BotSearchKind, BotSearchHit[]>();
    for (const kind of botSearchKinds) {
      if (!input.kinds.includes(kind)) continue;
      const params = [input.workspaceId, pattern, perKind];
      if (QUERIES[kind].includes("$4")) params.push(input.query);
      const rows = await tx.query<Row>(QUERIES[kind], params);
      found.set(
        kind,
        rows.map((row) => toHit(kind, row, input.query)),
      );
    }
    return found;
  });
  return balance(groups, input.limit);
}
