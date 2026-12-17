import { describe, expect, test } from "bun:test";

import {
  claudeLoginResult,
  decodeClaudeLoginCodeRequest,
  decodeClaudeLoginResult,
  decodeRunView,
  isClaudeAuthUrl,
} from "../src/index.ts";
import { decodeRunnerFrame, decodeServerFrame } from "../src/machine/index.ts";

const URL_OK = "https://claude.ai/oauth/authorize?code=true&state=abc";
const ID = "7d3f2a50-6a1e-4c1b-9f0e-2b6f4c1d8a11";

describe("login do Claude do bot (#350)", () => {
  test("URL de autorização: só https de host da Anthropic, sem credenciais nem porta", () => {
    for (const url of [URL_OK, "https://platform.claude.com/oauth/code", "https://console.anthropic.com/x"])
      expect(isClaudeAuthUrl(url)).toBe(true);
    for (const url of [
      "http://claude.ai/oauth",
      "https://claude.ai.evil.test/oauth",
      "https://notclaude.ai/oauth",
      "https://u:p@claude.ai/oauth",
      "https://claude.ai:444/oauth",
      "javascript:alert(1)",
      "https://claude.ai/oauth x",
      `https://claude.ai/${"a".repeat(5000)}`,
      "",
    ])
      expect(isClaudeAuthUrl(url)).toBe(false);
  });

  test("resultado coerente e código numa linha só", () => {
    expect(claudeLoginResult("awaiting_code", URL_OK)).toEqual({ state: "awaiting_code", url: URL_OK });
    expect(claudeLoginResult("awaiting_code", "https://evil.test")).toEqual({ state: "failed" });
    expect(claudeLoginResult("awaiting_code")).toEqual({ state: "failed" });
    expect(claudeLoginResult("ok", URL_OK)).toEqual({ state: "ok" });
    expect(() => decodeClaudeLoginResult({ state: "awaiting_code", url: "https://evil.test" })).toThrow();
    expect(decodeClaudeLoginCodeRequest({ code: "abcdefgh#123" })._tag).toBe("Some");
    for (const body of [
      { code: "curto" },
      { code: "abcdefgh\n123" },
      { code: "abcd efgh" },
      { code: "abcdefgh", x: 1 },
    ])
      expect(decodeClaudeLoginCodeRequest(body)._tag).toBe("None");
  });

  test("quadros do canal de máquina", () => {
    expect(decodeServerFrame(JSON.stringify({ v: 1, type: "claude.login.start", id: ID })).ok).toBe(true);
    expect(decodeServerFrame(JSON.stringify({ v: 1, type: "claude.login.code", id: ID, code: "abcdefgh" })).ok).toBe(
      true,
    );
    expect(decodeServerFrame(JSON.stringify({ v: 1, type: "claude.login.code", id: ID, code: "a\nb" })).ok).toBe(false);
    const state = (extra: Record<string, unknown>) =>
      decodeRunnerFrame(JSON.stringify({ v: 1, type: "claude.login.state", id: ID, ...extra })).ok;
    expect(state({ state: "awaiting_code", url: URL_OK })).toBe(true);
    expect(state({ state: "ok" })).toBe(true);
    expect(state({ state: "awaiting_code", url: "https://evil.test/oauth" })).toBe(false);
    expect(state({ state: "logged" })).toBe(false);
  });

  test("execução com falha tipada", () => {
    const base = { id: ID, conversationId: ID, sessionId: ID, state: "failed", lastSeq: 3 };
    expect(decodeRunView({ ...base, failure: "login_required" }).failure).toBe("login_required");
    expect(decodeRunView(base).failure).toBeUndefined();
    expect(() => decodeRunView({ ...base, failure: "outra" })).toThrow();
  });
});
