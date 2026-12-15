/**
 * A simulated evaluator for tests and fixtures (agentes.chat's `createFakeJudge`): answers come from a function of the
 * judgment's kind and state, and every request is recorded. Never calls a model.
 */
import type { JudgeEvaluator, JudgeRequest } from "./evaluator.ts";

export type FakeAnswer = (request: JudgeRequest) => unknown | Promise<unknown>;

export interface FakeEvaluator extends JudgeEvaluator {
  readonly requests: JudgeRequest[];
}

/** Fixture answers by judgment kind (`continuation`, `question`, `wording`); a kind left out answers its first option. */
export function createFakeEvaluator(answers: Partial<Record<string, FakeAnswer>> = {}): FakeEvaluator {
  const requests: JudgeRequest[] = [];
  return {
    name: "fake",
    requests,
    async evaluate(request) {
      requests.push(request);
      const answer = answers[request.kind];
      if (answer) return { verdict: await answer(request) };
      const [first] = Object.keys(request.questions.verdict?.criteria ?? {});
      return { verdict: { choice: first } };
    },
  };
}

/** The fixtures' usual answers, one per judgment. */
export const say = {
  done: { choice: "done" },
  continue: { choice: "continue" },
  asks: { choice: "asks" },
  none: { choice: "none" },
  clean: { choice: "clean" },
  secret: { choice: "secret" },
  internal: { choice: "internal" },
} as const;
