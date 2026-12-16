/**
 * A busca da palette `⌘K` (spec M3-08 §3.8.2): junta `search.query` da ADE e `GET /search` da VPS.
 *
 * - Espera 150 ms sem digitar antes de perguntar (debounce).
 * - Cada busca nova aborta a anterior (`AbortController`) e as respostas antigas são descartadas, mesmo se
 *   chegarem depois: a lista nunca mostra resultados de um texto que já não está na caixa.
 * - A ADE e a VPS respondem cada uma no seu tempo; uma não espera a outra.
 * - Com a VPS fora ou sem pareamento, a ADE continua respondendo e `vpsNotice` diz por quê.
 */
import type { AdeSearchHit, AdeSearchKind, BotSearchHit, BotSearchKind } from "@disruptive/contracts";
import { createStore, type Store } from "solid-js";

import { filterKinds, type PaletteFilter } from "./actions.ts";

export const SEARCH_DEBOUNCE_MS = 150;
/** Resultados pedidos a cada servidor. */
export const SEARCH_LIMIT = 20;

export interface AdeSearchRequest {
  readonly query: string;
  readonly kinds: readonly AdeSearchKind[];
  readonly activeProjectId?: string | undefined;
  readonly limit: number;
}

export interface VpsSearchRequest {
  readonly query: string;
  readonly kinds: readonly BotSearchKind[];
  readonly limit: number;
}

export type VpsLink = "online" | "offline" | "unpaired";

export interface GlobalSearchSources {
  /** `search.query` da ADE; `undefined` sem servidor local. */
  readonly ade?: ((request: AdeSearchRequest, signal: AbortSignal) => Promise<readonly AdeSearchHit[]>) | undefined;
  /** `GET /search` da VPS; `undefined` fora do desktop. */
  readonly vps?: ((request: VpsSearchRequest, signal: AbortSignal) => Promise<readonly BotSearchHit[]>) | undefined;
  /** Só com a VPS `online` ela é consultada. */
  readonly vpsLink: () => VpsLink;
  readonly activeProjectId: () => string | undefined;
  readonly debounceMs?: number | undefined;
}

export interface GlobalSearchState {
  /** O texto da última busca pedida (já sem espaços nas pontas). */
  query: string;
  /** Esperando o debounce ou alguma resposta. */
  pending: boolean;
  ade: AdeSearchHit[];
  vps: BotSearchHit[];
  adeLoading: boolean;
  vpsLoading: boolean;
  adeFailed: boolean;
  /** A VPS foi consultada e não respondeu (rede, fora do ar). */
  vpsFailed: boolean;
}

export interface GlobalSearch {
  readonly state: Store<GlobalSearchState>;
  /** Pede uma busca (com debounce). Texto vazio limpa na hora. */
  readonly search: (text: string, filter: PaletteFilter) => void;
  /** Cancela o que estiver pendente e limpa. */
  readonly reset: () => void;
  /** Por que os resultados são só locais, ou `undefined` quando a VPS respondeu (ou nem foi preciso). */
  readonly vpsNotice: () => "offline" | "unpaired" | undefined;
  readonly dispose: () => void;
}

const empty = (): GlobalSearchState => ({
  query: "",
  pending: false,
  ade: [],
  vps: [],
  adeLoading: false,
  vpsLoading: false,
  adeFailed: false,
  vpsFailed: false,
});

export function createGlobalSearch(sources: GlobalSearchSources): GlobalSearch {
  const [state, setState] = createStore<GlobalSearchState>(empty());
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;

  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    controller?.abort();
    controller = undefined;
  };

  const settle = (current: AbortController) => {
    if (controller !== current) return;
    setState((draft) => {
      draft.pending = draft.adeLoading || draft.vpsLoading;
    });
  };

  const run = (query: string, filter: PaletteFilter) => {
    const current = new AbortController();
    controller = current;
    const kinds = filterKinds(filter);
    const askAde = sources.ade !== undefined && kinds.ade.length > 0;
    const askVps = sources.vps !== undefined && kinds.vps.length > 0 && sources.vpsLink() === "online";
    setState((draft) => {
      draft.adeLoading = askAde;
      draft.vpsLoading = askVps;
      draft.adeFailed = false;
      draft.vpsFailed = false;
      if (!askAde) draft.ade = [];
      if (!askVps) draft.vps = [];
      draft.pending = askAde || askVps;
    });
    const live = () => controller === current && !current.signal.aborted;

    if (askAde) {
      const activeProjectId = sources.activeProjectId();
      sources
        .ade?.({ query, kinds: kinds.ade, activeProjectId, limit: SEARCH_LIMIT }, current.signal)
        .then(
          (items) => {
            if (!live()) return;
            setState((draft) => {
              draft.ade = [...items];
              draft.adeLoading = false;
            });
          },
          () => {
            if (!live()) return;
            setState((draft) => {
              draft.ade = [];
              draft.adeLoading = false;
              draft.adeFailed = true;
            });
          },
        )
        .finally(() => settle(current));
    }
    if (askVps) {
      sources
        .vps?.({ query, kinds: kinds.vps, limit: SEARCH_LIMIT }, current.signal)
        .then(
          (items) => {
            if (!live()) return;
            setState((draft) => {
              draft.vps = [...items];
              draft.vpsLoading = false;
            });
          },
          () => {
            if (!live()) return;
            setState((draft) => {
              draft.vps = [];
              draft.vpsLoading = false;
              draft.vpsFailed = true;
            });
          },
        )
        .finally(() => settle(current));
    }
  };

  const reset = () => {
    cancel();
    setState((draft) => {
      Object.assign(draft, empty());
    });
  };

  return {
    state,
    search: (text, filter) => {
      const query = text.trim();
      cancel();
      if (query === "") {
        reset();
        return;
      }
      setState((draft) => {
        draft.query = query;
        draft.pending = true;
      });
      timer = setTimeout(() => {
        timer = undefined;
        run(query, filter);
      }, sources.debounceMs ?? SEARCH_DEBOUNCE_MS);
    },
    reset,
    vpsNotice: () => {
      if (sources.vps === undefined) return undefined;
      const failed = state.vpsFailed;
      const link = sources.vpsLink();
      if (link === "unpaired") return "unpaired";
      if (link === "offline" || failed) return "offline";
      return undefined;
    },
    dispose: cancel,
  };
}
