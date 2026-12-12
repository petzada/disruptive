/** Temas do disruptive. O tema vale pelo atributo `data-theme` (como em `design/`). */
export const themes = ["light", "dark"] as const;

export type Theme = (typeof themes)[number];

export const THEME_ATTRIBUTE = "data-theme";

/** O mínimo de um elemento do DOM que o helper usa (sem depender da lib DOM nem de Solid). */
export interface ThemeTarget {
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
}

export function isTheme(value: unknown): value is Theme {
  return typeof value === "string" && (themes as readonly string[]).includes(value);
}

/** Aplica o tema no elemento (em geral `document.documentElement`). Troca na hora, sem recarregar. */
export function setTheme(el: ThemeTarget, theme: Theme): void {
  el.setAttribute(THEME_ATTRIBUTE, theme);
}

/** Lê o tema aplicado no elemento, ou `null` se não houver um válido. */
export function getTheme(el: ThemeTarget): Theme | null {
  const value = el.getAttribute(THEME_ATTRIBUTE);
  return isTheme(value) ? value : null;
}
