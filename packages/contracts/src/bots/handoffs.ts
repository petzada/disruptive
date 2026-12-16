/**
 * Contratos HTTP de passar caso ADE → bot no bots-server (spec M3-02, issue #238,
 * `docs/contracts/bots-rpc.md` § Passar caso e Abrir na ADE).
 */
import * as Schema from "effect/Schema";
import { HANDOFF_MAX_FILE_BYTES, HANDOFF_MAX_FILES, HANDOFF_MAX_TOTAL_BYTES } from "../groups/handoff.ts";

export const HANDOFFS_PATH = "/api/v1/handoffs";

export const HANDOFF_OBJECTIVE_MAX_LENGTH = 4_000;
export const HANDOFF_SECTION_MAX_LENGTH = 8_000;
export const HANDOFF_SOURCE_THREAD_ID_MAX_LENGTH = 200;
export const HANDOFF_BRANCH_MAX_LENGTH = 200;
export const HANDOFF_PATH_MAX_LENGTH = 512;

const utf8Encoder = new TextEncoder();

export function handoffUtf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

const repoPattern = /^(?!.*[.][.])(?![.]\/)(?!.*\/[.]$)(?!.*[.]git$)[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
const repoInputPattern = new RegExp(repoPattern.source, "i");
const commitShaPattern = /^[0-9a-f]{40}$/i;
const sha256Pattern = /^[0-9a-f]{64}$/i;
const controlCharPattern = /\p{Cc}/u;

/** Valida que `path` é relativo à raiz do repositório e não aponta para segredos ou `.git`. */
export function isSafeHandoffFilePath(path: string): boolean {
  if (path.length < 1 || path.length > HANDOFF_PATH_MAX_LENGTH) return false;
  if (controlCharPattern.test(path)) return false;
  if (path.includes("\\") || path.startsWith("/") || path.endsWith("/") || path.includes("//")) return false;
  if (/^[a-zA-Z]:/.test(path)) return false;

  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") return false;
    if (segment.toLowerCase() === ".git") return false;
  }

  const base = (segments.at(-1) ?? "").toLowerCase();
  if (base === "") return false;
  if (base.startsWith(".env")) return false;
  if (base.endsWith(".pem") || base.endsWith(".key")) return false;
  if (
    base.startsWith("id_ed25519") ||
    base.startsWith("id_rsa") ||
    base.startsWith("id_ecdsa") ||
    base.startsWith("id_dsa")
  ) {
    return false;
  }
  return true;
}

function isSafeSourceThreadId(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > HANDOFF_SOURCE_THREAD_ID_MAX_LENGTH) return false;
  if (controlCharPattern.test(value)) return false;
  if (value.includes("\\") || value.startsWith("/") || /^[a-zA-Z]:/.test(value)) return false;
  return true;
}

function isSafeBranchName(value: string): boolean {
  if (value.length < 1 || value.length > HANDOFF_BRANCH_MAX_LENGTH) return false;
  if (value.startsWith("-") || value.startsWith("/") || value.endsWith("/")) return false;
  if (value.includes("..") || value.includes("//") || value.includes("@{")) return false;
  if (controlCharPattern.test(value) || /\s/.test(value)) return false;
  if (/[~^:?*[\\]/.test(value) || value.endsWith(".lock")) return false;
  return true;
}

export const CaseHandoffSummary = Schema.Struct({
  objective: Schema.String.check(
    Schema.makeFilter((v) => {
      const trimmed = v.trim();
      return trimmed.length >= 1 && trimmed.length <= HANDOFF_OBJECTIVE_MAX_LENGTH;
    }),
  ),
  done: Schema.String.check(Schema.isMaxLength(HANDOFF_SECTION_MAX_LENGTH)),
  remaining: Schema.String.check(Schema.isMaxLength(HANDOFF_SECTION_MAX_LENGTH)),
  notes: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(HANDOFF_SECTION_MAX_LENGTH))),
});
export type CaseHandoffSummary = typeof CaseHandoffSummary.Type;

export const CaseHandoffFileKind = Schema.Literals(["repo_ref", "snippet"]);
export type CaseHandoffFileKind = typeof CaseHandoffFileKind.Type;

export const CaseHandoffFileInput = Schema.Struct({
  path: Schema.String.check(Schema.makeFilter(isSafeHandoffFilePath)),
  kind: CaseHandoffFileKind,
  excerpt: Schema.optionalKey(Schema.String),
  sha256: Schema.optionalKey(Schema.String.check(Schema.isPattern(sha256Pattern))),
}).check(
  Schema.makeFilter((file) => {
    if (file.kind === "repo_ref") return file.excerpt === undefined;
    if (file.excerpt === undefined) return false;
    if (file.excerpt.includes("\0")) return false;
    return handoffUtf8ByteLength(file.excerpt) <= HANDOFF_MAX_FILE_BYTES;
  }),
);
export type CaseHandoffFileInput = typeof CaseHandoffFileInput.Type;

export const CaseHandoffCreateRequest = Schema.Struct({
  botId: Schema.String.check(Schema.isUUID()),
  projectId: Schema.String.check(Schema.isUUID()),
  sourceThreadId: Schema.String.check(Schema.makeFilter(isSafeSourceThreadId)),
  clientMessageId: Schema.String.check(Schema.isUUID()),
  repo: Schema.optionalKey(Schema.String.check(Schema.isPattern(repoInputPattern))),
  branch: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isSafeBranchName))),
  commitSha: Schema.optionalKey(Schema.String.check(Schema.isPattern(commitShaPattern))),
  summary: CaseHandoffSummary,
  files: Schema.Array(CaseHandoffFileInput).check(
    Schema.makeFilter((files) => {
      if (files.length > HANDOFF_MAX_FILES) return false;
      const seen = new Set<string>();
      let totalExcerptBytes = 0;
      for (const file of files) {
        if (seen.has(file.path)) return false;
        seen.add(file.path);
        if (file.kind === "snippet" && file.excerpt !== undefined) {
          totalExcerptBytes += handoffUtf8ByteLength(file.excerpt);
          if (totalExcerptBytes > HANDOFF_MAX_TOTAL_BYTES) return false;
        }
      }
      return true;
    }),
  ),
});
export type CaseHandoffCreateRequest = typeof CaseHandoffCreateRequest.Type;

export const CaseHandoffWarning = Schema.Literals(["repo_not_in_project"]);
export type CaseHandoffWarning = typeof CaseHandoffWarning.Type;

export const CaseHandoffAccepted = Schema.Struct({
  handoffId: Schema.String.check(Schema.isUUID()),
  conversationId: Schema.String.check(Schema.isUUID()),
  messageId: Schema.String.check(Schema.isUUID()),
  runId: Schema.String.check(Schema.isUUID()),
  warnings: Schema.optionalKey(Schema.Array(CaseHandoffWarning)),
});
export type CaseHandoffAccepted = typeof CaseHandoffAccepted.Type;

export const CaseHandoffFile = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  path: Schema.String,
  kind: CaseHandoffFileKind,
  excerpt: Schema.optionalKey(Schema.String),
  sha256: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
});
export type CaseHandoffFile = typeof CaseHandoffFile.Type;

export const CaseHandoff = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  botId: Schema.String.check(Schema.isUUID()),
  projectId: Schema.String.check(Schema.isUUID()),
  conversationId: Schema.String.check(Schema.isUUID()),
  messageId: Schema.String.check(Schema.isUUID()),
  sourceThreadId: Schema.String,
  repo: Schema.optionalKey(Schema.String.check(Schema.isPattern(repoPattern))),
  branch: Schema.optionalKey(Schema.String),
  commitSha: Schema.optionalKey(Schema.String),
  summary: CaseHandoffSummary,
  files: Schema.Array(CaseHandoffFile),
  createdAt: Schema.String,
});
export type CaseHandoff = typeof CaseHandoff.Type;

const strict = { onExcessProperty: "error" } as const;
export const decodeCaseHandoffCreateRequest = Schema.decodeUnknownSync(CaseHandoffCreateRequest, strict);
export const decodeCaseHandoffAccepted = Schema.decodeUnknownSync(CaseHandoffAccepted);
export const decodeCaseHandoff = Schema.decodeUnknownSync(CaseHandoff);
