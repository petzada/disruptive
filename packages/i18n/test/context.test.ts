import { describe, expect, test } from "bun:test";
import { createComponent, createRoot } from "solid-js";
import { createI18n, type I18n, I18nProvider, useI18n } from "../src/index.ts";

describe("I18nProvider / useI18n", () => {
  test("shares the given instance", () => {
    const i18n = createI18n({ locale: "en" });
    let seen: I18n | undefined;
    createRoot((dispose) => {
      const rendered = createComponent(I18nProvider, {
        i18n,
        get children() {
          seen = useI18n();
          return null;
        },
      });
      // The provider returns a lazy accessor; reading it renders the children.
      if (typeof rendered === "function") (rendered as () => unknown)();
      dispose();
    });
    expect(seen).toBe(i18n);
    expect(seen?.t("shell.newProject")).toBe("New project");
  });

  test("creates an instance with the given locale", () => {
    let seen: I18n | undefined;
    createRoot((dispose) => {
      const rendered = createComponent(I18nProvider, {
        locale: "pt-BR",
        get children() {
          seen = useI18n();
          return null;
        },
      });
      // The provider returns a lazy accessor; reading it renders the children.
      if (typeof rendered === "function") (rendered as () => unknown)();
      dispose();
    });
    expect(seen?.locale()).toBe("pt-BR");
    expect(seen?.t("shell.window.close")).toBe("Fechar");
  });

  test("useI18n() outside a provider throws", () => {
    expect(() => createRoot(() => useI18n())).toThrow(/I18nProvider/);
  });
});
