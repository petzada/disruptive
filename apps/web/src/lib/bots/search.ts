/**
 * Busca global na VPS (`GET /api/v1/search`, spec M3-08 §3.8.2, docs/contracts/bots-rpc.md): o cliente usado
 * pela palette `⌘K` e o contexto que a entrega aos componentes.
 *
 * O proxy do desktop recusa `%`, espaços e `..` no caminho. Por isso `q` vai com um alfabeto seguro: letras e
 * dígitos (qualquer idioma), `_`, `.`, `-`, `@`, `:` e `,`, com espaços como `+` (que o servidor lê de volta
 * como espaço). Qualquer outro caractere vira espaço. É uma limitação consciente: buscar `foo&bar` na VPS
 * procura `foo bar`. A busca da ADE recebe o texto como foi digitado.
 */
import {
  BOT_SEARCH_LIMIT_MAX,
  BOT_SEARCH_QUERY_MAX_LENGTH,
  type BotSearchHit,
  type BotSearchKind,
  botSearchKinds,
  decodeBotSearchResult,
} from "@disruptive/contracts";
import { createContext, useContext } from "solid-js";

import type { BotsApiRequest } from "./native.ts";

export type { BotSearchHit, BotSearchKind };

type Call = <T>(request: BotsApiRequest, decode: (raw: unknown) => T) => Promise<T>;

export interface BotSearchInput {
  readonly query: string;
  /** Sem `kinds` (ou com todas), o parâmetro não vai: o servidor busca em todas. */
  readonly kinds?: readonly BotSearchKind[] | undefined;
  readonly limit?: number | undefined;
}

export type BotSearch = (input: BotSearchInput) => Promise<BotSearchHit[]>;

/**
 * O termo como o proxy aceita: NFC, só o alfabeto seguro, espaços colapsados em `+`, sem `..` e com até 120
 * caracteres. Devolve "" quando não sobra nada (a busca na VPS não acontece).
 */
export function vpsSearchTerm(text: string): string {
  const cleaned = text
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}_.\-@:, ]+/gu, " ")
    .replace(/\.{2,}/g, ".")
    .replace(/\s+/g, " ")
    .trim();
  return [...cleaned].slice(0, BOT_SEARCH_QUERY_MAX_LENGTH).join("").trim().replaceAll(" ", "+");
}

/** O caminho de `GET /search`, ou `undefined` quando o termo fica vazio ou nenhuma categoria é pedida. */
export function searchPath(input: BotSearchInput): string | undefined {
  const term = vpsSearchTerm(input.query);
  if (term === "") return undefined;
  const kinds = botSearchKinds.filter((kind) => input.kinds === undefined || input.kinds.includes(kind));
  if (kinds.length === 0) return undefined;
  let path = `/search?q=${term}`;
  if (kinds.length < botSearchKinds.length) path += `&kinds=${kinds.join(",")}`;
  if (input.limit !== undefined) {
    const limit = Math.min(BOT_SEARCH_LIMIT_MAX, Math.max(1, Math.floor(input.limit)));
    path += `&limit=${limit}`;
  }
  return path;
}

export function searchApi(call: Call): BotSearch {
  return async (input) => {
    const path = searchPath(input);
    if (path === undefined) return [];
    const result = await call({ method: "GET", path }, decodeBotSearchResult);
    return [...result.items];
  };
}

/** A busca da VPS do app (o `BotsProvider` a entrega); `undefined` fora do desktop ou sem API. */
export const BotSearchContext = createContext<BotSearch | undefined>(undefined);

export function useBotSearch(): BotSearch | undefined {
  try {
    return useContext(BotSearchContext);
  } catch {
    return undefined;
  }
}
