/**
 * Script e estilo da página web da VPS (#160). Na imagem vêm prontos em `dist/web` (gerados por
 * `scripts/build.ts`); em desenvolvimento e nos testes são montados a partir do código-fonte.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface WebAssets {
  readonly script: string;
  readonly style: string;
}

const SOURCE_DIR = import.meta.dir;
const TOKENS_CSS = join(SOURCE_DIR, "../../../../packages/tokens/tokens.css");

/** Monta `app.js` (alvo navegador, sem rede nem dependência externa em tempo de execução) e `app.css`. */
export async function buildWebAssets(): Promise<WebAssets> {
  const result = await Bun.build({
    entrypoints: [join(SOURCE_DIR, "client.ts")],
    target: "browser",
    format: "iife",
    minify: true,
  });
  const output = result.outputs[0];
  if (!result.success || output === undefined) throw new Error("falha ao montar o script da página web");
  const script = await output.text();
  // Só os tokens do design system e o estilo da página; nada de fontes ou ícones de rede.
  const style = `${readFileSync(TOKENS_CSS, "utf8")}\n${readFileSync(join(SOURCE_DIR, "page.css"), "utf8")}`;
  return { script, style };
}

/** Lê os arquivos prontos ao lado do `main.js` empacotado; sem eles, monta do código-fonte. */
export async function loadWebAssets(dir: string = join(import.meta.dir, "web")): Promise<WebAssets> {
  const script = join(dir, "app.js");
  const style = join(dir, "app.css");
  if (existsSync(script) && existsSync(style)) {
    return { script: readFileSync(script, "utf8"), style: readFileSync(style, "utf8") };
  }
  return buildWebAssets();
}
