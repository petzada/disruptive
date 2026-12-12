import { describe, expect, mock, test } from "bun:test";
import { createI18n, detectLocale, type MessageTree, type TranslationKey } from "../src/index.ts";

describe("t()", () => {
  test("translates in pt-BR and en", () => {
    const i18n = createI18n({ locale: "pt-BR" });
    expect(i18n.t("shell.newProject")).toBe("Novo projeto");
    expect(i18n.t("app.name")).toBe("disruptive");
    i18n.setLocale("en");
    expect(i18n.locale()).toBe("en");
    expect(i18n.t("shell.newProject")).toBe("New project");
    expect(i18n.t("app.name")).toBe("disruptive");
  });

  test("interpolates {name} and keeps unknown placeholders", () => {
    const i18n = createI18n({ locale: "pt-BR" });
    expect(i18n.t("settings.about.serverVersion", { version: "0.1.0" })).toBe("Versão do servidor: 0.1.0");
    expect(i18n.t("errors.GitHubError", { status: 404, message: "Not Found" })).toBe(
      "O GitHub respondeu com erro 404: Not Found",
    );
    expect(i18n.t("settings.about.serverVersion")).toBe("Versão do servidor: {version}");
  });

  test("plural in pt-BR (0 and 1 are singular)", () => {
    const i18n = createI18n({ locale: "pt-BR" });
    expect(i18n.t("shell.projectCount", { count: 0 })).toBe("0 projeto");
    expect(i18n.t("shell.projectCount", { count: 1 })).toBe("1 projeto");
    expect(i18n.t("shell.projectCount", { count: 2 })).toBe("2 projetos");
    expect(i18n.t("shell.projectCount", { count: 1234 })).toBe("1.234 projetos");
  });

  test("plural in en (0 is plural)", () => {
    const i18n = createI18n({ locale: "en" });
    expect(i18n.t("shell.projectCount", { count: 0 })).toBe("0 projects");
    expect(i18n.t("shell.projectCount", { count: 1 })).toBe("1 project");
    expect(i18n.t("shell.projectCount", { count: 1234 })).toBe("1,234 projects");
  });

  test("plural without count uses `other`", () => {
    const i18n = createI18n({ locale: "en" });
    expect(i18n.t("shell.projectCount")).toBe("{count} projects");
  });

  test("falls back to pt-BR, then to the key (and reports it)", () => {
    const catalogs: Record<"pt-BR" | "en", MessageTree> = {
      "pt-BR": { only: { pt: "Só em português" }, both: "Ambos" },
      en: { both: "Both" },
    };
    const onMissingKey = mock((_key: string, _locale: string) => {});
    const i18n = createI18n({ locale: "en", catalogs, onMissingKey });
    expect(i18n.t("both" as TranslationKey)).toBe("Both");
    expect(i18n.t("only.pt" as TranslationKey)).toBe("Só em português");
    expect(onMissingKey).not.toHaveBeenCalled();
    expect(i18n.t("nowhere.at.all" as TranslationKey)).toBe("nowhere.at.all");
    expect(onMissingKey).toHaveBeenCalledWith("nowhere.at.all", "en");
  });

  test("a group key is not a message", () => {
    const onMissingKey = mock(() => {});
    const i18n = createI18n({ locale: "pt-BR", onMissingKey });
    expect(i18n.t("settings.theme" as TranslationKey)).toBe("settings.theme");
    expect(onMissingKey).toHaveBeenCalledTimes(1);
  });

  test("keys are typed from pt-BR.json", () => {
    const i18n = createI18n({ locale: "pt-BR", onMissingKey: () => {} });
    // @ts-expect-error: unknown key
    i18n.t("chave.errada");
    // @ts-expect-error: a group is not a key
    i18n.t("settings");
    expect(i18n.t("errors.Busy")).toContain("ocupado");
  });
});

describe("detectLocale()", () => {
  test("maps system languages and falls back to pt-BR", () => {
    expect(detectLocale(["en-US"])).toBe("en");
    expect(detectLocale(["pt-PT"])).toBe("pt-BR");
    expect(detectLocale(["es-ES", "en-GB"])).toBe("en");
    expect(detectLocale(["fr-FR"])).toBe("pt-BR");
    expect(detectLocale([])).toBe("pt-BR");
  });

  test("createI18n() without a locale uses the detected one", () => {
    const i18n = createI18n();
    expect(i18n.locale()).toBe(detectLocale());
  });
});
