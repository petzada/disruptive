/**
 * Sincroniza a versão do app com a tag de release (`vX.Y.Z`).
 *
 * Uso: `bun scripts/release-version.ts v0.0.1` (sem argumento, lê `GITHUB_REF_NAME`).
 * Grava a versão em `apps/desktop/src-tauri/tauri.conf.json` e `apps/desktop/package.json`
 * e, no GitHub Actions, expõe `version` em `GITHUB_OUTPUT`.
 *
 * O instalador `.msi` (WiX) só aceita `MAJOR.MINOR.PATCH` com MAJOR e MINOR até 255 e PATCH
 * até 65535, e um pré-release só numérico. Por isso a tag é validada aqui, antes do build.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
export const VERSION_FILES = ["apps/desktop/src-tauri/tauri.conf.json", "apps/desktop/package.json"] as const;

const TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(0|[1-9]\d*))?$/;

/** Converte `vX.Y.Z` (ou `vX.Y.Z-N`) na versão do app, ou lança um erro explicando o formato. */
export function versionFromTag(tag: string): string {
  const match = TAG.exec(tag.trim());
  if (!match) {
    throw new Error(`tag inválida: "${tag}". Use vMAJOR.MINOR.PATCH (ex.: v0.0.1), com pré-release só numérico.`);
  }
  const [, major, minor, patch, pre] = match;
  if (Number(major) > 255 || Number(minor) > 255) {
    throw new Error(`tag inválida: "${tag}". O .msi aceita MAJOR e MINOR até 255.`);
  }
  if (Number(patch) > 65535 || (pre !== undefined && Number(pre) > 65535)) {
    throw new Error(`tag inválida: "${tag}". O .msi aceita PATCH e pré-release até 65535.`);
  }
  return pre === undefined ? `${major}.${minor}.${patch}` : `${major}.${minor}.${patch}-${pre}`;
}

/** Troca o primeiro `"version": "..."` de um JSON, sem reformatar o resto do arquivo. */
export function replaceJsonVersion(source: string, version: string): string {
  const pattern = /("version"\s*:\s*)"[^"]*"/;
  if (!pattern.test(source)) {
    throw new Error('campo "version" não encontrado');
  }
  return source.replace(pattern, `$1"${version}"`);
}

function main(): void {
  const tag = process.argv[2] ?? process.env.GITHUB_REF_NAME;
  if (!tag) {
    throw new Error("informe a tag (ex.: bun scripts/release-version.ts v0.0.1) ou defina GITHUB_REF_NAME");
  }
  const version = versionFromTag(tag);
  for (const file of VERSION_FILES) {
    const path = join(ROOT, file);
    writeFileSync(path, replaceJsonVersion(readFileSync(path, "utf8"), version));
    console.log(`${file}: ${version}`);
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`);
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(`release-version: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
