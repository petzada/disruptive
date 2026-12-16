/**
 * Leitura e validação de um pacote de skill (spec M4-08 §Modelo de dados e §Regras de segurança; issue #304).
 *
 * Porte reduzido de `parseSkillMarkdown`, `validateSkill` e `classifyFile` de agentes.chat
 * (`packages/engine/src/skills.ts`, desktop-v0.9.12, AGPL-3.0): limites menores (`SKILL_LIMITS` do contrato), sem
 * biblioteca pública, sem atualização automática e sem execução de scripts.
 *
 * O conteúdo é sempre dado. Nada aqui interpreta o texto como instrução: o frontmatter é guardado inteiro e exibido, e
 * campos como `allowed-tools` ou `permissions` não chegam à política de ferramentas. Scripts (`.sh`, `.py`, `.js`…)
 * viram texto (`text/plain`) e nunca rodam.
 */
import { createHash } from "node:crypto";
import {
  SKILL_LIMITS,
  SKILL_MAIN_FILE,
  SKILL_NAME_PATTERN,
  SKILL_PATH_PATTERN,
  type SkillRejectReason,
} from "../../../../packages/contracts/src/bots/skills.ts";

export class SkillValidationError extends Error {
  override name = "SkillValidationError";
  constructor(readonly reason: SkillRejectReason) {
    super(reason);
  }
}

export interface ParsedSkillMarkdown {
  readonly name: string;
  readonly description: string;
  readonly body: string;
  /** Todos os campos do frontmatter, inclusive `name` e `description`. */
  readonly frontmatter: Record<string, unknown>;
}

export interface SkillPackageFile {
  readonly path: string;
  readonly mime: string;
  readonly content: Uint8Array;
  readonly sha256: Uint8Array;
}

export interface SkillPackage extends ParsedSkillMarkdown {
  /** Todos os arquivos da versão, com o `SKILL.md` primeiro e os demais em ordem de caminho. */
  readonly files: readonly SkillPackageFile[];
  /** SHA-256 do conjunto canônico de arquivos (ver {@link canonicalSha256}). */
  readonly sha256: Uint8Array;
  readonly fileCount: number;
  readonly totalBytes: number;
}

export interface RawSkillFile {
  readonly path: string;
  readonly content: Uint8Array;
}

/** Acima disso o frontmatter é recusado como YAML (aliases fazem poucas linhas valerem milhões de nós). */
const FRONTMATTER_MAX_NODES = 10_000;
/** Bytes do frontmatter guardado como JSON. */
const FRONTMATTER_MAX_JSON = 64 * 1024;

/** Extensões lidas como texto, com o tipo exibido. */
const TEXT_TYPES: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  yaml: "application/yaml",
  yml: "application/yaml",
  toml: "application/toml",
  xml: "application/xml",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  svg: "image/svg+xml",
};

/** Binários aceitos: imagens e PDF. Qualquer outro binário é recusado. */
const BINARY_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
};

const BINARY_MAGIC: Record<string, readonly number[][]> = {
  "image/png": [[0x89, 0x50, 0x4e, 0x47]],
  "image/jpeg": [[0xff, 0xd8, 0xff]],
  "image/gif": [[0x47, 0x49, 0x46, 0x38]],
  "image/webp": [[0x52, 0x49, 0x46, 0x46]],
  "application/pdf": [[0x25, 0x50, 0x44, 0x46]],
};

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

function unquote(value: string): string {
  const t = value.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))))
    return t.slice(1, -1);
  return t;
}

/** O frontmatter como YAML (mapas aninhados, blocos, listas); `null` quando não é YAML de objeto. */
function yamlFields(yaml: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(yaml);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  // Aliases viram o mesmo objeto (talvez cíclico): guardamos uma cópia simples, dentro do orçamento de nós.
  let nodes = 0;
  try {
    return JSON.parse(
      JSON.stringify(parsed, (_key, value) => {
        if (++nodes > FRONTMATTER_MAX_NODES) throw new Error("frontmatter too large");
        return value;
      }),
    ) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** `chave: valor` de topo, aspas, blocos `|`/`>` e listas `- item`, linha a linha. */
function lineFields(yaml: string): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const lines = yaml.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i] ?? "");
    if (!kv) continue;
    const key = kv[1] as string;
    const value = kv[2] ?? "";
    if (value === "|" || value === ">" || value === "|-" || value === ">-") {
      const block: string[] = [];
      while (i + 1 < lines.length && /^(\s+|$)/.test(lines[i + 1] ?? "")) block.push((lines[++i] ?? "").trim());
      fields[key] = value.startsWith(">") ? block.join(" ").trim() : block.join("\n").trim();
    } else if (value === "") {
      const items: string[] = [];
      while (i + 1 < lines.length && /^\s+-\s+/.test(lines[i + 1] ?? ""))
        items.push(unquote((lines[++i] ?? "").replace(/^\s+-\s+/, "")));
      fields[key] = items.length > 0 ? items : "";
    } else fields[key] = unquote(value);
  }
  return fields;
}

/**
 * Lê um `SKILL.md`: frontmatter YAML entre `---` e o corpo em Markdown. `name` (padrão de `SKILL_NAME_PATTERN`) e
 * `description` (1 a 1024 caracteres) são obrigatórios; o corpo não pode ser vazio. Os demais campos ficam no
 * frontmatter guardado, aninhados inclusive.
 */
export function parseSkillMarkdown(text: string): ParsedSkillMarkdown {
  const src = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/.exec(src);
  if (!match) throw new SkillValidationError("skill.no_frontmatter");
  const yaml = match[1] ?? "";
  const lines = lineFields(yaml);
  // Muitos `SKILL.md` publicados não são YAML válido (`description: Use quando: …`): valem as linhas.
  const frontmatter = yamlFields(yaml) ?? lines;
  if (Object.keys(frontmatter).length === 0) throw new SkillValidationError("skill.invalid_frontmatter");
  const json = JSON.stringify(frontmatter);
  // O `jsonb` do Postgres recusa `\u0000`.
  if (encoder.encode(json).byteLength > FRONTMATTER_MAX_JSON || json.includes("\\u0000"))
    throw new SkillValidationError("skill.invalid_frontmatter");
  // YAML lê `description: Yes` como booleano e `name: 1.0` como número: aí vale o texto como foi escrito.
  const written = (key: "name" | "description"): string => {
    const value = frontmatter[key];
    if (typeof value === "string") return value.trim();
    const line = lines[key];
    return typeof line === "string" ? line.trim() : "";
  };
  const parsed = { name: written("name"), description: written("description"), body: (match[2] ?? "").trim() };
  validateSkillFields(parsed);
  return { ...parsed, frontmatter };
}

export function validateSkillFields(skill: { name: string; description: string; body: string }): void {
  if (!SKILL_NAME_PATTERN.test(skill.name)) throw new SkillValidationError("skill.invalid_name");
  const description = skill.description.trim();
  if (description.length < 1 || [...description].length > SKILL_LIMITS.descriptionChars || description.includes("\0"))
    throw new SkillValidationError("skill.invalid_description");
  if (skill.body.length === 0) throw new SkillValidationError("skill.empty_body");
  if ([...skill.body].length > SKILL_LIMITS.bodyChars || skill.body.includes("\0"))
    throw new SkillValidationError("skill.body_too_long");
}

/**
 * Confere um caminho relativo de arquivo de skill. Recusa absoluto, `..`, barra invertida, segmento vazio, nome oculto
 * (`.git`, `.env`) e qualquer caractere fora do padrão do banco.
 */
export function checkSkillPath(path: string): string {
  if (path.length === 0 || path.length > SKILL_LIMITS.pathChars) throw new SkillValidationError("skill.invalid_path");
  const segments = path.split("/");
  if (segments.some((s) => s === "." || s === "..")) throw new SkillValidationError("skill.invalid_path");
  if (segments.some((s) => s.startsWith("."))) throw new SkillValidationError("skill.hidden_path");
  if (!SKILL_PATH_PATTERN.test(path)) throw new SkillValidationError("skill.invalid_path");
  return path;
}

/** Tipo de um arquivo pelo nome e conteúdo: texto UTF-8 (scripts incluídos, como texto), imagem ou PDF. */
export function classifySkillFile(path: string, content: Uint8Array): { mime: string; text: boolean } {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
  const binary = BINARY_TYPES[ext];
  if (binary) {
    const magic = BINARY_MAGIC[binary] ?? [];
    if (!magic.some((m) => m.every((byte, i) => content[i] === byte)))
      throw new SkillValidationError("skill.binary_not_allowed");
    return { mime: binary, text: false };
  }
  try {
    utf8.decode(content);
  } catch {
    // Texto precisa ser UTF-8; um binário que não é imagem nem PDF (executável, arquivo compactado) é recusado.
    throw new SkillValidationError(TEXT_TYPES[ext] ? "skill.not_utf8" : "skill.binary_not_allowed");
  }
  if (content.includes(0)) throw new SkillValidationError("skill.binary_not_allowed");
  return { mime: TEXT_TYPES[ext] ?? "text/plain", text: true };
}

export function sha256(data: Uint8Array | string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(data).digest());
}

/**
 * SHA-256 do conjunto canônico: arquivos em ordem de caminho (bytes UTF-8), cada um como `caminho NUL tamanho NUL`
 * seguido do conteúdo. O mesmo conjunto dá sempre o mesmo hash, venha do editor, de um zip ou do GitHub.
 */
export function canonicalSha256(files: readonly { path: string; content: Uint8Array }[]): Uint8Array {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${file.path}\0${file.content.byteLength}\0`);
    hash.update(file.content);
  }
  return new Uint8Array(hash.digest());
}

/**
 * Valida um pacote inteiro: o `SKILL.md` e os arquivos de apoio. Limites: {@link SKILL_LIMITS} (até 200 arquivos
 * contando o `SKILL.md`, 1 MB por arquivo e 5 MB no total), caminhos seguros e sem duplicata por caixa.
 */
export function buildSkillPackage(skillMd: Uint8Array, others: readonly RawSkillFile[] = []): SkillPackage {
  if (others.length + 1 > SKILL_LIMITS.maxFiles) throw new SkillValidationError("skill.too_many_files");
  if (skillMd.byteLength > SKILL_LIMITS.fileBytes) throw new SkillValidationError("skill.file_too_large");
  let text: string;
  try {
    text = utf8.decode(skillMd);
  } catch {
    throw new SkillValidationError("skill.not_utf8");
  }
  const parsed = parseSkillMarkdown(text);

  const seen = new Set<string>([SKILL_MAIN_FILE.toLowerCase()]);
  const files: SkillPackageFile[] = [
    { path: SKILL_MAIN_FILE, mime: "text/markdown", content: skillMd, sha256: sha256(skillMd) },
  ];
  let totalBytes = skillMd.byteLength;
  for (const file of [...others].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const path = checkSkillPath(file.path);
    const folded = path.toLowerCase();
    if (seen.has(folded)) throw new SkillValidationError("skill.duplicate_path");
    seen.add(folded);
    if (file.content.byteLength > SKILL_LIMITS.fileBytes) throw new SkillValidationError("skill.file_too_large");
    totalBytes += file.content.byteLength;
    if (totalBytes > SKILL_LIMITS.maxBytes) throw new SkillValidationError("skill.too_large");
    const { mime } = classifySkillFile(path, file.content);
    files.push({ path, mime, content: file.content, sha256: sha256(file.content) });
  }
  // Um arquivo não pode ser prefixo de pasta de outro (`a` e `a/b`): o conjunto não caberia numa pasta.
  const paths = new Set(files.map((f) => f.path.toLowerCase()));
  for (const f of files) {
    const parts = f.path.toLowerCase().split("/");
    for (let i = 1; i < parts.length; i++)
      if (paths.has(parts.slice(0, i).join("/"))) throw new SkillValidationError("skill.duplicate_path");
  }
  return { ...parsed, files, sha256: canonicalSha256(files), fileCount: files.length, totalBytes };
}

/** Pacote vindo do editor: o `SKILL.md` e arquivos de apoio em texto. */
export function buildEditorPackage(content: string, files: readonly { path: string; content: string }[] = []) {
  return buildSkillPackage(
    encoder.encode(content),
    files.map((f) => ({ path: f.path, content: encoder.encode(f.content) })),
  );
}
