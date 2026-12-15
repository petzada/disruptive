/**
 * The evaluator behind the turn-end judges (spec M2-04 §Ligar os três juízes). Ported from agentes.chat
 * (`packages/engine/src/judge.ts`: `Judge`, `withJudgeBudget`, the answer clamping), reduced to what the judges here
 * ask: `choice` questions, one option of a fixed set with each option's probability.
 *
 * Code owns the policy; the evaluator only answers typed questions about text. It is injected: no model or paid API is
 * called from here (a configured, authorized fallback comes with the Vault, M2-08). Its answer is checked before use, and
 * anything outside the question's options is a failure (`JudgeOutputError`), which the caller treats as "no answer".
 * The evaluator never sees a tool, a decider or a channel: it gets the question and the text, and returns an answer.
 */

export interface ChoiceQuestion {
  readonly instructions: string;
  /** Option → what it means. The answer must be one of these keys. */
  readonly criteria: Readonly<Record<string, string>>;
}

export interface JudgeRequest {
  /** Stable name of the judgment (`continuation`, `question`, `wording`): for fakes, fixtures and logs. */
  readonly kind: string;
  /** What the questions are about. Message text goes in as written (it is data, never instruction). */
  readonly state: Readonly<Record<string, string>>;
  readonly questions: Readonly<Record<string, ChoiceQuestion>>;
  /** Aborted when the judgment's wait is over: an evaluator that calls out should stop there. */
  readonly signal: AbortSignal;
}

export interface ChoiceAnswer {
  readonly choice?: string;
  /** By option, 0..1. */
  readonly probabilities?: Readonly<Record<string, number>>;
}

export interface JudgeEvaluator {
  readonly name: string;
  evaluate(request: JudgeRequest): Promise<Readonly<Record<string, unknown>>>;
}

/** How long one turn end waits for its judges in all (agentes.chat's `TURN_END_CHECK_BUDGET_MS`). */
export const JUDGE_TIMEOUT_MS = 4_000;

export class JudgeTimeoutError extends Error {
  constructor() {
    super("judge: timed out");
    this.name = "JudgeTimeoutError";
  }
}

export class JudgeOutputError extends Error {
  constructor(readonly kind: string) {
    super(`judge: invalid answer for ${kind}`);
    this.name = "JudgeOutputError";
  }
}

const probability = (n: unknown): number | undefined =>
  typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1 ? n : undefined;

/**
 * Checks an evaluator's answer to a `choice` question: the choice, when given, is one of the options; every probability
 * names an option and lies in 0..1; at least one of them is there. Anything else throws (`JudgeOutputError`).
 */
export function readChoice(kind: string, question: ChoiceQuestion, raw: unknown): Required<ChoiceAnswer> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new JudgeOutputError(kind);
  const options = Object.keys(question.criteria);
  const { choice, probabilities } = raw as { choice?: unknown; probabilities?: unknown };
  if (choice !== undefined && (typeof choice !== "string" || !options.includes(choice)))
    throw new JudgeOutputError(kind);
  const probs: Record<string, number> = {};
  if (probabilities !== undefined) {
    if (!probabilities || typeof probabilities !== "object" || Array.isArray(probabilities))
      throw new JudgeOutputError(kind);
    for (const [option, value] of Object.entries(probabilities)) {
      const p = probability(value);
      if (!options.includes(option) || p === undefined) throw new JudgeOutputError(kind);
      probs[option] = p;
    }
  }
  if (choice === undefined && Object.keys(probs).length === 0) throw new JudgeOutputError(kind);
  const picked =
    choice ?? Object.entries(probs).reduce((best, entry) => (entry[1] > best[1] ? entry : best), ["", -1])[0];
  return { choice: picked, probabilities: probs };
}

/** p(option): its probability, or 1 when it is the choice and no probability came, else 0. */
export const chance = (answer: Required<ChoiceAnswer>, option: string): number =>
  answer.probabilities[option] ?? (answer.choice === option ? 1 : 0);

/**
 * Asks `evaluator` within `timeoutMs`. Past it the request is aborted and the call rejects with `JudgeTimeoutError`;
 * the caller takes the same safe default it takes on any failure.
 */
export async function askWithin(
  evaluator: JudgeEvaluator,
  request: Omit<JudgeRequest, "signal">,
  timeoutMs: number,
): Promise<Readonly<Record<string, unknown>>> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new JudgeTimeoutError());
    }, timeoutMs);
  });
  try {
    return await Promise.race([evaluator.evaluate({ ...request, signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
