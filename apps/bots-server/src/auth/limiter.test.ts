import { describe, expect, test } from "bun:test";
import { AttemptLimiter } from "./limiter.ts";

const RULE = { max: 3, windowMs: 1000 };

describe("limite de tentativas", () => {
  test("reserva até o máximo e informa quanto esperar", () => {
    let now = 0;
    const limiter = new AttemptLimiter(() => now);
    for (let i = 0; i < 3; i++) {
      expect(limiter.take([["a", RULE]]).ok).toBe(true);
      now += 100;
    }
    const blocked = limiter.take([["a", RULE]]);
    expect(blocked).toEqual({ ok: false, retryAfterMs: 700 });
    now = 1000;
    expect(limiter.take([["a", RULE]]).ok).toBe(true);
  });

  test("uma chave cheia bloqueia sem consumir as outras", () => {
    const limiter = new AttemptLimiter(() => 0);
    for (let i = 0; i < 3; i++) limiter.take([["a", RULE]]);
    expect(
      limiter.take([
        ["b", RULE],
        ["a", RULE],
      ]).ok,
    ).toBe(false);
    for (let i = 0; i < 3; i++) expect(limiter.take([["b", RULE]]).ok).toBe(true);
  });

  test("release devolve a tentativa e reset esquece a chave", () => {
    const limiter = new AttemptLimiter(() => 0);
    const first = limiter.take([["a", RULE]]);
    if (!first.ok) throw new Error("esperava reserva");
    first.release();
    first.release();
    for (let i = 0; i < 3; i++) expect(limiter.take([["a", RULE]]).ok).toBe(true);
    expect(limiter.take([["a", RULE]]).ok).toBe(false);
    limiter.reset("a");
    expect(limiter.take([["a", RULE]]).ok).toBe(true);
  });
});
