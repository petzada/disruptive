import { describe, expect, test } from "bun:test";
import {
  BOT_MODELS,
  DEFAULT_BOT_BRAIN,
  effectiveBotModel,
  findBotModel,
  isCatalogBotModel,
  retiredBotModelSuccessor,
} from "../src/index.ts";

describe("catálogo de modelos dos bots", () => {
  test("o padrão é o Sonnet 5.5 e está no catálogo", () => {
    expect(DEFAULT_BOT_BRAIN).toEqual({ kind: "claude", model: "claude-sonnet-5-5" });
    expect(isCatalogBotModel(DEFAULT_BOT_BRAIN)).toBe(true);
  });

  test("tem os quatro modelos Claude atuais e nenhum aposentado", () => {
    const claude = BOT_MODELS.filter((item) => item.kind === "claude").map((item) => item.model);
    expect(claude).toEqual(["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2"]);
    for (const item of BOT_MODELS) expect(retiredBotModelSuccessor(item)).toBeUndefined();
  });

  test("não tem ids duplicados nem modelo fora da forma do contrato", () => {
    const keys = BOT_MODELS.map((item) => `${item.kind}:${item.model}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const item of BOT_MODELS.filter((entry) => entry.kind === "api")) {
      expect(item.model.startsWith("anthropic/")).toBe(true);
    }
  });

  test("tipo e modelo precisam bater", () => {
    expect(findBotModel({ kind: "api", model: "claude-sonnet-5-5" })).toBeUndefined();
    expect(isCatalogBotModel({ kind: "claude", model: "claude-sonnet-4-5" })).toBe(false);
    expect(isCatalogBotModel({ kind: "acp", model: "gemini/gemini-2.5-pro" })).toBe(false);
  });
});

describe("modelos aposentados", () => {
  test.each([
    ["claude-sonnet-4-5", "claude-sonnet-5-5"],
    ["claude-sonnet-4-5-20250929", "claude-sonnet-5-5"],
    ["claude-sonnet-4-0", "claude-sonnet-5-5"],
    ["claude-opus-4-1", "claude-opus-5-5"],
    ["claude-opus-4-1-20250805", "claude-opus-5-5"],
    ["claude-opus-4", "claude-opus-5-5"],
    ["claude-haiku-4-5", "claude-haiku-5-5"],
  ])("%s vira %s", (model, successor) => {
    expect(retiredBotModelSuccessor({ kind: "claude", model })).toEqual({ kind: "claude", model: successor });
  });

  test("na API da Anthropic, mantém o prefixo do provedor", () => {
    expect(retiredBotModelSuccessor({ kind: "api", model: "anthropic/claude-opus-4-1" })).toEqual({
      kind: "api",
      model: "anthropic/claude-opus-5-5",
    });
  });

  test("não troca o que não é Claude 4.x", () => {
    expect(retiredBotModelSuccessor({ kind: "api", model: "openai/gpt-5" })).toBeUndefined();
    expect(retiredBotModelSuccessor({ kind: "acp", model: "gemini/gemini-2.5-pro" })).toBeUndefined();
    expect(retiredBotModelSuccessor({ kind: "claude", model: "sonnet" })).toBeUndefined();
    expect(retiredBotModelSuccessor({ kind: "claude", model: "claude-sonnet-5-5" })).toBeUndefined();
    expect(retiredBotModelSuccessor({ kind: "claude", model: "claude-sonnet-4-5-extra" })).toBeUndefined();
  });

  test("effectiveBotModel troca só o modelo e preserva os outros campos", () => {
    const fallback = { kind: "claude" as const, model: "claude-haiku-4-5", authorized: true };
    expect(effectiveBotModel(fallback)).toEqual({ kind: "claude", model: "claude-haiku-5-5", authorized: true });
    const current = { kind: "claude" as const, model: "claude-opus-5-5" };
    expect(effectiveBotModel(current)).toBe(current);
  });
});
