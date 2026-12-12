/**
 * Gera `packages/tokens/src/tokens.ts` a partir de `packages/tokens/tokens.css`.
 *
 * Uso: `bun scripts/gen-tokens.ts` (ou `bun run --filter @disruptive/tokens gen`).
 * O teste do pacote gera em memória e compara com o arquivo salvo, para pegar tokens.ts desatualizado.
 */

export const TOKENS_CSS_PATH = new URL("../packages/tokens/tokens.css", import.meta.url);
export const TOKENS_TS_PATH = new URL("../packages/tokens/src/tokens.ts", import.meta.url);

/** Uma regra do CSS com as custom properties que ela declara, na ordem. */
export interface CssRule {
  /** Seletor da regra, sem espaços extras (ex.: `:root, [data-theme="light"]`). */
  readonly selector: string;
  /** At-rules que envolvem a regra (ex.: `@media (prefers-reduced-motion: reduce)`). */
  readonly atRules: readonly string[];
  /** Nomes das custom properties declaradas (com `--`). */
  readonly vars: readonly string[];
}

const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Lê as regras de um CSS simples (sem strings com chaves), guardando as custom properties de cada uma. */
export function parseCssRules(css: string): CssRule[] {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: CssRule[] = [];
  const stack: string[] = [];
  let buffer = "";
  for (const char of source) {
    if (char === "{") {
      stack.push(collapse(buffer));
      buffer = "";
    } else if (char === "}") {
      const header = stack.pop() ?? "";
      if (!header.startsWith("@")) {
        const vars = [...buffer.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1] as string);
        rules.push({ selector: header, atRules: stack.filter((h) => h.startsWith("@")), vars });
      }
      buffer = "";
    } else if (char === ";" && stack.length === 0) {
      // Fim de uma at-rule de topo sem bloco (ex.: @import); descarta.
      buffer = "";
    } else {
      buffer += char;
    }
  }
  return rules;
}

/** Todos os nomes de custom properties, sem repetição, na ordem em que aparecem. */
export function collectTokenNames(css: string): string[] {
  return [...new Set(parseCssRules(css).flatMap((rule) => rule.vars))];
}

const camel = (text: string): string => text.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** Agrupa pelo primeiro segmento do nome: `--color-text-muted` → grupo `color`, chave `textMuted`. */
export function groupTokenNames(names: readonly string[]): Map<string, Map<string, string>> {
  const groups = new Map<string, Map<string, string>>();
  for (const name of names) {
    const [head = "", ...rest] = name.slice(2).split("-");
    const group = camel(head);
    const key = rest.length === 0 ? "base" : camel(rest.join("-"));
    let entries = groups.get(group);
    if (!entries) {
      entries = new Map();
      groups.set(group, entries);
    }
    if (entries.has(key)) throw new Error(`gen-tokens: chave repetida ${group}.${key} (${name})`);
    entries.set(key, name);
  }
  return groups;
}

const propertyKey = (key: string): string => (/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key));

/** Gera o conteúdo de `tokens.ts` a partir do texto do `tokens.css`. */
export function generateTokensTs(css: string): string {
  const names = collectTokenNames(css);
  if (names.length === 0) throw new Error("gen-tokens: nenhuma custom property encontrada em tokens.css");
  const groups = groupTokenNames(names);

  const lines: string[] = [
    "// Arquivo gerado por scripts/gen-tokens.ts a partir de packages/tokens/tokens.css. Não edite à mão.",
    "",
    "/** Nomes das custom properties, agrupados por categoria (primeiro segmento do nome). */",
    "export const tokens = {",
  ];
  for (const [group, entries] of groups) {
    lines.push(`  ${propertyKey(group)}: {`);
    for (const [key, name] of entries) lines.push(`    ${propertyKey(key)}: "${name}",`);
    lines.push("  },");
  }
  lines.push(
    "} as const;",
    "",
    "/** Todos os nomes de custom properties definidos em tokens.css. */",
    "export const tokenNames = [",
    ...names.map((name) => `  "${name}",`),
    "] as const;",
    "",
    "/** Nome de uma custom property dos tokens (ex.: `--color-text`). */",
    "export type TokenName = (typeof tokenNames)[number];",
    "",
    "/** Categorias dos tokens (ex.: `color`, `space`). */",
    "export type TokenGroup = keyof typeof tokens;",
    "",
    '/** `cssVar("--color-text")` → `var(--color-text)`. */',
    `export function cssVar<N extends TokenName>(name: N): \`var(\${N})\` {`,
    `  return \`var(\${name})\`;`,
    "}",
    "",
  );
  return lines.join("\n");
}

if (import.meta.main) {
  const css = await Bun.file(TOKENS_CSS_PATH).text();
  await Bun.write(TOKENS_TS_PATH, generateTokensTs(css));
  console.log(`gen-tokens: ${collectTokenNames(css).length} tokens escritos em packages/tokens/src/tokens.ts`);
}
