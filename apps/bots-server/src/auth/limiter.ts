export interface LimitRule {
  /** Tentativas permitidas dentro da janela. */
  max: number;
  windowMs: number;
}

export type Reservation = { ok: true; release: () => void } | { ok: false; retryAfterMs: number };

const MAX_KEYS = 10_000;

/**
 * Limite de tentativas em janela deslizante, em memória (o bots-server roda numa instância só).
 * `take` é síncrono: confere e reserva todas as chaves de uma vez, antes de qualquer `await`, então
 * requisições simultâneas nunca passam do limite.
 */
export class AttemptLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly now: () => number = Date.now) {}

  take(entries: ReadonlyArray<readonly [key: string, rule: LimitRule]>): Reservation {
    const at = this.now();
    let retryAfterMs = 0;
    for (const [key, rule] of entries) {
      const list = this.prune(key, rule, at);
      if (list.length >= rule.max) {
        const oldest = list[0] ?? at;
        retryAfterMs = Math.max(retryAfterMs, oldest + rule.windowMs - at, 1);
      }
    }
    if (retryAfterMs > 0) return { ok: false, retryAfterMs };

    const taken: Array<[string, number[]]> = [];
    for (const [key] of entries) {
      const list = this.hits.get(key) ?? [];
      list.push(at);
      this.hits.delete(key);
      this.hits.set(key, list);
      taken.push([key, list]);
    }
    this.evict();
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        for (const [key, list] of taken) {
          const index = list.indexOf(at);
          if (index >= 0) list.splice(index, 1);
          if (list.length === 0 && this.hits.get(key) === list) this.hits.delete(key);
        }
      },
    };
  }

  /** Esquece as tentativas de uma chave (por exemplo, a conta depois de um login certo). */
  reset(key: string): void {
    this.hits.delete(key);
  }

  private prune(key: string, rule: LimitRule, at: number): number[] {
    const list = this.hits.get(key);
    if (list === undefined) return [];
    while (list.length > 0 && (list[0] ?? at) + rule.windowMs <= at) list.shift();
    if (list.length === 0) this.hits.delete(key);
    return list;
  }

  /** Limita a memória: descarta as chaves usadas há mais tempo (o Map guarda a ordem de uso). */
  private evict(): void {
    while (this.hits.size > MAX_KEYS) {
      const oldest = this.hits.keys().next().value;
      if (oldest === undefined) break;
      this.hits.delete(oldest);
    }
  }
}
