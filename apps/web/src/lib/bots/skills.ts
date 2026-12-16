/**
 * Skills dos bots no cliente (spec M4-08 [4.8.3], docs/contracts/bots-rpc.md §M4 · Skills): as rotas que o tile
 * Skills e a seção do bot usam, e as regras puras da tela (validação ao vivo do `SKILL.md`, motivos de recusa e
 * avisos de scripts).
 *
 * O conteúdo de uma skill é dado: a tela sempre o mostra como texto e nunca o executa. A validação daqui só ajuda a
 * escrever; quem decide é o servidor, e a recusa dele chega como `reason` (lista fechada `SkillRejectReason`), sem o
 * valor recusado.
 */
import {
  type BotSkill,
  decodeBotSkill,
  decodeBotSkillList,
  decodeBotSkillPutRequest,
  decodeSkill,
  decodeSkillCreateRequest,
  decodeSkillImportPreview,
  decodeSkillList,
  decodeSkillPatchRequest,
  decodeSkillSetCurrentRequest,
  decodeSkillVersionCreateRequest,
  decodeSkillVersionDetail,
  decodeSkillVersionList,
  decodeSkillVersionPublishRequest,
  SKILL_IMPORT_LIMITS,
  SKILL_LIMITS,
  SKILL_MAIN_FILE,
  SKILL_NAME_PATTERN,
  type Skill,
  type SkillFileInput,
  type SkillImportPreview,
  type SkillRejectReason,
  type SkillVersion,
  type SkillVersionDetail,
} from "@disruptive/contracts";
import type { BotsCommandError } from "@disruptive/desktop";

import type { BotsApiRequest } from "./native.ts";
import { vpsSearchTerm } from "./search.ts";

export type { BotSkill, Skill, SkillImportPreview, SkillRejectReason, SkillVersion, SkillVersionDetail };

type Call = <T>(request: BotsApiRequest, decode: (raw: unknown) => T) => Promise<T>;

/** Páginas seguidas, com guarda contra cursor repetido. */
async function allPages<T>(
  call: Call,
  path: string,
  decode: (raw: unknown) => { readonly items: readonly T[]; readonly nextCursor: string | null },
): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const suffix: string = cursor === null ? "" : `${path.includes("?") ? "&" : "?"}after=${cursor}`;
    const page = await call({ method: "GET", path: path + suffix }, decode);
    items.push(...page.items);
    cursor = page.nextCursor;
    // O cursor é base64url (o proxy recusa `%`): vai como veio.
    if (cursor !== null && (seen.has(cursor) || !/^[A-Za-z0-9_-]{1,256}$/.test(cursor))) throw new Error("cursor");
    if (cursor !== null) seen.add(cursor);
  } while (cursor !== null);
  return items;
}

/** `GET /skills` com a busca no alfabeto seguro do proxy (o mesmo da busca global). */
export function skillsPath(query: string, includeArchived: boolean): string {
  const params: string[] = [];
  const term = vpsSearchTerm(query).slice(0, SKILL_LIMITS.queryChars);
  if (term !== "") params.push(`query=${term}`);
  if (includeArchived) params.push("includeArchived=true");
  params.push("limit=100");
  return `/skills?${params.join("&")}`;
}

export interface SkillVersionInput {
  readonly content: string;
  readonly files?: readonly SkillFileInput[] | undefined;
  readonly note?: string | undefined;
}

export function skillApi(call: Call, key: () => string) {
  const id = (value: string) => encodeURIComponent(value);
  return {
    list: (query = "", includeArchived = false) => allPages(call, skillsPath(query, includeArchived), decodeSkillList),
    get: (skillId: string) => call({ method: "GET", path: `/skills/${id(skillId)}` }, decodeSkill),
    versions: (skillId: string) => allPages(call, `/skills/${id(skillId)}/versions?limit=100`, decodeSkillVersionList),
    version: (versionId: string) =>
      call({ method: "GET", path: `/skill-versions/${id(versionId)}` }, decodeSkillVersionDetail),
    create: (content: string, idempotencyKey = key()) =>
      call(
        { method: "POST", path: "/skills", body: decodeSkillCreateRequest({ content }), idempotencyKey },
        decodeSkill,
      ),
    addVersion: (skill: Skill, input: SkillVersionInput, idempotencyKey = key()) =>
      call(
        {
          method: "POST",
          path: `/skills/${id(skill.id)}/versions`,
          body: decodeSkillVersionCreateRequest({
            version: skill.version,
            content: input.content,
            ...(input.files !== undefined && input.files.length > 0 ? { files: input.files } : {}),
            ...(input.note !== undefined && input.note.trim() !== "" ? { note: input.note.trim() } : {}),
          }),
          idempotencyKey,
        },
        decodeSkill,
      ),
    setCurrent: (skill: Skill, versionId: string, idempotencyKey = key()) =>
      call(
        {
          method: "POST",
          path: `/skills/${id(skill.id)}/current`,
          body: decodeSkillSetCurrentRequest({ version: skill.version, versionId }),
          idempotencyKey,
        },
        decodeSkill,
      ),
    archive: (skill: Skill, archived: boolean, idempotencyKey = key()) =>
      call(
        {
          method: "PATCH",
          path: `/skills/${id(skill.id)}`,
          body: decodeSkillPatchRequest({ version: skill.version, archived }),
          idempotencyKey,
        },
        decodeSkill,
      ),
    importZip: (zip: Uint8Array, idempotencyKey = key()) =>
      call({ method: "POST", path: "/skills/import/zip", zip, idempotencyKey }, decodeSkillImportPreview),
    importGithub: (url: string, idempotencyKey = key()) =>
      call(
        { method: "POST", path: "/skills/import/github", body: { url: url.trim() }, idempotencyKey },
        decodeSkillImportPreview,
      ),
    publish: (preview: Pick<SkillImportPreview, "versionId" | "version">, idempotencyKey = key()) =>
      call(
        {
          method: "POST",
          path: `/skill-versions/${id(preview.versionId)}/publish`,
          body: decodeSkillVersionPublishRequest({ version: preview.version }),
          idempotencyKey,
        },
        decodeSkill,
      ),
    discard: (versionId: string, idempotencyKey = key()) =>
      call({ method: "POST", path: `/skill-versions/${id(versionId)}/discard`, idempotencyKey }, () => undefined),
    botSkills: (botId: string) => allPages(call, `/bots/${id(botId)}/skills?limit=100`, decodeBotSkillList),
    /** Liga, desliga ou fixa. `current` ausente cria a ligação (`version: 0`). `pinnedVersionId` ausente segue a atual. */
    putBotSkill: (
      botId: string,
      skillId: string,
      input: { readonly current?: BotSkill | undefined; readonly enabled: boolean; readonly pinnedVersionId?: string },
      idempotencyKey = key(),
    ) =>
      call(
        {
          method: "PUT",
          path: `/bots/${id(botId)}/skills/${id(skillId)}`,
          body: decodeBotSkillPutRequest({
            version: input.current?.version ?? 0,
            enabled: input.enabled,
            ...(input.pinnedVersionId === undefined ? {} : { pinnedVersionId: input.pinnedVersionId }),
          }),
          idempotencyKey,
        },
        decodeBotSkill,
      ),
    removeBotSkill: (botId: string, skillId: string, idempotencyKey = key()) =>
      call({ method: "DELETE", path: `/bots/${id(botId)}/skills/${id(skillId)}`, idempotencyKey }, () => undefined),
  };
}

export type SkillApi = ReturnType<typeof skillApi>;

// ── Validação ao vivo do `SKILL.md` ───────────────────────────────────────────────────────────────────────────

/** Motivos que a validação local acha (os mesmos códigos do servidor). */
export type SkillDraftIssue = Extract<
  SkillRejectReason,
  | "skill.no_frontmatter"
  | "skill.invalid_frontmatter"
  | "skill.invalid_name"
  | "skill.invalid_description"
  | "skill.empty_body"
  | "skill.body_too_long"
  | "skill.name_mismatch"
  | "skill.file_too_large"
>;

export interface SkillDraftCheck {
  /** `name` e `description` lidos do frontmatter (vazios quando não há). */
  readonly name: string;
  readonly description: string;
  /** Em ordem, sem repetição. Vazio: pode salvar. */
  readonly issues: readonly SkillDraftIssue[];
}

function unquote(value: string): string {
  const t = value.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))))
    return t.slice(1, -1);
  return t;
}

/** `chave: valor` de topo (com blocos `|`/`>`), como a leitura linha a linha do servidor. */
function frontmatterFields(yaml: string): Map<string, string> {
  const fields = new Map<string, string>();
  const lines = yaml.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i] ?? "");
    if (!kv) continue;
    const key = kv[1] as string;
    const value = kv[2] ?? "";
    if (value === "|" || value === ">" || value === "|-" || value === ">-") {
      const block: string[] = [];
      while (i + 1 < lines.length && /^(\s+|$)/.test(lines[i + 1] ?? "")) block.push((lines[++i] ?? "").trim());
      fields.set(key, value.startsWith(">") ? block.join(" ").trim() : block.join("\n").trim());
    } else fields.set(key, unquote(value));
  }
  return fields;
}

const encoder = new TextEncoder();

/**
 * Confere um `SKILL.md` enquanto a pessoa escreve. `expectedName`: numa skill que já existe, o `name` não muda
 * (o servidor recusa com `skill.name_mismatch`).
 */
export function checkSkillDraft(text: string, expectedName?: string): SkillDraftCheck {
  const issues: SkillDraftIssue[] = [];
  if (encoder.encode(text).byteLength > SKILL_LIMITS.fileBytes) issues.push("skill.file_too_large");
  const src = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/.exec(src);
  if (!match) return { name: "", description: "", issues: [...issues, "skill.no_frontmatter"] };
  const fields = frontmatterFields(match[1] ?? "");
  if (fields.size === 0) return { name: "", description: "", issues: [...issues, "skill.invalid_frontmatter"] };
  const name = (fields.get("name") ?? "").trim();
  const description = (fields.get("description") ?? "").trim();
  const body = (match[2] ?? "").trim();
  if (!SKILL_NAME_PATTERN.test(name)) issues.push("skill.invalid_name");
  else if (expectedName !== undefined && name !== expectedName) issues.push("skill.name_mismatch");
  if (description === "" || [...description].length > SKILL_LIMITS.descriptionChars || description.includes("\0"))
    issues.push("skill.invalid_description");
  if (body === "") issues.push("skill.empty_body");
  else if ([...body].length > SKILL_LIMITS.bodyChars || body.includes("\0")) issues.push("skill.body_too_long");
  return { name, description, issues };
}

/** Todos os motivos que a tela sabe explicar (`skills.reason.*`). */
export const SKILL_REASONS = [
  "skill.no_frontmatter",
  "skill.invalid_frontmatter",
  "skill.invalid_name",
  "skill.invalid_description",
  "skill.empty_body",
  "skill.body_too_long",
  "skill.name_mismatch",
  "skill.too_many_files",
  "skill.too_large",
  "skill.file_too_large",
  "skill.invalid_path",
  "skill.hidden_path",
  "skill.duplicate_path",
  "skill.not_utf8",
  "skill.binary_not_allowed",
  "skill.zip_too_large",
  "skill.invalid_zip",
  "skill.symlink",
  "skill.compression_ratio",
  "skill.no_skill_md",
  "skill.github_invalid_url",
  "skill.github_not_found",
  "skill.github_too_large",
  "skill.github_unavailable",
] as const satisfies readonly SkillRejectReason[];

export type KnownSkillReason = (typeof SKILL_REASONS)[number];

/** O sufixo da chave `skills.reason.<x>`; um motivo desconhecido cai em `unknown` (nunca mostra o texto cru). */
export function reasonSlug(reason: string | undefined): string {
  if (reason !== undefined && (SKILL_REASONS as readonly string[]).includes(reason)) return reason.slice(6);
  return "unknown";
}

// ── Erros, importação e arquivos ──────────────────────────────────────────────────────────────────────────────

/** O que a tela faz com uma falha: motivo de pacote, conflito de versão (recarrega), offline ou genérica. */
export type SkillFailure =
  | { readonly kind: "reason"; readonly reason: string }
  | { readonly kind: "conflict" }
  | { readonly kind: "notFound" }
  | { readonly kind: "offline" }
  | { readonly kind: "failed" };

export function skillFailure(cause: unknown): SkillFailure {
  const error = (typeof cause === "object" && cause !== null ? cause : {}) as Partial<BotsCommandError>;
  if (typeof error.reason === "string") return { kind: "reason", reason: error.reason };
  switch (error.code) {
    case "conflict":
      return { kind: "conflict" };
    case "not_found":
      return { kind: "notFound" };
    case "network":
    case "not_paired":
      return { kind: "offline" };
    default:
      return { kind: "failed" };
  }
}

/** `https://github.com/<owner>/<repo>[/tree/<ref>[/<caminho>]]`, como o servidor aceita. Só para avisar cedo. */
export function looksLikeGithubUrl(value: string): boolean {
  const url = value.trim();
  if (url.length === 0 || url.length > SKILL_IMPORT_LIMITS.urlChars) return false;
  return /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\/tree\/[^/\s?#]+(\/[^\s?#]+)*)?\/?$/.test(url);
}

/** Um zip que dá para mandar: nome `.zip` (ou tipo zip) e até 10 MB. */
export function zipProblem(file: { readonly name: string; readonly size: number; readonly type: string }) {
  if (!/\.zip$/i.test(file.name) && !/zip/.test(file.type)) return "skill.invalid_zip" as const;
  if (file.size > SKILL_IMPORT_LIMITS.zipBytes) return "skill.zip_too_large" as const;
  if (file.size === 0) return "skill.invalid_zip" as const;
  return undefined;
}

/** Extensões de arquivos que seriam executáveis fora daqui. Na skill ficam guardados como texto e nunca rodam. */
const SCRIPT_EXTENSIONS = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "psm1",
  "bat",
  "cmd",
  "py",
  "js",
  "mjs",
  "cjs",
  "ts",
  "rb",
  "pl",
  "php",
  "lua",
  "go",
  "rs",
  "exe",
  "dll",
  "jar",
]);

export function isScriptPath(path: string): boolean {
  const name = path.split("/").at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 && SCRIPT_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

/** Os arquivos de apoio de texto de uma versão, para a próxima versão do editor (o `SKILL.md` vai à parte). */
export function carriedFiles(detail: SkillVersionDetail | undefined): {
  readonly files: SkillFileInput[];
  readonly dropped: string[];
} {
  const files: SkillFileInput[] = [];
  const dropped: string[] = [];
  for (const file of detail?.files ?? []) {
    if (file.path === SKILL_MAIN_FILE) continue;
    if (file.text === undefined) dropped.push(file.path);
    else files.push({ path: file.path, content: file.text });
  }
  return { files, dropped };
}

/** Tamanho legível (B, KB, MB) no idioma da tela. */
export function formatBytes(bytes: number, locale: string): string {
  const format = (value: number, unit: string) =>
    `${new Intl.NumberFormat(locale, { maximumFractionDigits: value < 10 ? 1 : 0 }).format(value)} ${unit}`;
  if (bytes < 1024) return format(bytes, "B");
  if (bytes < 1024 * 1024) return format(bytes / 1024, "KB");
  return format(bytes / (1024 * 1024), "MB");
}
