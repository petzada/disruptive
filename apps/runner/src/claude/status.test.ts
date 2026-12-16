import { expect, test } from "bun:test";
import { checkClaude } from "./status.ts";

test("container só executa auth status, sem iniciar turno ou receber chave de API", async () => {
  const calls: string[] = [];
  for (const [body, state] of [
    [{ loggedIn: false }, "absent"],
    [{ loggedIn: true }, "ok"],
    [{ error: "authentication_failed" }, "invalid"],
    [{ error: "permission_denied" }, "missing_scope"],
    [{}, "unavailable"],
  ] as const) {
    const result = await checkClaude((opts) => {
      calls.push([opts.command, ...opts.args].join(" "));
      expect(opts.env.ANTHROPIC_API_KEY).toBeUndefined();
      queueMicrotask(() => {
        opts.onLine(JSON.stringify({ ...body, secret: "sentinela" }));
        opts.onExit(0);
      });
      return { write: () => false, kill: () => {} };
    });
    expect(result).toBe(state);
  }
  expect(calls).toEqual(Array(5).fill("claude auth status --json"));
});
