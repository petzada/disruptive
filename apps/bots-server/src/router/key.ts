/**
 * Chaves do roteador e como as chamadas com elas foram (spec M4-07 §[4.7.2] e §Regras de segurança 4; #302).
 *
 * Porte adaptado de `packages/engine/src/jev-key.ts` do agentes.chat (desktop-v0.9.12):
 * - os mesmos estados de uma chave (`unchecked`, `ok`, `invalid`, `no_credit`, `rate_limited`, `down`) e o que a tela
 *   mostra (`off`, `ok`, `invalid`, `no_credit`): limite, queda ou lentidão aparecem como `ok`;
 * - uma chave recusada (ou sem crédito) é pulada por 30 min, um limite pelo `retry-after` (ou 10 s) e uma sequência de
 *   3 quedas por 60 s, para o próximo passo decidir na hora em vez de esperar por ela;
 * - a leitura do estado de uma resposta (`jevStateOf`).
 *
 * Diferenças: a chave não é da instalação, e sim do Vault de cada workspace, lida pelo chamador `service` do
 * `vaultResolver` a cada chamada (com auditoria). O estado fica em memória, por workspace e pela referência da chave
 * (`<id>:<versão>`): girar ou trocar a chave recomeça do zero. Sem OpenRouter, sem chave por variável de ambiente e sem
 * salvar chave por aqui (o dono usa o Vault).
 */
import type { ServiceKey, ServiceKeyName } from "../vault/resolve.ts";

export type KeyState = "unchecked" | "ok" | "invalid" | "no_credit" | "rate_limited" | "down";
export type JevShownState = "off" | "ok" | "invalid" | "no_credit";
export type HaikuShownState = "off" | "ok" | "invalid";

/** Lê as chaves de serviço do workspace. `read` abre o valor (auditado); `ref` só confere se existe. */
export interface ServiceKeySource {
  read(workspaceId: string, name: ServiceKeyName): Promise<ServiceKey | null>;
  ref(workspaceId: string, name: ServiceKeyName): Promise<string | null>;
}

const BAD_KEY_SKIP_MS = 30 * 60_000;
const RATE_LIMIT_SKIP_MS = 10_000;
const DOWN_SKIP_MS = 60_000;
const DOWNS_TO_SKIP = 3;
const CREDIT_WORDS = /credit|balance|billing|payment|funds/i;

/**
 * O que uma resposta diz sobre a chave. `null`: culpa do pedido (400, 404, 413, 422…), que nada diz sobre a chave.
 * Sem status documentado para falta de crédito, contam o 402 e palavras de cobrança no corpo.
 */
export function keyStateOf(status: number, body?: unknown): KeyState | null {
  if (status >= 200 && status < 300) return "ok";
  const b = body as { detail?: { error_type?: unknown; message?: unknown } | string; error?: unknown } | null;
  const detail = b?.detail;
  const error = b?.error as { message?: unknown } | string | undefined;
  const words = `${typeof detail === "string" ? detail : `${detail?.error_type ?? ""} ${detail?.message ?? ""}`} ${
    typeof error === "string" ? error : typeof error?.message === "string" ? error.message : ""
  }`;
  if (status === 402 || CREDIT_WORDS.test(words)) return "no_credit";
  if (status === 401 || status === 403) return "invalid";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "down";
  return null;
}

interface Health {
  ref: string;
  state: KeyState;
  skipUntil: number;
  downs: number;
}

/** Saúde das chaves em memória, por workspace, nome e referência da chave. Nunca guarda o valor. */
export class KeyHealth {
  readonly #entries = new Map<string, Health>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  #entry(workspaceId: string, name: ServiceKeyName, ref: string): Health {
    const id = `${workspaceId}:${name}`;
    const current = this.#entries.get(id);
    if (current && current.ref === ref) return current;
    const fresh: Health = { ref, state: "unchecked", skipUntil: 0, downs: 0 };
    this.#entries.set(id, fresh);
    return fresh;
  }

  /** Se uma chamada agora com esta chave faria sentido (não está sendo pulada). */
  usable(workspaceId: string, name: ServiceKeyName, ref: string): boolean {
    return this.#now() >= this.#entry(workspaceId, name, ref).skipUntil;
  }

  report(workspaceId: string, name: ServiceKeyName, ref: string, state: KeyState, retryAfterMs?: number): void {
    const health = this.#entry(workspaceId, name, ref);
    const t = this.#now();
    if (state === "ok") {
      health.state = "ok";
      health.skipUntil = 0;
      health.downs = 0;
    } else if (state === "invalid" || state === "no_credit") {
      health.state = state;
      health.skipUntil = t + BAD_KEY_SKIP_MS;
    } else if (state === "rate_limited") {
      health.skipUntil = t + (retryAfterMs ?? RATE_LIMIT_SKIP_MS);
    } else if (state === "down" && ++health.downs >= DOWNS_TO_SKIP) {
      // Uma queda só nunca desliga o passo: só uma sequência delas.
      health.skipUntil = t + DOWN_SKIP_MS;
    }
  }

  /** Estado que a tela mostra. `ref` nulo: não há chave (`off`). */
  shown(workspaceId: string, name: ServiceKeyName, ref: string | null): JevShownState {
    if (ref === null) return "off";
    const state = this.#entry(workspaceId, name, ref).state;
    return state === "invalid" || state === "no_credit" ? state : "ok";
  }
}
