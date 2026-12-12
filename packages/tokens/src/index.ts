/** Design tokens do disruptive: nomes tipados das custom properties e helpers de tema. O CSS fica em `@disruptive/tokens/tokens.css`. */

export { getTheme, isTheme, setTheme, THEME_ATTRIBUTE, type Theme, type ThemeTarget, themes } from "./theme.ts";
export { cssVar, type TokenGroup, type TokenName, tokenNames, tokens } from "./tokens.ts";
