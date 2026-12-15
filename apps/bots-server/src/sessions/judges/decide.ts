/**
 * How a bot's turn ends, from the three judgments (spec M2-04 §Ligar os três juízes). Ported from agentes.chat
 * (`packages/engine/src/continuation.ts`: `CONTINUE.maxPerRun`, `answerTurnEnd`'s order of rules, "asking means
 * waiting", a judge error ending the turn), with one change of side: here a failed judge leaves the request waiting for
 * the owner instead of ending it as done, so nothing goes on and nothing is lost.
 *
 * Rules in order, the first that applies wins:
 * 1. `interrupted`: the owner stopped the request. It never goes on, whatever a judge says (no judge is even asked).
 * 2. `judge_failed`: a judge threw, timed out or answered outside its options. Nothing goes on; the owner decides.
 * 3. `asked`: the reply waits on the owner (pergunta). The bot waits, even if it also promised more.
 * 4. `promise`: it stopped with work of its own left (continuidade). Goes on, at most `MAX_CONTINUATIONS` times per
 *    request; past that, `continuation_cap` asks the owner for guidance instead.
 * 5. `judged`: done.
 *
 * The wording flags (redação) never change the outcome: they travel with it, so whoever shows the reply can hold it.
 * The decision names an outcome and a rule, never a permission: there is no field for one.
 */
import type { ContinuationVerdict, QuestionVerdict, WordingFlag } from "./verdicts.ts";

/** Automatic continuations one request may get before the owner is asked (agentes.chat's `CONTINUE.maxPerRun`). */
export const MAX_CONTINUATIONS = 2;

export type TurnOutcome = "continue" | "awaiting_owner" | "done" | "stopped";

export type TurnRule =
  | "interrupted"
  | "run_failed"
  | "judge_failed"
  | "asked"
  | "promise"
  | "continuation_cap"
  | "judged";

export interface TurnDecision {
  readonly outcome: TurnOutcome;
  readonly rule: TurnRule;
  readonly wording: readonly WordingFlag[];
}

export type Judgments =
  | {
      readonly ok: true;
      readonly continuation: ContinuationVerdict;
      readonly question: QuestionVerdict;
      readonly wording: readonly WordingFlag[];
    }
  | { readonly ok: false };

export function decideTurnEnd(input: {
  readonly interrupted: boolean;
  /** Automatic continuations this request already had. */
  readonly continuations: number;
  readonly judgments: Judgments | null;
}): TurnDecision {
  if (input.interrupted) return { outcome: "stopped", rule: "interrupted", wording: [] };
  const j = input.judgments;
  if (!j?.ok) return { outcome: "awaiting_owner", rule: "judge_failed", wording: [] };
  if (j.question === "asks") return { outcome: "awaiting_owner", rule: "asked", wording: j.wording };
  if (j.continuation === "continue")
    return input.continuations < MAX_CONTINUATIONS
      ? { outcome: "continue", rule: "promise", wording: j.wording }
      : { outcome: "awaiting_owner", rule: "continuation_cap", wording: j.wording };
  return { outcome: "done", rule: "judged", wording: j.wording };
}

/**
 * What the bot reads when its turn goes on (agentes.chat's `FOLLOW_THROUGH_NUDGE`, without tools). Sent as the next
 * turn's message, in the same session: it is the server's, never the owner's.
 */
export const CONTINUE_NUDGE =
  "Você terminou dizendo que ainda faria mais, e nada traz você de volta a isso. Faça agora e diga o resultado. Se precisar de algo do dono para seguir, pergunte em uma frase direta e encerre o turno.";
