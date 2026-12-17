/**
 * Catálogo de modelos dos bots (issue #348): a única fonte de verdade entre a web (criação e edição de bot,
 * cabeçalho da DM) e o bots-server (validação de `brain`/`fallback` e normalização antes do `session.start`).
 *
 * TypeScript simples, sem Effect: o bots-server importa este arquivo pelo caminho relativo, como faz com os outros
 * contratos. `brain.model` segue `docs/contracts/bots-rpc.md`: `claude` usa o id do Claude Code, `api` usa
 * `provedor/modelo`. Só entram ids confirmados; provedores sem id atual confirmado (Gemini via ACP, OpenAI via API)
 * ficam fora até alguém confirmar o id em uso.
 */

export type BotModelKind = "claude" | "acp" | "api";

/** O mínimo que identifica um cérebro: tipo e modelo. Serve para `brain` e `fallback`. */
export interface BotModelRef {
  readonly kind: BotModelKind;
  readonly model: string;
}

export type BotModelFamily = "sonnet" | "opus" | "haiku" | "fable";

export interface BotModelEntry extends BotModelRef {
  readonly family: BotModelFamily;
  /** Nome do produto, sem tradução (ex.: `Sonnet 5.5`). */
  readonly name: string;
}

/** Modelos que um bot pode usar hoje, na ordem em que aparecem no seletor. */
export const BOT_MODELS: readonly BotModelEntry[] = [
  { kind: "claude", model: "claude-sonnet-5-5", family: "sonnet", name: "Sonnet 5.5" },
  { kind: "claude", model: "claude-opus-5-5", family: "opus", name: "Opus 5.5" },
  { kind: "claude", model: "claude-haiku-5-5", family: "haiku", name: "Haiku 5.5" },
  { kind: "claude", model: "claude-fable-5-2", family: "fable", name: "Fable 5.2" },
  { kind: "api", model: "anthropic/claude-sonnet-5-5", family: "sonnet", name: "Sonnet 5.5" },
  { kind: "api", model: "anthropic/claude-opus-5-5", family: "opus", name: "Opus 5.5" },
  { kind: "api", model: "anthropic/claude-haiku-5-5", family: "haiku", name: "Haiku 5.5" },
  { kind: "api", model: "anthropic/claude-fable-5-2", family: "fable", name: "Fable 5.2" },
];

/** Cérebro padrão de todo bot novo. */
export const DEFAULT_BOT_BRAIN: BotModelRef = { kind: "claude", model: "claude-sonnet-5-5" };

/** Sucessor de cada família aposentada (Claude 4.x). */
const SUCCESSOR: Readonly<Record<"sonnet" | "opus" | "haiku", string>> = {
  sonnet: "claude-sonnet-5-5",
  opus: "claude-opus-5-5",
  haiku: "claude-haiku-5-5",
};

/** `claude-sonnet-4-5`, `claude-opus-4-1-20250805`, `claude-haiku-4`, `claude-sonnet-4-0`… */
const RETIRED = /^claude-(sonnet|opus|haiku)-4(?:-\d{1,2})?(?:-\d{8})?$/;
const ANTHROPIC_PREFIX = "anthropic/";

export function findBotModel(ref: BotModelRef): BotModelEntry | undefined {
  return BOT_MODELS.find((item) => item.kind === ref.kind && item.model === ref.model);
}

export function isCatalogBotModel(ref: BotModelRef): boolean {
  return findBotModel(ref) !== undefined;
}

/**
 * O sucessor de um modelo aposentado, ou `undefined` se o modelo não foi aposentado. Só Claude 4.x
 * (no Claude Code ou na API da Anthropic); ACP e outros provedores nunca são trocados por aqui.
 */
export function retiredBotModelSuccessor(ref: BotModelRef): BotModelRef | undefined {
  if (ref.kind === "claude") {
    const match = RETIRED.exec(ref.model);
    const family = match?.[1] as keyof typeof SUCCESSOR | undefined;
    return family === undefined ? undefined : { kind: "claude", model: SUCCESSOR[family] };
  }
  if (ref.kind === "api" && ref.model.startsWith(ANTHROPIC_PREFIX)) {
    const match = RETIRED.exec(ref.model.slice(ANTHROPIC_PREFIX.length));
    const family = match?.[1] as keyof typeof SUCCESSOR | undefined;
    return family === undefined ? undefined : { kind: "api", model: `${ANTHROPIC_PREFIX}${SUCCESSOR[family]}` };
  }
  return undefined;
}

/**
 * O cérebro que de fato roda: o próprio, ou o sucessor se o modelo foi aposentado. Preserva os outros campos
 * (ex.: `authorized` da reserva). Mais conservador que migrar dados: o banco só muda quando o dono salva a troca.
 */
export function effectiveBotModel<T extends BotModelRef>(ref: T): T {
  const successor = retiredBotModelSuccessor(ref);
  return successor === undefined ? ref : { ...ref, model: successor.model };
}
