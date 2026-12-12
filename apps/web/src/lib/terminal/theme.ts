/**
 * Terminal colors from the design tokens (`@disruptive/tokens`), for each theme. Pure logic: the
 * caller passes how to read a custom property (in the app, `getComputedStyle` of `<html>`), so the
 * terminal follows the light and dark themes without colors of its own.
 *
 * The 16 ANSI colors map to the semantic tokens (danger, success, warn, accent) and to the bot
 * colors for magenta and cyan; the bright variants use the stronger token of the same family.
 * Black and white are the dark screen and light text of the brand (`--char-screen`,
 * `--color-on-dark*`): dark and light in both themes, so `black on white` stays readable everywhere.
 */
import type { TokenName } from "@disruptive/tokens";

export interface TerminalColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

/** Same shape as `GhosttyTheme` (`terminal/ghostty/core.ts`), without importing the WASM adapter. */
export interface TerminalTheme {
  readonly foreground: TerminalColor;
  readonly background: TerminalColor;
  readonly cursor: TerminalColor;
  /** The 16 ANSI colors: black, red, green, yellow, blue, magenta, cyan, white, then the bright ones. */
  readonly palette: readonly TerminalColor[];
  /** CSS color of the selection highlight (translucent). */
  readonly selectionBackground: string;
}

/** Token of each ANSI color, in palette order (0–15). */
export const ANSI_TOKENS: readonly TokenName[] = [
  "--char-screen",
  "--color-danger-text",
  "--color-success-text",
  "--color-warn-text",
  "--color-accent-text",
  "--bot-magenta",
  "--bot-teal",
  "--color-on-dark-muted",
  "--color-text-placeholder",
  "--color-danger",
  "--color-success",
  "--color-warn",
  "--color-primary",
  "--bot-violet",
  "--bot-sky",
  "--color-on-dark",
];

export const TERMINAL_TOKENS = {
  background: "--color-code-bg",
  foreground: "--color-text",
  cursor: "--color-primary",
  /** Painted over the selected cells at `SELECTION_ALPHA` (the 10% `--color-tint-selected` is too faint on canvas). */
  selection: "--color-primary",
} as const satisfies Record<string, TokenName>;

/** Font of the terminal (DESIGN.md: Geist Mono in code and terminal). */
export const TERMINAL_FONT_TOKEN = "--font-mono" satisfies TokenName;

export const SELECTION_ALPHA = 0.3;

const FALLBACK: TerminalColor = { r: 0, g: 0, b: 0 };

/** Parses `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa` or `rgb()/rgba()`. Alpha is dropped. */
export function parseColor(value: string): TerminalColor | undefined {
  const text = value.trim();
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(text)?.[1];
  if (hex !== undefined) {
    const full = hex.length <= 4 ? [...hex].map((digit) => digit + digit).join("") : hex;
    return {
      r: Number.parseInt(full.slice(0, 2), 16),
      g: Number.parseInt(full.slice(2, 4), 16),
      b: Number.parseInt(full.slice(4, 6), 16),
    };
  }
  const rgb = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i.exec(text);
  if (rgb !== null) return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]) };
  return undefined;
}

export function cssRgba(color: TerminalColor, alpha: number): string {
  return `rgba(${color.r}, ${color.g}, ${color.b}, ${alpha})`;
}

/** The terminal theme for the tokens `read` returns (the current `data-theme`). */
export function terminalThemeFromTokens(read: (token: TokenName) => string): TerminalTheme {
  const color = (token: TokenName, fallback: TerminalColor = FALLBACK) => parseColor(read(token)) ?? fallback;
  const foreground = color(TERMINAL_TOKENS.foreground);
  const background = color(TERMINAL_TOKENS.background, { r: 255, g: 255, b: 255 });
  return {
    foreground,
    background,
    cursor: color(TERMINAL_TOKENS.cursor, foreground),
    palette: ANSI_TOKENS.map((token) => color(token, foreground)),
    selectionBackground: cssRgba(color(TERMINAL_TOKENS.selection, foreground), SELECTION_ALPHA),
  };
}

/** Reads the tokens from the computed style of `element` (the `<html>` that carries `data-theme`). */
export function readTokensFrom(element: Element): (token: TokenName) => string {
  const style = getComputedStyle(element);
  return (token) => style.getPropertyValue(token);
}
