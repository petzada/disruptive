import { afterEach, describe, expect, test } from "bun:test";
import type { BotPatchRequest } from "@disruptive/contracts";

import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { flush, settle } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const { BOT_MODEL_OPTIONS, BOT_TEMPLATES, DEFAULT_BRAIN, formatBrainLabel, retiredModels, retiredSwitchPatch } =
  await import("../src/bots/catalog.ts");
const { BOT_TESS, mountBotDmHead, mountBotForm } = await import("./fixtures/bots-form.tsx");

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
});

const buttonByText = (root: ParentNode, text: string): HTMLButtonElement => {
  const found = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
    (item) => item.textContent?.trim() === text,
  );
  if (found === undefined) throw new Error(`missing button "${text}"`);
  return found;
};

const RETIRED_BOT = {
  ...BOT_TESS,
  brain: { kind: "claude" as const, model: "claude-sonnet-4-5" },
  fallback: { kind: "api" as const, model: "anthropic/claude-opus-4-1", authorized: true },
};

describe("catálogo de modelos dos bots (#348)", () => {
  test("o seletor oferece só os modelos atuais, com Sonnet 5.5 como padrão", () => {
    expect(DEFAULT_BRAIN).toEqual({ kind: "claude", model: "claude-sonnet-5-5" });
    expect(BOT_MODEL_OPTIONS.map((item) => item.label)).toEqual([
      "Claude Code · Sonnet 5.5",
      "Claude Code · Opus 5.5",
      "Claude Code · Haiku 5.5",
      "Claude Code · Fable 5.2",
      "API · Anthropic Sonnet 5.5",
      "API · Anthropic Opus 5.5",
      "API · Anthropic Haiku 5.5",
      "API · Anthropic Fable 5.2",
    ]);
    const known = new Set(BOT_MODEL_OPTIONS.map((item) => `${item.kind}:${item.model}`));
    for (const template of BOT_TEMPLATES) {
      expect(known.has(`${template.brain.kind}:${template.brain.model}`)).toBe(true);
    }
  });

  test("o rótulo vem do próprio modelo do bot, inclusive fora do catálogo", () => {
    expect(formatBrainLabel({ kind: "claude", model: "claude-sonnet-5-5" })).toBe("Claude Code · Sonnet 5.5");
    expect(formatBrainLabel({ kind: "claude", model: "claude-sonnet-4-5" })).toBe("Claude Code · Sonnet 4.5");
    expect(formatBrainLabel({ kind: "api", model: "anthropic/claude-opus-4-1" })).toBe("API · Anthropic Opus 4.1");
    expect(formatBrainLabel({ kind: "acp", model: "gemini/gemini-2.5-pro" })).toBe("acp · gemini/gemini-2.5-pro");
  });

  test("a troca salva o sucessor e mantém a autorização da reserva", () => {
    expect(retiredModels(BOT_TESS)).toEqual({});
    expect(retiredSwitchPatch(BOT_TESS)).toBeUndefined();
    expect(retiredSwitchPatch(RETIRED_BOT)).toEqual({
      brain: { kind: "claude", model: "claude-sonnet-5-5" },
      fallback: { kind: "api", model: "anthropic/claude-opus-5-5", authorized: true },
    });
  });
});

describe("cabeçalho da DM (#348)", () => {
  test("mostra o modelo real do bot", () => {
    const opus = { ...BOT_TESS, brain: { kind: "claude" as const, model: "claude-opus-5-5" } };
    const mounted = mountBotDmHead({ bot: opus, onEdit: () => {}, onSaveSwitch: async () => true });
    unmount = mounted.unmount;
    const model = mounted.root.querySelector(".bot-head-model");
    expect(model?.textContent).toBe("Claude Code · Opus 5.5");
    expect(mounted.root.textContent).toContain(BOT_TESS.description);
    expect(mounted.root.textContent).not.toContain("Sonnet");
    expect(mounted.root.querySelector(".bot-retired-banner")).toBeNull();
  });

  test("modelo aposentado mostra o aviso e salva a troca", async () => {
    const saved: BotPatchRequest[] = [];
    let ok = false;
    const mounted = mountBotDmHead({
      bot: RETIRED_BOT,
      onEdit: () => {},
      onSaveSwitch: async (patch) => {
        saved.push(patch);
        return ok;
      },
    });
    unmount = mounted.unmount;
    const banner = mounted.root.querySelector(".bot-retired-banner");
    expect(banner?.getAttribute("role")).toBe("status");
    expect(banner?.textContent).toContain("O Sonnet 4.5 foi aposentado");
    expect(banner?.textContent).toContain("Sonnet 5.5");

    // Falha ao salvar não some em silêncio.
    buttonByText(mounted.root, "Salvar troca").click();
    await settle();
    expect(mounted.root.querySelector('[role="alert"]')?.textContent).toContain("Não consegui salvar a troca");

    ok = true;
    buttonByText(mounted.root, "Salvar troca").click();
    await settle();
    expect(saved).toHaveLength(2);
    expect(saved[1]).toEqual({
      brain: { kind: "claude", model: "claude-sonnet-5-5" },
      fallback: { kind: "api", model: "anthropic/claude-opus-5-5", authorized: true },
    });
    expect(mounted.root.querySelector('[role="alert"]')).toBeNull();
  });

  test("em inglês, o aviso de reserva aposentada usa as strings de en", () => {
    const onlyFallback = { ...RETIRED_BOT, brain: { kind: "claude" as const, model: "claude-sonnet-5-5" } };
    const mounted = mountBotDmHead({ bot: onlyFallback, onEdit: () => {}, onSaveSwitch: async () => true }, "en");
    unmount = mounted.unmount;
    const banner = mounted.root.querySelector(".bot-retired-banner");
    expect(banner?.textContent).toContain("The Opus 4.1 fallback was retired");
    expect(banner?.textContent).toContain("Save switch");
  });
});

describe("edição de bot com modelo aposentado (#348)", () => {
  test("começa no sucessor, avisa e o PATCH grava a troca", async () => {
    const patches: BotPatchRequest[] = [];
    const mounted = mountBotForm({
      mode: "edit",
      bot: RETIRED_BOT,
      existingBots: [RETIRED_BOT],
      connection: "connected",
      onSubmitUpdate: async (_id, patch) => {
        patches.push(patch);
        return { ok: true, data: { ...RETIRED_BOT, ...patch } as typeof RETIRED_BOT };
      },
    });
    unmount = mounted.unmount;
    flush();
    expect(mounted.root.textContent).toContain("O Sonnet 4.5 foi aposentado. Este bot já está rodando no Sonnet 5.5.");
    expect(mounted.root.textContent).toContain("A reserva Opus 4.1 foi aposentada.");

    buttonByText(mounted.root, "Salvar").click();
    await settle();
    expect(patches).toHaveLength(1);
    expect(patches[0]?.brain).toEqual({ kind: "claude", model: "claude-sonnet-5-5" });
    expect(patches[0]?.fallback).toEqual({ kind: "api", model: "anthropic/claude-opus-5-5", authorized: true });
  });

  test("bot com modelo atual não mostra aviso", () => {
    const mounted = mountBotForm({
      mode: "edit",
      bot: BOT_TESS,
      existingBots: [BOT_TESS],
      connection: "connected",
      onSubmitUpdate: async () => ({ ok: true, data: BOT_TESS }),
    });
    unmount = mounted.unmount;
    expect(mounted.root.textContent).not.toContain("aposentad");
  });
});
