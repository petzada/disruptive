/**
 * Saúde do Firecrawl (spec M4-04 §[4.4.1], issue #293), com o comportamento do `firecrawl-local` do DougBot
 * (`apps/server/src/firecrawl-local/driver.ts`): uma pergunta curta com prazo, qualquer erro conta como fora do ar, e o
 * servidor segue sem ele. Aqui o Firecrawl é um serviço do compose (supervisionado pelo Docker, `restart:
 * unless-stopped`), então só a checagem é portada: nada de processo filho nem do ambiente do servidor.
 *
 * O resultado fica guardado por pouco tempo, e checagens simultâneas viram uma só. Nunca registra o endereço.
 */
import type { FirecrawlState, FirecrawlStatus } from "../../../../packages/contracts/src/bots/firecrawl.ts";
import type { FirecrawlFetch } from "./client.ts";

/** Prazo de uma checagem e por quanto tempo o resultado vale. */
export const HEALTH_CALL_MS = 2_000;
export const HEALTH_TTL_MS = 15_000;

export interface FirecrawlHealth {
  /** Estado atual: o guardado, se recente, ou uma checagem nova. Nunca rejeita. */
  status(): Promise<FirecrawlStatus>;
  /** Marca como fora do ar já (por exemplo, quando o cliente não conseguiu falar com ele). */
  markUnavailable(): void;
}

export interface FirecrawlHealthOptions {
  /** `FIRECRAWL_URL`. Ausente: sempre `unavailable`, sem rede. */
  baseUrl: string | undefined;
  fetch?: FirecrawlFetch;
  now?: () => Date;
  callTimeoutMs?: number;
  ttlMs?: number;
}

export function createFirecrawlHealth(options: FirecrawlHealthOptions): FirecrawlHealth {
  const rawFetch: FirecrawlFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const now = options.now ?? (() => new Date());
  const callTimeoutMs = options.callTimeoutMs ?? HEALTH_CALL_MS;
  const ttlMs = options.ttlMs ?? HEALTH_TTL_MS;
  let last: { state: FirecrawlState; at: Date } | undefined;
  let inflight: Promise<FirecrawlStatus> | undefined;

  const view = (state: FirecrawlState, at: Date): FirecrawlStatus => ({ state, checkedAt: at.toISOString() });

  async function answers(base: string): Promise<boolean> {
    try {
      // A raiz da API responde 200 quando ela está de pé (o mesmo do healthcheck do compose).
      const res = await rawFetch(`${base}/`, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(callTimeoutMs),
      });
      await res.body?.cancel().catch(() => {});
      return res.status === 200;
    } catch {
      return false;
    }
  }

  async function check(): Promise<FirecrawlStatus> {
    const base = options.baseUrl;
    const state: FirecrawlState = base !== undefined && (await answers(base)) ? "ok" : "unavailable";
    const at = now();
    last = { state, at };
    return view(state, at);
  }

  return {
    async status() {
      if (last && now().getTime() - last.at.getTime() < ttlMs) return view(last.state, last.at);
      inflight ??= check().finally(() => {
        inflight = undefined;
      });
      return inflight;
    },
    markUnavailable() {
      last = { state: "unavailable", at: now() };
    },
  };
}
