/**
 * Safe file inspection and excerpt reading for `handoff.*` (spec m3/02 §Regras de segurança 1 e §Contrato):
 *
 * - Every path is strictly relative to the worktree/repository root (never absolute, never `..`, never `.git`).
 * - Refuses `.env*`, private keys (`*.pem`, `*.key`, `id_ed25519*`, `id_rsa*`, `id_ecdsa*`, `id_dsa*`).
 * - Refuses any symbolic link along the path (even if the target is inside the worktree) and anything outside
 *   the worktree (`InvalidPath`).
 * - Enforces hard limits: max 10 files, 32 KB per file, 128 KB total UTF-8 text.
 */
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

import {
  HANDOFF_MAX_FILE_BYTES,
  HANDOFF_MAX_FILES,
  HANDOFF_MAX_TOTAL_BYTES,
  type HandoffExcerpt,
  type HandoffSuggestedFile,
  InvalidPath,
  NotFound,
} from "@disruptive/contracts";

import { checkRelative, resolveInside } from "../files/paths.ts";

const BINARY_PROBE_BYTES = 8000;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

const isErrno = (error: unknown, ...codes: string[]) =>
  typeof error === "object" && error !== null && codes.includes((error as NodeJS.ErrnoException).code ?? "");

/** True when a normalized relative path matches a secret/forbidden pattern (spec m3/02 §Regras de segurança 1). */
export function isForbiddenHandoffPath(normalizedRelativePath: string): boolean {
  const segments = normalizedRelativePath.split("/");
  const base = (segments.at(-1) ?? "").toLowerCase();
  if (base === "") return true;
  if (segments.some((segment) => segment.toLowerCase() === ".git")) return true;
  if (base.startsWith(".env")) return true;
  if (base.endsWith(".pem") || base.endsWith(".key")) return true;
  if (
    base.startsWith("id_ed25519") ||
    base.startsWith("id_rsa") ||
    base.startsWith("id_ecdsa") ||
    base.startsWith("id_dsa")
  ) {
    return true;
  }
  return false;
}

export interface SafeHandoffFile {
  readonly relative: string;
  readonly absolute: string;
  readonly sizeBytes: number;
}

/**
 * Validates that `rawPath` is a safe, relative, non-secret, non-symlink regular file inside `root`.
 * Throws `InvalidPath` on security/path violations and `NotFound` when the file does not exist.
 */
export async function resolveSafeHandoffFile(root: string, rawPath: string): Promise<SafeHandoffFile> {
  const normalized = checkRelative(rawPath);
  if (isForbiddenHandoffPath(normalized)) {
    throw new InvalidPath({ path: rawPath });
  }
  const resolved = await resolveInside(root, normalized);
  const base = resolve(root);

  // Refuse any symbolic link along the path (including intermediate directories and the leaf file).
  const segments = normalized.split("/");
  let current = base;
  let leafSize = 0;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i] as string);
    let stats: Awaited<ReturnType<typeof lstat>>;
    try {
      stats = await lstat(current);
    } catch (error) {
      if (isErrno(error, "ENOENT", "ENOTDIR")) throw new NotFound();
      if (isErrno(error, "ELOOP", "ENAMETOOLONG", "EINVAL")) throw new InvalidPath({ path: rawPath });
      throw error;
    }
    if (stats.isSymbolicLink()) {
      throw new InvalidPath({ path: rawPath });
    }
    if (i === segments.length - 1) {
      if (!stats.isFile()) {
        throw new InvalidPath({ path: rawPath });
      }
      leafSize = stats.size;
    }
  }

  return {
    relative: resolved.relative,
    absolute: resolved.absolute,
    sizeBytes: leafSize,
  };
}

/** Reads and validates up to 10 UTF-8 text excerpts (<= 32 KB each, <= 128 KB total). */
export async function readSafeExcerpts(
  root: string,
  paths: ReadonlyArray<string>,
): Promise<ReadonlyArray<HandoffExcerpt>> {
  if (paths.length > HANDOFF_MAX_FILES) {
    throw new InvalidPath({ path: paths[HANDOFF_MAX_FILES] ?? "" });
  }

  const seen = new Set<string>();
  const files: Array<HandoffExcerpt> = [];
  let totalBytes = 0;

  for (const rawPath of paths) {
    const safe = await resolveSafeHandoffFile(root, rawPath);
    if (seen.has(safe.relative)) continue;
    seen.add(safe.relative);

    if (safe.sizeBytes > HANDOFF_MAX_FILE_BYTES) {
      throw new InvalidPath({ path: rawPath });
    }

    let bytes: Buffer;
    try {
      bytes = await readFile(safe.absolute);
    } catch (error) {
      if (isErrno(error, "ENOENT", "ENOTDIR")) throw new NotFound();
      if (isErrno(error, "EISDIR", "ELOOP", "ENAMETOOLONG", "EINVAL")) throw new InvalidPath({ path: rawPath });
      throw error;
    }

    if (bytes.byteLength > HANDOFF_MAX_FILE_BYTES) {
      throw new InvalidPath({ path: rawPath });
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > HANDOFF_MAX_TOTAL_BYTES) {
      throw new InvalidPath({ path: rawPath });
    }

    // Refuse binary or invalid UTF-8 files: excerpts are UTF-8 text snippets.
    if (bytes.subarray(0, Math.min(bytes.byteLength, BINARY_PROBE_BYTES)).includes(0)) {
      throw new InvalidPath({ path: rawPath });
    }
    let excerpt: string;
    try {
      excerpt = utf8Decoder.decode(bytes);
    } catch {
      throw new InvalidPath({ path: rawPath });
    }

    const sha256 = createHash("sha256").update(bytes).digest("hex");
    files.push({
      path: safe.relative,
      excerpt,
      sha256,
    });
  }

  return files;
}

/**
 * Converts a candidate path (which may be absolute inside `root`, e.g. from a tool call) into a
 * relative candidate. Returns `null` if it points outside `root`.
 */
export function toRelativeCandidate(root: string, candidate: string): string | null {
  const trimmed = candidate.trim();
  if (trimmed === "" || trimmed.includes("\0")) return null;
  const slashed = trimmed.replaceAll("\\", "/");
  if (isAbsolute(trimmed) || slashed.startsWith("/") || /^[a-zA-Z]:/.test(slashed)) {
    const rel = relative(resolve(root), resolve(trimmed));
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
    return rel.replaceAll("\\", "/");
  }
  return trimmed;
}

/**
 * Filters candidate paths for `handoff.prepare`: keeps only safe, existing, non-secret, non-symlink
 * files inside `root`, and marks up to 10 files (<= 32 KB each, <= 128 KB total) as selected.
 */
export async function inspectSuggestedFiles(
  root: string,
  candidates: ReadonlyArray<string>,
): Promise<ReadonlyArray<HandoffSuggestedFile>> {
  const seen = new Set<string>();
  const suggested: Array<HandoffSuggestedFile> = [];
  let selectedCount = 0;
  let selectedBytes = 0;

  for (const candidate of candidates) {
    const rel = toRelativeCandidate(root, candidate);
    if (rel === null) continue;
    let safe: SafeHandoffFile;
    try {
      safe = await resolveSafeHandoffFile(root, rel);
    } catch {
      continue;
    }
    if (seen.has(safe.relative)) continue;
    seen.add(safe.relative);

    const fitsLimits =
      selectedCount < HANDOFF_MAX_FILES &&
      safe.sizeBytes <= HANDOFF_MAX_FILE_BYTES &&
      selectedBytes + safe.sizeBytes <= HANDOFF_MAX_TOTAL_BYTES;

    if (fitsLimits) {
      selectedCount += 1;
      selectedBytes += safe.sizeBytes;
    }

    suggested.push({
      path: safe.relative,
      selected: fitsLimits,
      sizeBytes: safe.sizeBytes,
    });
  }

  return suggested;
}
