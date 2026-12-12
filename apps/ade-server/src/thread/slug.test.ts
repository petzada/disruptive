import { describe, expect, test } from "bun:test";

import {
  FALLBACK_SLUG,
  provisionalTitle,
  SLUG_MAX_LENGTH,
  sanitizeGeneratedTitle,
  slugify,
  threadSlugBase,
  uniqueSlug,
} from "./slug.ts";

const VALID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

describe("slugify", () => {
  test("kebab-case, folded diacritics, only [a-z0-9-]", () => {
    expect(slugify("Corrigir a navegação do Ajustes")).toBe("corrigir-a-navegacao-do-ajustes");
    expect(slugify("  Straße & Œuvre: São Paulo!  ")).toBe("strasse-oeuvre-sao-paulo");
    expect(slugify("Fix `thread.create` (worktree) — v2")).toBe("fix-thread-create-worktree-v2");
  });

  test("at most 40 characters, never ending in a dash", () => {
    const slug = slugify("Implementar a criação de threads com worktree isolada por branch");
    expect(slug.length).toBeLessThanOrEqual(SLUG_MAX_LENGTH);
    expect(slug).toMatch(VALID);
    expect(slug).toBe("implementar-a-criacao-de-threads-com-wor");
    expect(slugify("abcdefghij abcdefghij abcdefghij abcdefg xyz")).toBe("abcdefghij-abcdefghij-abcdefghij-abcdefg");
    expect(slugify("abcdefghij abcdefghij abcdefghij abcdef xyz")).toBe("abcdefghij-abcdefghij-abcdefghij-abcdef");
  });

  test("nothing usable is empty; Windows reserved names get a suffix", () => {
    expect(slugify("🚀🔥 !!")).toBe("");
    expect(slugify("日本語のタイトル")).toBe("");
    expect(slugify("CON")).toBe("con-thread");
    expect(slugify("nul")).toBe("nul-thread");
    expect(slugify("console")).toBe("console");
  });

  test("is stable: the same title always gives the same slug", () => {
    const title = "Ajustar o fluxo de login (OAuth)";
    expect(slugify(title)).toBe(slugify(title));
    expect(threadSlugBase(title)).toBe("ajustar-o-fluxo-de-login-oauth");
  });
});

describe("threadSlugBase", () => {
  test("issues are <number>-<title>", () => {
    expect(threadSlugBase("Criar thread: fetch e worktree", 29)).toBe("29-criar-thread-fetch-e-worktree");
    expect(threadSlugBase("", 29)).toBe("29");
  });

  test("falls back to `thread` when nothing survives", () => {
    expect(threadSlugBase("🚀")).toBe(FALLBACK_SLUG);
  });
});

describe("uniqueSlug", () => {
  test("adds -2, -3... on collision, deterministically", () => {
    const taken = new Set(["login", "login-2"]);
    expect(uniqueSlug("login", (s) => taken.has(s))).toBe("login-3");
    expect(uniqueSlug("login", (s) => taken.has(s))).toBe("login-3");
    expect(uniqueSlug("signup", (s) => taken.has(s))).toBe("signup");
  });

  test("never passes 40 characters with the suffix", () => {
    const base = "abcdefghij-abcdefghij-abcdefghij-abcdefg";
    expect(base.length).toBe(40);
    const taken = new Set<string>([base]);
    const second = uniqueSlug(base, (s) => taken.has(s));
    expect(second).toBe("abcdefghij-abcdefghij-abcdefghij-abcde-2");
    expect(second.length).toBeLessThanOrEqual(SLUG_MAX_LENGTH);
    for (let i = 0; i < 12; i++) taken.add(uniqueSlug(base, (s) => taken.has(s)));
    const all = [...taken];
    expect(new Set(all).size).toBe(all.length);
    for (const slug of all) {
      expect(slug.length).toBeLessThanOrEqual(SLUG_MAX_LENGTH);
      expect(slug).toMatch(VALID);
    }
    expect(all).toContain("abcdefghij-abcdefghij-abcdefghij-abcd-10");
  });

  test("a cut that ends in a dash drops it before the suffix", () => {
    const root = "abcdefghij-abcdefghij-abcdefghij-abcd-fg";
    expect(root.length).toBe(40);
    expect(uniqueSlug(root, (s) => s === root)).toBe("abcdefghij-abcdefghij-abcdefghij-abcd-2");
  });
});

describe("titles", () => {
  test("the provisional title is the first 40 characters, whitespace collapsed", () => {
    expect(provisionalTitle("  conserta   o\nlogin  ")).toBe("conserta o login");
    const long = "Quero que a thread nova crie uma worktree a partir do origin/main atualizado";
    expect(provisionalTitle(long)).toBe("Quero que a thread nova crie uma worktre");
    expect(Array.from(provisionalTitle(`${"🚀".repeat(50)}`))).toHaveLength(40);
  });

  test("the generated title is cleaned and cut to 6 words", () => {
    expect(sanitizeGeneratedTitle('"Corrigir login com OAuth."')).toBe("Corrigir login com OAuth");
    expect(sanitizeGeneratedTitle("\n\n# Título: **Criar worktree por thread**\nmore")).toBe(
      "Criar worktree por thread",
    );
    expect(sanitizeGeneratedTitle("one two three four five six seven eight")).toBe("one two three four five six");
    expect(sanitizeGeneratedTitle("  \n ")).toBeNull();
    expect(sanitizeGeneratedTitle('""')).toBeNull();
  });

  test("a label before the title never stays in it (issue #145)", () => {
    expect(sanitizeGeneratedTitle('Título em pt-BR: Corrigir contagem "Revisar"')).toBe('Corrigir contagem "Revisar"');
    expect(sanitizeGeneratedTitle("Título: Corrigir contagem")).toBe("Corrigir contagem");
    expect(sanitizeGeneratedTitle("Titulo: Corrigir contagem")).toBe("Corrigir contagem");
    expect(sanitizeGeneratedTitle('Title: "Fix the count"')).toBe("Fix the count");
    expect(sanitizeGeneratedTitle("Suggested title: Fix login")).toBe("Fix login");
    expect(sanitizeGeneratedTitle("**Título:** “Arrumar o setup”")).toBe("Arrumar o setup");
    expect(sanitizeGeneratedTitle("Título sugerido: 'Ajustar título'")).toBe("Ajustar título");
    expect(sanitizeGeneratedTitle("Título em português do Brasil: Teste")).toBe("Teste");
  });

  test("quotes around the whole title go; quotes inside it stay", () => {
    expect(sanitizeGeneratedTitle('"Corrigir contagem"')).toBe("Corrigir contagem");
    expect(sanitizeGeneratedTitle("«Corrigir contagem»")).toBe("Corrigir contagem");
    expect(sanitizeGeneratedTitle('Corrigir contagem "Revisar"')).toBe('Corrigir contagem "Revisar"');
    expect(sanitizeGeneratedTitle('"Revisar" quebrado na lista')).toBe('"Revisar" quebrado na lista');
    expect(sanitizeGeneratedTitle('"Corrigir" o "Revisar"')).toBe('"Corrigir" o "Revisar"');
    // A title that only starts with the word is not a label.
    expect(sanitizeGeneratedTitle("Título da página quebrado")).toBe("Título da página quebrado");
  });
});
