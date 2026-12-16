/**
 * Firecrawl self-host (spec M4-04, issue #293; docs/contracts/bots-rpc.md §M4 · Firecrawl).
 *
 * `GET /api/v1/integrations/firecrawl` devolve só o estado, para o cartão em Conectores. As formas de página e de
 * crawl são o resultado do cliente do servidor e das ferramentas `web.read` e `web.crawl` ([4.4.2]); o Markdown
 * nelas é sempre conteúdo externo, não confiável.
 */
import * as S from "effect/Schema";

export const FIRECRAWL_INTEGRATION_PATH = "/api/v1/integrations/firecrawl";

export const firecrawlStates = ["ok", "unavailable"] as const;
export const FirecrawlState = S.Literals(firecrawlStates);
export type FirecrawlState = typeof FirecrawlState.Type;

/** `{state, checkedAt}`: `checkedAt` em ISO 8601, o momento da última checagem de saúde. */
export const FirecrawlStatus = S.Struct({ state: FirecrawlState, checkedAt: S.String });
export type FirecrawlStatus = typeof FirecrawlStatus.Type;
export const decodeFirecrawlStatus = S.decodeUnknownSync(FirecrawlStatus);

/** Códigos curtos de falha de uma leitura. Nunca vêm com texto do Firecrawl nem da página. */
export const firecrawlFailureCodes = ["blocked_target", "firecrawl_unavailable", "timeout", "rate_limited"] as const;
export const FirecrawlFailureCode = S.Literals(firecrawlFailureCodes);
export type FirecrawlFailureCode = typeof FirecrawlFailureCode.Type;

/** Limites da spec M4-04 §Regras de segurança 4. */
export const WEB_PAGE_MAX_BYTES = 100 * 1024;
export const WEB_CALL_MAX_BYTES = 400 * 1024;
export const WEB_CRAWL_MAX_PAGES = 20;
export const WEB_READ_TIMEOUT_MS = 60_000;
export const WEB_CRAWL_TIMEOUT_MS = 120_000;

export const WebPage = S.Struct({
  url: S.String,
  title: S.optionalKey(S.String),
  markdown: S.String,
  truncated: S.Boolean,
});
export type WebPage = typeof WebPage.Type;

export const WebCrawlResult = S.Struct({ pages: S.Array(WebPage), truncated: S.Boolean });
export type WebCrawlResult = typeof WebCrawlResult.Type;
