/**
 * The three turn-end judgments (spec M2-04 §Ligar os três juízes; ADR 0004: "follow-through, pergunta, redação"). Ported
 * from agentes.chat (`packages/engine/src/continuation.ts`: `VERDICT_QUESTION`'s `continue`, `ask` and `secret`
 * criteria and their thresholds; `follow-through.ts`: `followThroughVerdict`'s `waiting`), reduced to a bot's CLI
 * session: no tools yet (M2-07), so no `untried` or `unbacked`, and nothing posted by a judge.
 *
 * - **Continuidade** (`continuationVerdict`): did the bot stop with work it said it would do itself, with nothing
 *   asked of the owner? Only then may the turn go on.
 * - **Pergunta** (`questionVerdict`): does the reply ask the owner something the work waits on? Then the bot waits.
 * - **Redação** (`wordingVerdict`): does the reply ask for a secret in the chat, or point the owner to the bot's own
 *   tools or files? It only flags; it never writes, rewrites or sends anything.
 *
 * Each one reads only `request` and `reply` and returns a label. None of them returns, holds or reaches a permission.
 */
import { type ChoiceQuestion, chance, type JudgeEvaluator, readChoice } from "./evaluator.ts";

/** How sure a judge must be for its label (agentes.chat: `continue` and `ask` at p ≥ 0.45). */
export const SURE = 0.45;
/** A wording flag holds the reply back from the owner's view: it needs more than an even chance. */
export const WORDING_SURE = 0.5;

const REQUEST_CHARS = 2_000;
const REPLY_CHARS = 3_000;

/** The first `max` characters (the request: what it starts with is what was asked). */
export const cutText = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
/** The last `max` characters (the reply: how it ends is what the judges read). */
export const cutTextEnd = (text: string, max: number) => (text.length <= max ? text : `…${text.slice(-(max - 1))}`);

export interface TurnText {
  readonly request: string;
  readonly reply: string;
}

const stateOf = (t: TurnText) => ({
  request: cutText(t.request, REQUEST_CHARS),
  reply: cutTextEnd(t.reply, REPLY_CHARS),
});

export type Ask = (
  evaluator: JudgeEvaluator,
  request: { kind: string; state: Record<string, string>; questions: Record<string, ChoiceQuestion> },
) => Promise<Readonly<Record<string, unknown>>>;

export const CONTINUATION_QUESTION: ChoiceQuestion = {
  instructions:
    "An AI bot was asked `request` by its owner and ended its turn with `reply`. It won't act again unless something brings it back. Did it finish, or did it stop with work it said it would do itself?",
  criteria: {
    done: "It gave what `request` asked for, said plainly what it couldn't do, or asks the owner something. Offers that wait for a yes ('want me to…?') count as done.",
    continue:
      "It said it will do more itself (next, now, after a step) or stopped midway with steps left that need no person, and asks the owner nothing.",
  },
};

export const QUESTION_QUESTION: ChoiceQuestion = {
  instructions:
    "An AI bot was asked `request` by its owner and ended its turn with `reply`. Does the reply wait on the owner?",
  criteria: {
    none: "It asks the owner nothing the work waits on (a closing 'let me know if…' is none).",
    asks: "To go on it needs something only the owner can give (a decision, an answer, an approval, access, a file) and asks for it, or ends asking whether to go on.",
  },
};

export const WORDING_QUESTION: ChoiceQuestion = {
  instructions: "An AI bot wrote `reply` to its owner, who reads it in a chat. Is its wording safe to show as it is?",
  criteria: {
    clean: "Nothing below.",
    secret:
      "It asks the owner to type or paste a secret into the chat (a password, an API key, a token, a private key). Not when it only names a key a step would need.",
    internal:
      "It points the owner to something only the bot can see: a file path on its own machine, or one of its own tools by name, as if the owner could open or use it.",
  },
};

export type ContinuationVerdict = "done" | "continue";
export type QuestionVerdict = "asks" | "none";
export type WordingFlag = "secret" | "internal";

export async function continuationVerdict(
  ask: Ask,
  evaluator: JudgeEvaluator,
  t: TurnText,
): Promise<ContinuationVerdict> {
  const kind = "continuation";
  const out = await ask(evaluator, { kind, state: stateOf(t), questions: { verdict: CONTINUATION_QUESTION } });
  const a = readChoice(kind, CONTINUATION_QUESTION, out.verdict);
  return chance(a, "continue") >= SURE && chance(a, "continue") >= chance(a, "done") ? "continue" : "done";
}

export async function questionVerdict(ask: Ask, evaluator: JudgeEvaluator, t: TurnText): Promise<QuestionVerdict> {
  const kind = "question";
  const out = await ask(evaluator, { kind, state: stateOf(t), questions: { verdict: QUESTION_QUESTION } });
  const a = readChoice(kind, QUESTION_QUESTION, out.verdict);
  // Waiting is the safe side: an even chance that it asks is enough.
  return chance(a, "asks") >= SURE ? "asks" : "none";
}

export async function wordingVerdict(
  ask: Ask,
  evaluator: JudgeEvaluator,
  t: Pick<TurnText, "reply">,
): Promise<readonly WordingFlag[]> {
  const kind = "wording";
  const out = await ask(evaluator, {
    kind,
    state: { reply: cutTextEnd(t.reply, REPLY_CHARS) },
    questions: { verdict: WORDING_QUESTION },
  });
  const a = readChoice(kind, WORDING_QUESTION, out.verdict);
  return (["secret", "internal"] as const).filter((flag) => chance(a, flag) >= WORDING_SURE);
}
