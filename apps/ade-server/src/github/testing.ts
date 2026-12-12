/** Test helpers for the GitHub module: a fake `fetch` and a logger that keeps every line. */
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

import type { Fetch } from "./client.ts";

export interface FakeCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: string | null;
}

export type FakeAnswer =
  | {
      readonly status: number;
      readonly body?: unknown;
      /** Raw text body instead of JSON (log downloads). */
      readonly text?: string;
      readonly headers?: Record<string, string>;
    }
  | { readonly throws: Error }
  | { readonly hang: true };

/**
 * A fake API. `routes` maps a URL to a list of answers, used in order (the last one repeats).
 * Anything else is a 404.
 */
export function fakeFetch(routes: Record<string, FakeAnswer | ReadonlyArray<FakeAnswer>>) {
  const calls: Array<FakeCall> = [];
  const used = new Map<string, number>();
  const fetch: Fetch = async (input, init) => {
    calls.push({
      url: input,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : null,
    });
    const route = routes[input];
    if (route === undefined) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    const answers: ReadonlyArray<FakeAnswer> = Array.isArray(route) ? route : [route as FakeAnswer];
    const n = used.get(input) ?? 0;
    used.set(input, n + 1);
    const answer = answers[Math.min(n, answers.length - 1)] as FakeAnswer;
    if ("throws" in answer) throw answer.throws;
    if ("hang" in answer) {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
    const text = answer.text ?? (answer.body === undefined ? "" : JSON.stringify(answer.body));
    // A Response with a null-body status (304) cannot carry a body.
    const nullBody = answer.status === 204 || answer.status === 304;
    return new Response(nullBody ? null : text, {
      status: answer.status,
      ...(answer.headers ? { headers: answer.headers } : {}),
    });
  };
  return { fetch, calls };
}

/** Runs `effect` with a logger that keeps every line (JSON), and returns them with the exit. */
export async function runCapturingLogs<A, E>(effect: Effect.Effect<A, E>) {
  const lines: Array<string> = [];
  const logger = Logger.make((options) => {
    lines.push(Logger.formatJson.log(options));
  });
  const exit = await Effect.runPromiseExit(
    effect.pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false }))),
  );
  return { exit, lines };
}
