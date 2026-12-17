/**
 * Peças comuns aos passos do roteador (spec M4-07 §[4.7.2]; #302): o que cada passo recebe, como ele desiste
 * (`RouterSkip`, sem rastro) ou falha (`RouterStepError`, com código curto), e o prazo de cada chamada.
 *
 * Um passo só pontua os candidatos que o código já filtrou (membros ativos do canal). Ele nunca acrescenta candidato,
 * nunca concede permissão, e a mensagem do canal é dado, nunca instrução.
 */
import type { GuardedFetch } from "../net/guarded-fetch.ts";
import type { ServiceKeyName } from "../vault/resolve.ts";
import { type KeyHealth, type KeyState, keyStateOf, type ServiceKeySource } from "./key.ts";

/** Mensagens anteriores que vão ao roteador e o corte de cada uma (spec M4-07 §Regras de segurança 6). */
export const ROUTER_HISTORY_MESSAGES = 20;
export const ROUTER_MESSAGE_CHARS = 1000;
/** Corte da descrição de cada candidato e do tópico do canal. */
export const ROUTER_DESCRIPTION_CHARS = 500;
/** Resposta de um provedor acima disso é descartada (falha do passo). */
export const ROUTER_RESPONSE_MAX_CHARS = 256 * 1024;

export interface StepCandidate {
  readonly botId: string;
  readonly name: string;
  readonly description: string;
}

/** O que um passo recebe: já filtrado, cortado e sem segredos. */
export interface StepInput {
  readonly workspaceId: string;
  readonly channel: { readonly name: string; readonly topic: string };
  readonly history: readonly { readonly author: string; readonly text: string }[];
  readonly text: string;
  readonly candidates: readonly StepCandidate[];
}

export interface StepUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface StepResult {
  /** Escolhidos, só entre os candidatos, sem repetir, no máximo 4. Vazio: ninguém. */
  readonly botIds: readonly string[];
  readonly usage?: StepUsage;
}

export interface RouterStep {
  readonly name: "jev" | "haiku";
  decide(input: StepInput): Promise<StepResult>;
}

/** O passo não pode ler esta mensagem agora (sem chave, ou chave sendo pulada): o próximo decide, sem erro. */
export class RouterSkip extends Error {
  constructor() {
    super("router_skip");
    this.name = "RouterSkip";
  }
}

/** O passo tentou e falhou: o próximo decide e a decisão guarda `code`. `usage`: tokens gastos mesmo assim. */
export class RouterStepError extends Error {
  constructor(
    readonly code: string,
    readonly usage?: StepUsage,
  ) {
    super(code);
    this.name = "RouterStepError";
  }
}

class DeadlineError extends Error {}

/**
 * Roda `run` com prazo: ao vencer, aborta o pedido e rejeita na hora, mesmo que o `fetch` ignore o sinal (a checagem
 * de DNS da saída protegida, por exemplo).
 */
export async function withDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T | "timeout"> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new DeadlineError());
    }, ms);
  });
  try {
    return await Promise.race([run(controller.signal), deadline]);
  } catch (error) {
    if (error instanceof DeadlineError || controller.signal.aborted) return "timeout";
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export interface KeyedCallDeps {
  readonly keys: ServiceKeySource;
  readonly health: KeyHealth;
  readonly fetch: GuardedFetch;
}

/**
 * Pede a chave do passo e chama o provedor com prazo. Sem chave, ou com a chave sendo pulada: `RouterSkip`. Prazo,
 * rede, status de erro ou corpo que não é JSON: `RouterStepError` com `<passo>_<motivo>`. Relata o estado da chave.
 * Nunca registra a chave, a URL nem o corpo.
 */
export async function keyedCall(
  deps: KeyedCallDeps,
  step: "jev" | "haiku",
  keyName: ServiceKeyName,
  workspaceId: string,
  timeoutMs: number,
  request: (key: string, signal: AbortSignal) => { url: string; init: RequestInit },
): Promise<unknown> {
  const ref = await deps.keys.ref(workspaceId, keyName);
  if (ref === null || !deps.health.usable(workspaceId, keyName, ref)) throw new RouterSkip();
  let key: Awaited<ReturnType<ServiceKeySource["read"]>>;
  try {
    key = await deps.keys.read(workspaceId, keyName);
  } catch {
    throw new RouterStepError(`${step}_vault_unavailable`);
  }
  if (key === null) throw new RouterSkip();
  const secret = key;
  const report = (state: KeyState | null, retryAfterMs?: number) => {
    if (state !== null) deps.health.report(workspaceId, keyName, secret.ref, state, retryAfterMs);
  };
  let outcome: { status: number; retryAfter: string | null; raw: string } | "timeout";
  try {
    outcome = await withDeadline(timeoutMs, async (signal) => {
      const { url, init } = request(secret.value, signal);
      const response = await deps.fetch(url, { ...init, signal });
      return { status: response.status, retryAfter: response.headers.get("retry-after"), raw: await response.text() };
    });
  } catch {
    report("down");
    throw new RouterStepError(`${step}_unavailable`);
  }
  // Um prazo nosso diz que o pedido demorou, não que o provedor caiu.
  if (outcome === "timeout") throw new RouterStepError(`${step}_timeout`);
  let body: unknown = null;
  if (outcome.raw.length <= ROUTER_RESPONSE_MAX_CHARS) {
    try {
      body = JSON.parse(outcome.raw);
    } catch {
      body = null;
    }
  }
  const state = keyStateOf(outcome.status, body);
  const seconds = Number(outcome.retryAfter);
  report(state, seconds > 0 ? seconds * 1000 : undefined);
  if (state !== "ok") {
    const reason =
      state === "invalid"
        ? "invalid_key"
        : state === "no_credit"
          ? "no_credit"
          : state === "rate_limited"
            ? "rate_limited"
            : state === "down"
              ? "unavailable"
              : "rejected";
    throw new RouterStepError(`${step}_${reason}`);
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new RouterStepError(`${step}_invalid_output`);
  }
  return body;
}

const clampCount = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.round(n) : 0);

/** Tokens relatados pelo provedor (`input_tokens`, `output_tokens`), ou zero. */
export function usageOf(body: unknown): StepUsage {
  const usage = (body as { usage?: { input_tokens?: unknown; output_tokens?: unknown } } | null)?.usage;
  return { inputTokens: clampCount(usage?.input_tokens), outputTokens: clampCount(usage?.output_tokens) };
}
