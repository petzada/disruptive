import { describe, expect, test } from "bun:test";
import type { TokenName } from "@disruptive/tokens";

import {
  ANSI_TOKENS,
  parseColor,
  SELECTION_ALPHA,
  TERMINAL_FONT_TOKEN,
  TERMINAL_TOKENS,
  terminalThemeFromTokens,
} from "../src/lib/terminal/theme.ts";

const tokensCss = await Bun.file(new URL("../../../packages/tokens/tokens.css", import.meta.url)).text();

/** The value of `token` in the block of `selector` of tokens.css, falling back to `:root`. */
function tokensOf(theme: "light" | "dark"): (token: TokenName) => string {
  const block = (pattern: RegExp) => pattern.exec(tokensCss)?.[1] ?? "";
  const light = block(/:root,\s*\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/);
  const dark = block(/\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/);
  const rootOnly = block(/(?:^|\n):root\s*\{([\s\S]*?)\n\}/);
  const value = (css: string, token: string) =>
    new RegExp(`${token.replace(/[-]/g, "\\-")}:\\s*([^;]+);`).exec(css)?.[1]?.trim();
  return (token) =>
    (theme === "dark" ? value(dark, token) : undefined) ?? value(light, token) ?? value(rootOnly, token) ?? "";
}

describe("parseColor", () => {
  test("reads hex (with and without alpha) and rgb()", () => {
    expect(parseColor("#3a55d9")).toEqual({ r: 0x3a, g: 0x55, b: 0xd9 });
    expect(parseColor(" #24211d1f ")).toEqual({ r: 0x24, g: 0x21, b: 0x1d });
    expect(parseColor("#fff")).toEqual({ r: 255, g: 255, b: 255 });
    expect(parseColor("rgb(1, 2, 3)")).toEqual({ r: 1, g: 2, b: 3 });
    expect(parseColor("rgba(1 2 3 / 50%)")).toEqual({ r: 1, g: 2, b: 3 });
    expect(parseColor("var(--x)")).toBeUndefined();
    expect(parseColor("")).toBeUndefined();
  });
});

describe("terminal theme from the tokens", () => {
  test("every token the terminal reads exists, in both themes", () => {
    for (const theme of ["light", "dark"] as const) {
      const read = tokensOf(theme);
      for (const token of [...ANSI_TOKENS, ...Object.values(TERMINAL_TOKENS)]) {
        expect({ theme, token, ok: parseColor(read(token)) !== undefined }).toEqual({ theme, token, ok: true });
      }
      expect(read(TERMINAL_FONT_TOKEN)).toContain("Geist Mono");
    }
  });

  test("light and dark map background, text, cursor and selection from the tokens", () => {
    const light = terminalThemeFromTokens(tokensOf("light"));
    const dark = terminalThemeFromTokens(tokensOf("dark"));
    expect(light.background).toEqual({ r: 0xf1, g: 0xed, b: 0xe7 }); // --color-code-bg
    expect(light.foreground).toEqual({ r: 0x24, g: 0x21, b: 0x1d }); // --color-text
    expect(dark.background).toEqual({ r: 0x21, g: 0x1e, b: 0x1b });
    expect(dark.foreground).toEqual({ r: 0xee, g: 0xea, b: 0xe4 });
    expect(light.cursor).toEqual({ r: 0x3a, g: 0x55, b: 0xd9 }); // --color-primary
    expect(light.selectionBackground).toBe(`rgba(58, 85, 217, ${SELECTION_ALPHA})`);
  });

  test("16 ANSI colors; red follows the theme, black stays dark and white stays light", () => {
    const light = terminalThemeFromTokens(tokensOf("light"));
    const dark = terminalThemeFromTokens(tokensOf("dark"));
    expect(light.palette).toHaveLength(16);
    expect(light.palette[1]).toEqual(parseColor(tokensOf("light")("--color-danger-text")));
    expect(dark.palette[1]).toEqual(parseColor(tokensOf("dark")("--color-danger-text")));
    expect(light.palette[1]).not.toEqual(dark.palette[1]);
    const luminance = (color: { r: number; g: number; b: number } | undefined) =>
      color === undefined ? Number.NaN : (color.r + color.g + color.b) / 3;
    for (const theme of [light, dark]) {
      expect(luminance(theme.palette[0])).toBeLessThan(64);
      expect(luminance(theme.palette[7])).toBeGreaterThan(180);
      expect(luminance(theme.palette[15])).toBeGreaterThan(200);
    }
  });

  test("missing tokens fall back instead of breaking the terminal", () => {
    const theme = terminalThemeFromTokens(() => "");
    expect(theme.background).toEqual({ r: 255, g: 255, b: 255 });
    expect(theme.foreground).toEqual({ r: 0, g: 0, b: 0 });
    expect(theme.palette.every((color) => color.r === 0)).toBe(true);
  });
});
