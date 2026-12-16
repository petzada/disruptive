/**
 * Leitura de um zip de skill em memória, sem gravar em disco (spec M4-08 §Regras de segurança 4; issue #305).
 *
 * Porte reduzido de `listZip`, `inflateZipEntry`, `crc32` e `zip` de agentes.chat (`packages/engine/src/zip.ts`,
 * desktop-v0.9.12, AGPL-3.0), com `node:zlib` do Bun, sem dependência nova:
 * - lê só o diretório central e confere cada limite ANTES de descompactar qualquer byte: até 200 arquivos, 1 MB por
 *   arquivo, 5 MB no total e razão de compressão até 100 por arquivo;
 * - cada arquivo é descompactado com `maxOutputLength` igual ao tamanho declarado, e o tamanho e o CRC-32 são
 *   conferidos depois: um zip que mente o tamanho não passa disso;
 * - recusa link simbólico, caminho absoluto, `..`, barra invertida, nome oculto, duplicata, zip64, criptografia e
 *   métodos que não sejam `stored` (0) ou `deflate` (8);
 * - o `SKILL.md` precisa estar na raiz ou numa pasta única no topo (o zip de uma pasta).
 *
 * Os metadados do macOS (`__MACOSX/` e `.DS_Store`) são ignorados sem descompactar: não são conteúdo da skill.
 */
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { SKILL_IMPORT_LIMITS, SKILL_LIMITS, SKILL_MAIN_FILE } from "../../../../packages/contracts/src/bots/skills.ts";
import {
  buildSkillPackage,
  checkSkillPath,
  type RawSkillFile,
  type SkillPackage,
  SkillValidationError,
} from "./parse.ts";

/** Entradas no diretório central (arquivos e pastas). Folga sobre os 200 arquivos para pastas e metadados ignorados. */
const MAX_ENTRIES = 1000;
/** Abaixo disso a razão de compressão não é conferida: a saída já é limitada ao tamanho declarado. */
const RATIO_MIN_BYTES = 1024;

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

/** Um arquivo como o diretório central o descreve: onde estão os bytes e o tamanho declarado, nada descompactado. */
export interface ZipListing {
  readonly path: string;
  readonly size: number;
  readonly compressed: number;
  readonly crc: number;
  readonly method: number;
  readonly flags: number;
  readonly local: number;
  readonly symlink: boolean;
  readonly directory: boolean;
}

const invalid = () => new SkillValidationError("skill.invalid_zip");
const names = new TextDecoder("utf-8", { fatal: true });

/** O diretório central inteiro. Sem zip64: um arquivo que precisaria dele é recusado, nunca lido em parte. */
export function listZip(buffer: Uint8Array): ZipListing[] {
  if (buffer.byteLength < 22) throw invalid();
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let eocd = -1;
  for (let i = buffer.byteLength - 22; i >= Math.max(0, buffer.byteLength - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw invalid();
  const disk = view.getUint16(eocd + 4, true);
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  // Zip em vários volumes ou zip64 (valores no máximo do campo): recusado.
  if (disk !== 0 || count === 0xffff || offset === 0xffffffff) throw invalid();
  if (eocd >= 20 && view.getUint32(eocd - 20, true) === 0x07064b50) throw invalid();
  if (count > MAX_ENTRIES) throw new SkillValidationError("skill.too_many_files");
  const files: ZipListing[] = [];
  for (let n = 0; n < count; n++) {
    if (offset + 46 > buffer.byteLength || view.getUint32(offset, true) !== 0x02014b50) throw invalid();
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    if (offset + 46 + nameLength > buffer.byteLength) throw invalid();
    let path: string;
    try {
      path = names.decode(buffer.subarray(offset + 46, offset + 46 + nameLength));
    } catch {
      throw new SkillValidationError("skill.invalid_path");
    }
    const size = view.getUint32(offset + 24, true);
    const compressed = view.getUint32(offset + 20, true);
    const local = view.getUint32(offset + 42, true);
    if (size === 0xffffffff || compressed === 0xffffffff || local === 0xffffffff) throw invalid();
    const mode = view.getUint32(offset + 38, true) >>> 16;
    files.push({
      path,
      size,
      compressed,
      crc: view.getUint32(offset + 16, true),
      method: view.getUint16(offset + 10, true),
      flags: view.getUint16(offset + 8, true),
      local,
      symlink: (mode & S_IFMT) === S_IFLNK,
      directory: path.endsWith("/"),
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of data) c = (CRC_TABLE[(c ^ byte) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Os bytes de um arquivo, descompactados até exatamente o tamanho declarado, com tamanho e CRC-32 conferidos. */
export function inflateZipEntry(buffer: Uint8Array, entry: ZipListing): Uint8Array {
  if (entry.flags & 0x1) throw invalid();
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (entry.local + 30 > buffer.byteLength || view.getUint32(entry.local, true) !== 0x04034b50) throw invalid();
  const start = entry.local + 30 + view.getUint16(entry.local + 26, true) + view.getUint16(entry.local + 28, true);
  if (start + entry.compressed > buffer.byteLength) throw invalid();
  const raw = buffer.subarray(start, start + entry.compressed);
  let data: Uint8Array;
  if (entry.method === 0) data = raw;
  else if (entry.method === 8) {
    if (entry.size === 0) data = new Uint8Array();
    else {
      try {
        data = new Uint8Array(inflateRawSync(raw, { maxOutputLength: entry.size }));
      } catch {
        // Passar do tamanho declarado (bomba) ou fluxo corrompido.
        throw invalid();
      }
    }
  } else throw invalid();
  if (data.byteLength !== entry.size || crc32(data) !== entry.crc) throw invalid();
  return data;
}

/** Metadados do macOS que acompanham zips feitos no Finder: ignorados, nunca descompactados. */
function osJunk(path: string): boolean {
  return path.startsWith("__MACOSX/") || path === ".DS_Store" || path.endsWith("/.DS_Store");
}

/**
 * A pasta raiz da skill num conjunto de caminhos: `""` quando o `SKILL.md` está na raiz, ou `pasta/` quando todos os
 * arquivos estão numa pasta única no topo que tem o `SKILL.md`. `SKILL.md` ausente ou mais fundo: `skill.no_skill_md`.
 */
export function skillRoot(paths: readonly string[]): string {
  if (paths.includes(SKILL_MAIN_FILE)) return "";
  const tops = new Set(paths.map((p) => (p.includes("/") ? `${p.slice(0, p.indexOf("/"))}/` : p)));
  const [top, ...more] = tops;
  if (top && more.length === 0 && top.endsWith("/") && paths.includes(`${top}${SKILL_MAIN_FILE}`)) return top;
  throw new SkillValidationError("skill.no_skill_md");
}

const hasControl = (text: string) => [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch === "\u007f");

/** Caminho como veio no zip, recusado se absoluto, com unidade, `..`, barra invertida ou caractere de controle. */
function checkZipPath(path: string): string {
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path) || path.includes("\\") || hasControl(path))
    throw new SkillValidationError("skill.invalid_path");
  const bare = path.endsWith("/") ? path.slice(0, -1) : path;
  if (bare.split("/").some((s) => s === ".." || s === "." || s === ""))
    throw new SkillValidationError("skill.invalid_path");
  return bare;
}

/**
 * Lê um zip de skill e devolve o pacote validado (`buildSkillPackage`). Toda recusa é um {@link SkillValidationError}
 * com o motivo; nada é gravado em disco e nada é executado.
 */
export function readSkillZip(buffer: Uint8Array): SkillPackage {
  if (buffer.byteLength > SKILL_IMPORT_LIMITS.zipBytes) throw new SkillValidationError("skill.zip_too_large");
  const listing = listZip(buffer);
  const files: { entry: ZipListing; path: string }[] = [];
  const seen = new Set<string>();
  for (const entry of listing) {
    const path = checkZipPath(entry.path);
    if (entry.symlink) throw new SkillValidationError("skill.symlink");
    if (entry.directory || osJunk(entry.path)) continue;
    if (seen.has(path)) throw new SkillValidationError("skill.duplicate_path");
    seen.add(path);
    files.push({ entry, path });
  }
  if (files.length > SKILL_LIMITS.maxFiles) throw new SkillValidationError("skill.too_many_files");
  let total = 0;
  for (const { entry } of files) {
    if (entry.size > SKILL_LIMITS.fileBytes) throw new SkillValidationError("skill.file_too_large");
    total += entry.size;
    if (total > SKILL_LIMITS.maxBytes) throw new SkillValidationError("skill.too_large");
    if (
      entry.size > RATIO_MIN_BYTES &&
      entry.size > SKILL_IMPORT_LIMITS.compressionRatio * Math.max(1, entry.compressed)
    )
      throw new SkillValidationError("skill.compression_ratio");
  }
  const root = skillRoot(files.map((f) => f.path));
  // Caminhos conferidos antes de descompactar: nome oculto e caractere fora do padrão recusam o pacote.
  const inside = files.map((f) => ({ ...f, path: f.path.slice(root.length) }));
  for (const f of inside) if (f.path !== SKILL_MAIN_FILE) checkSkillPath(f.path);
  let skillMd: Uint8Array | undefined;
  const others: RawSkillFile[] = [];
  for (const { entry, path } of inside) {
    const content = inflateZipEntry(buffer, entry);
    if (path === SKILL_MAIN_FILE) skillMd = content;
    else others.push({ path, content });
  }
  if (!skillMd) throw new SkillValidationError("skill.no_skill_md");
  return buildSkillPackage(skillMd, others);
}

// ── Escrita (usada nos testes e para montar zips de exemplo) ────────────────────────────────────────────────────

export interface ZipWriteEntry {
  readonly path: string;
  readonly data: Uint8Array | string;
  /** Modo Unix gravado nos atributos externos (ex.: `0o120777` para link simbólico). */
  readonly mode?: number;
  /** Guarda sem compressão. */
  readonly store?: boolean;
  /** Sobrescreve o tamanho declarado no diretório central (testes de zip que mente o tamanho). */
  readonly declaredSize?: number;
}

/** Um zip simples (nomes UTF-8, sem zip64). */
export function writeZip(entries: readonly ZipWriteEntry[]): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = enc.encode(entry.path);
    const raw = typeof entry.data === "string" ? enc.encode(entry.data) : entry.data;
    const stored = entry.store === true;
    const data = stored ? raw : new Uint8Array(deflateRawSync(raw));
    const method = stored ? 0 : 8;
    const crc = crc32(raw);
    const size = entry.declaredSize ?? raw.byteLength;
    const local = new Uint8Array(30 + name.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    local.set(data, 30 + name.length);
    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, entry.mode === undefined ? 20 : 0x0314, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(38, ((entry.mode ?? 0) << 16) >>> 0, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const size = centrals.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, size, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + size + 22);
  let at = 0;
  for (const part of [...locals, ...centrals, end]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
