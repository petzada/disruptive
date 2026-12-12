import { describe, expect, test } from "bun:test";
import { generateTokensTs, parseCssRules, TOKENS_CSS_PATH, TOKENS_TS_PATH } from "../../../scripts/gen-tokens.ts";
import { cssVar, getTheme, isTheme, setTheme, type ThemeTarget, tokenNames, tokens } from "../src/index.ts";

const css = await Bun.file(TOKENS_CSS_PATH).text();
const rules = parseCssRules(css);

/** Variáveis de um tema, juntando as regras cujo seletor contém o `[data-theme]` dado (fora de @media). */
const themeVars = (theme: "light" | "dark"): Set<string> =>
  new Set(
    rules
      .filter((rule) => rule.atRules.length === 0 && rule.selector.includes(`[data-theme="${theme}"]`))
      .flatMap((rule) => rule.vars),
  );

/** Amostras fixas da prévia do seletor de tema: existem só no claro e não mudam com o tema (ver tokens.css). */
const isFixedSample = (name: string): boolean => name.startsWith("--sample-");

describe("tokens.css", () => {
  test("começa com o comentário de que o pacote é a fonte", () => {
    expect(css.startsWith("/*")).toBe(true);
    expect(css.slice(0, css.indexOf("*/"))).toContain("são feitas AQUI");
  });

  test("os temas claro e escuro definem o mesmo conjunto de variáveis de cor", () => {
    const light = [...themeVars("light")].filter((name) => !isFixedSample(name)).sort();
    const dark = [...themeVars("dark")].filter((name) => !isFixedSample(name)).sort();
    expect(light.length).toBeGreaterThan(0);
    expect(light.filter((name) => name.startsWith("--color-")).length).toBeGreaterThan(0);
    expect(dark).toEqual(light);
  });
});

describe("fontes empacotadas", () => {
  const fontsCss = Bun.file(new URL("../fonts.css", import.meta.url)).text();

  /** Famílias registradas pelo @font-face de um pacote de fonte. */
  const registeredFamilies = async (pkg: string): Promise<string[]> => {
    const source = await Bun.file(Bun.resolveSync(pkg, import.meta.dir)).text();
    return [...new Set([...source.matchAll(/font-family:\s*['"]([^'"]+)['"]/g)].map((m) => m[1] as string))];
  };

  /** Primeira família de um token de fonte (ex.: `--font-sans`). */
  const firstFamily = (token: string): string | undefined => css.match(new RegExp(`${token}:\\s*"([^"]+)"`))?.[1];

  test("tokens.css e fonts.css não buscam nada na rede", async () => {
    for (const source of [css, await fontsCss]) expect(source).not.toMatch(/https?:\/\//);
  });

  test("fonts.css importa Geist e Geist Mono", async () => {
    expect(await fontsCss).toContain('@import "@fontsource-variable/geist";');
    expect(await fontsCss).toContain('@import "@fontsource-variable/geist-mono";');
  });

  test("--font-sans e --font-mono começam pelas famílias que os pacotes registram", async () => {
    expect(await registeredFamilies("@fontsource-variable/geist")).toEqual([firstFamily("--font-sans") ?? ""]);
    expect(await registeredFamilies("@fontsource-variable/geist-mono")).toEqual([firstFamily("--font-mono") ?? ""]);
  });
});

describe("tokens.ts", () => {
  test("está em dia com tokens.css (rode `bun run --filter @disruptive/tokens gen`)", async () => {
    const saved = await Bun.file(TOKENS_TS_PATH).text();
    expect(saved).toBe(generateTokensTs(css));
  });

  test("agrupa por categoria e cobre todos os nomes", () => {
    expect(tokens.color.textMuted).toBe("--color-text-muted");
    expect(tokens.space["4"]).toBe("--space-4");
    expect(tokens.shadow.base).toBe("--shadow");
    const grouped = Object.values(tokens).flatMap((group) => Object.values(group));
    expect(new Set(grouped)).toEqual(new Set(tokenNames));
  });

  test("cssVar monta a referência", () => {
    expect(cssVar("--color-primary")).toBe("var(--color-primary)");
  });
});

describe("setTheme", () => {
  const fakeElement = (): ThemeTarget => {
    const attrs = new Map<string, string>();
    return {
      setAttribute: (name, value) => attrs.set(name, value),
      getAttribute: (name) => attrs.get(name) ?? null,
    };
  };

  test("troca o data-theme sem recarregar", () => {
    const el = fakeElement();
    expect(getTheme(el)).toBeNull();
    setTheme(el, "dark");
    expect(el.getAttribute("data-theme")).toBe("dark");
    setTheme(el, "light");
    expect(getTheme(el)).toBe("light");
  });

  test("isTheme só aceita os temas conhecidos", () => {
    expect(isTheme("dark")).toBe(true);
    expect(isTheme("sepia")).toBe(false);
    expect(isTheme(undefined)).toBe(false);
  });
});
