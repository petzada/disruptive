/**
 * Busca global do `bots-server` (`GET /api/v1/search`, spec M3-08 §3.8.1, docs/contracts/bots-rpc.md
 * §Decisões e busca global). Textual e no escopo do workspace do dispositivo; nunca inclui o Vault.
 */
import * as S from "effect/Schema";

export const BOT_SEARCH_PATH = "/api/v1/search";
export const botSearchKinds = ["bots", "projects", "routines", "tasks", "messages"] as const;
export const BotSearchKind = S.Literals(botSearchKinds);
export type BotSearchKind = typeof BotSearchKind.Type;

/** `q` tem de 1 a 120 caracteres depois do `trim`. */
export const BOT_SEARCH_QUERY_MAX_LENGTH = 120;
/** `limit` vai de 1 a 50 (padrão 20). */
export const BOT_SEARCH_LIMIT_DEFAULT = 20;
export const BOT_SEARCH_LIMIT_MAX = 50;
/** No máximo 10 resultados por categoria. */
export const BOT_SEARCH_PER_KIND_MAX = 10;

const id = S.String.check(S.isUUID());

/** Um resultado. `snippet` é texto puro (o realce é feito na UI, sem `innerHTML`). */
export const BotSearchHit = S.Struct({
  kind: BotSearchKind,
  id,
  title: S.String,
  subtitle: S.optionalKey(S.String),
  snippet: S.optionalKey(S.String),
  botId: S.optionalKey(id),
  projectId: S.optionalKey(id),
  conversationId: S.optionalKey(id),
  updatedAt: S.optionalKey(S.String),
});
export type BotSearchHit = typeof BotSearchHit.Type;

/** Resultados agrupáveis por `kind`, na ordem de `botSearchKinds`. */
export const BotSearchResult = S.Struct({ items: S.Array(BotSearchHit) });
export type BotSearchResult = typeof BotSearchResult.Type;

export const decodeBotSearchResult = S.decodeUnknownSync(BotSearchResult);
