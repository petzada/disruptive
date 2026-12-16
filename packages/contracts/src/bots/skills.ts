/**
 * Skills dos bots (spec M4-08; docs/contracts/bots-rpc.md §M4 · Skills).
 *
 * Uma skill é um `SKILL.md` (frontmatter com `name` e `description`, corpo em Markdown) mais arquivos de apoio, com
 * versões imutáveis depois de publicadas. As skills são globais do bot: ligadas a ele, valem em todos os projetos em
 * que o vínculo está ativo. O conteúdo é dado de trabalho: nunca concede permissão nem é executado pelo servidor.
 */
import * as Schema from "effect/Schema";

/** Mesmo padrão do `CHECK` de `skill.name` (migração 0025). */
export const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** Mesmo padrão do `CHECK` de `skill_file.path`: relativo, sem `..`, sem barra invertida e sem nome oculto. */
export const SKILL_PATH_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;
/** Caminho do arquivo principal, sempre na raiz da versão. */
export const SKILL_MAIN_FILE = "SKILL.md";

/** Limites de uma versão (spec M4-08 §Modelo de dados e §Regras de segurança 4). */
export const SKILL_LIMITS = {
  /** Arquivos por versão, contando o `SKILL.md`. */
  maxFiles: 200,
  /** Bytes descompactados de todos os arquivos de uma versão. */
  maxBytes: 5 * 1024 * 1024,
  /** Bytes de um arquivo. */
  fileBytes: 1024 * 1024,
  /** Caracteres do corpo do `SKILL.md`, sem o frontmatter. */
  bodyChars: 200_000,
  /** Caracteres da descrição. */
  descriptionChars: 1024,
  /** Caracteres de um caminho. */
  pathChars: 255,
  /** Caracteres da nota de uma versão. */
  noteChars: 300,
  /** Caracteres da busca em `GET /skills?query=`. */
  queryChars: 120,
} as const;

/**
 * Motivos de recusa de um pacote de skill. Vão em `error.reason` junto de `invalid_input`, sem o valor rejeitado, para
 * a UI explicar o que corrigir.
 */
export const SkillRejectReason = Schema.Literals([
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
  // Importação (#305).
  "skill.zip_too_large",
  "skill.invalid_zip",
  "skill.symlink",
  "skill.compression_ratio",
  "skill.no_skill_md",
  "skill.github_invalid_url",
  "skill.github_not_found",
  "skill.github_too_large",
  "skill.github_unavailable",
]);
export type SkillRejectReason = typeof SkillRejectReason.Type;

const Uuid = Schema.String.check(Schema.isUUID());
const Version = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2147483647 }));
const noNullByte = (value: string) => !value.includes("\0");

export const SkillSourceKind = Schema.Literals(["editor", "zip", "github"]);
export type SkillSourceKind = typeof SkillSourceKind.Type;

export const SkillVersionState = Schema.Literals(["staged", "published", "discarded"]);
export type SkillVersionState = typeof SkillVersionState.Type;

export const SkillVersionRef = Schema.Struct({ id: Uuid, number: Schema.Int });
export type SkillVersionRef = typeof SkillVersionRef.Type;

export const Skill = Schema.Struct({
  id: Uuid,
  name: Schema.String,
  description: Schema.String,
  sourceKind: SkillSourceKind,
  sourceRef: Schema.optionalKey(Schema.String),
  /** Omitido só enquanto a skill não tem versão publicada (importação nova ainda em `staged`). */
  currentVersion: Schema.optionalKey(SkillVersionRef),
  archivedAt: Schema.optionalKey(Schema.String),
  version: Version,
  updatedAt: Schema.String,
});
export type Skill = typeof Skill.Type;

export const SkillList = Schema.Struct({ items: Schema.Array(Skill), nextCursor: Schema.NullOr(Schema.String) });
export type SkillList = typeof SkillList.Type;

export const SkillFileInfo = Schema.Struct({ path: Schema.String, mime: Schema.String, bytes: Schema.Int });
export type SkillFileInfo = typeof SkillFileInfo.Type;

export const SkillVersion = Schema.Struct({
  id: Uuid,
  skillId: Uuid,
  number: Schema.Int,
  state: SkillVersionState,
  files: Schema.Array(SkillFileInfo),
  note: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
});
export type SkillVersion = typeof SkillVersion.Type;

export const SkillVersionList = Schema.Struct({
  items: Schema.Array(SkillVersion),
  nextCursor: Schema.NullOr(Schema.String),
});
export type SkillVersionList = typeof SkillVersionList.Type;

/** Arquivo com conteúdo: `text` para arquivos de texto (scripts incluídos, sempre como texto); omitido em binários. */
export const SkillFileDetail = Schema.Struct({
  path: Schema.String,
  mime: Schema.String,
  bytes: Schema.Int,
  text: Schema.optionalKey(Schema.String),
});
export type SkillFileDetail = typeof SkillFileDetail.Type;

/** `GET /skill-versions/:id`: a versão com o `SKILL.md` inteiro, o frontmatter lido e os arquivos. */
export const SkillVersionDetail = Schema.Struct({
  id: Uuid,
  skillId: Uuid,
  number: Schema.Int,
  state: SkillVersionState,
  name: Schema.String,
  description: Schema.String,
  /** Todos os campos do frontmatter, guardados e exibidos. Campos como `allowed-tools` não mudam a política. */
  frontmatter: Schema.Record(Schema.String, Schema.Unknown),
  content: Schema.String,
  files: Schema.Array(SkillFileDetail),
  note: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
});
export type SkillVersionDetail = typeof SkillVersionDetail.Type;

const SkillContent = Schema.String.check(
  Schema.makeFilter((value) => noNullByte(value) && value.length >= 1 && value.length <= SKILL_LIMITS.fileBytes),
);
const SkillNote = Schema.String.check(
  Schema.makeFilter((value) => noNullByte(value) && value.trim().length >= 1 && value.length <= SKILL_LIMITS.noteChars),
);

/** Arquivo de apoio enviado pelo editor: texto UTF-8. Binários só entram por importação (#305). */
export const SkillFileInput = Schema.Struct({
  path: Schema.String.check(Schema.makeFilter((value) => value.length >= 1 && value.length <= 1024)),
  content: Schema.String.check(Schema.makeFilter((value) => value.length <= SKILL_LIMITS.fileBytes)),
});
export type SkillFileInput = typeof SkillFileInput.Type;

/** `POST /skills`: cria a skill pelo editor, com a versão 1 já publicada. */
export const SkillCreateRequest = Schema.Struct({ content: SkillContent });
export type SkillCreateRequest = typeof SkillCreateRequest.Type;

/** `PATCH /skills/:id`. */
export const SkillPatchRequest = Schema.Struct({ version: Version, archived: Schema.optionalKey(Schema.Boolean) });
export type SkillPatchRequest = typeof SkillPatchRequest.Type;

/** `POST /skills/:id/versions`: nova versão publicada pelo editor. O `name` do frontmatter não muda. */
export const SkillVersionCreateRequest = Schema.Struct({
  version: Version,
  content: SkillContent,
  files: Schema.optionalKey(Schema.Array(SkillFileInput).check(Schema.isMaxLength(SKILL_LIMITS.maxFiles - 1))),
  note: Schema.optionalKey(SkillNote),
});
export type SkillVersionCreateRequest = typeof SkillVersionCreateRequest.Type;

/** `POST /skills/:id/current`: volta (ou avança) para outra versão publicada. */
export const SkillSetCurrentRequest = Schema.Struct({ version: Version, versionId: Uuid });
export type SkillSetCurrentRequest = typeof SkillSetCurrentRequest.Type;

/** Skill ligada a um bot. `pinnedVersion` omitido: segue a versão atual. */
export const BotSkill = Schema.Struct({
  skillId: Uuid,
  name: Schema.String,
  description: Schema.String,
  enabled: Schema.Boolean,
  pinnedVersion: Schema.optionalKey(SkillVersionRef),
  currentVersion: Schema.optionalKey(SkillVersionRef),
  archivedAt: Schema.optionalKey(Schema.String),
  version: Version,
  addedAt: Schema.String,
});
export type BotSkill = typeof BotSkill.Type;

export const BotSkillList = Schema.Struct({ items: Schema.Array(BotSkill), nextCursor: Schema.NullOr(Schema.String) });
export type BotSkillList = typeof BotSkillList.Type;

/**
 * `PUT /bots/:id/skills/:skillId`: liga, desliga ou fixa a versão. Sem ligação, `version: 0` cria; cada `PUT` aceito
 * soma 1. `pinnedVersionId` omitido segue a versão atual.
 */
export const BotSkillPutRequest = Schema.Struct({
  version: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2147483647 })),
  enabled: Schema.Boolean,
  pinnedVersionId: Schema.optionalKey(Uuid),
});
export type BotSkillPutRequest = typeof BotSkillPutRequest.Type;

/** Limites da importação (spec M4-08 §Regras de segurança 4 e 5). */
export const SKILL_IMPORT_LIMITS = {
  /** Bytes do zip enviado em `POST /skills/import/zip`. */
  zipBytes: 10 * 1024 * 1024,
  /** Razão máxima entre o tamanho descompactado e o compactado de um arquivo do zip. */
  compressionRatio: 100,
  /** Caracteres do link em `POST /skills/import/github`. */
  urlChars: 1024,
} as const;

/** Tipos aceitos em `POST /skills/import/zip` (navegadores no Windows enviam `application/x-zip-compressed`). */
export const SKILL_ZIP_CONTENT_TYPES = ["application/zip", "application/x-zip-compressed"] as const;

/** `POST /skills/import/github`: `https://github.com/<owner>/<repo>` com `tree/<ref>/<caminho>` opcional. */
export const SkillGithubImportRequest = Schema.Struct({
  url: Schema.String.check(
    Schema.makeFilter(
      (value) => noNullByte(value) && value.length >= 1 && value.length <= SKILL_IMPORT_LIMITS.urlChars,
    ),
  ),
});
export type SkillGithubImportRequest = typeof SkillGithubImportRequest.Type;

/** Origem de uma versão importada. No GitHub, `ref` é `owner/repo@<sha>` mais `:<caminho>` quando não é a raiz. */
export const SkillImportSource = Schema.Struct({
  kind: Schema.Literals(["zip", "github"]),
  ref: Schema.optionalKey(Schema.String),
});
export type SkillImportSource = typeof SkillImportSource.Type;

/** Diferença por arquivo entre a versão importada e a atual da skill (mesmo caminho, outro SHA-256: `changed`). */
export const SkillVersionDiff = Schema.Struct({
  from: SkillVersionRef,
  added: Schema.Array(Schema.String),
  removed: Schema.Array(Schema.String),
  changed: Schema.Array(Schema.String),
  unchanged: Schema.Int,
});
export type SkillVersionDiff = typeof SkillVersionDiff.Type;

/**
 * Prévia de uma importação: a versão fica em `staged` até `POST /skill-versions/:id/publish`. `version` é a versão
 * otimista da skill, a enviar na publicação. `diffFromCurrent` só existe quando a skill já tem versão atual.
 */
export const SkillImportPreview = Schema.Struct({
  skillId: Uuid,
  versionId: Uuid,
  number: Schema.Int,
  version: Version,
  name: Schema.String,
  description: Schema.String,
  source: SkillImportSource,
  files: Schema.Array(SkillFileInfo),
  diffFromCurrent: Schema.optionalKey(SkillVersionDiff),
});
export type SkillImportPreview = typeof SkillImportPreview.Type;

/** `POST /skill-versions/:id/publish`: publica a versão `staged`, que vira a atual. `version` é a da skill. */
export const SkillVersionPublishRequest = Schema.Struct({ version: Version });
export type SkillVersionPublishRequest = typeof SkillVersionPublishRequest.Type;

/** `data` do evento `skill.changed`. `currentVersionId` é `null` só sem versão publicada. */
export const SkillChanged = Schema.Struct({ skillId: Uuid, currentVersionId: Schema.NullOr(Uuid) });
export type SkillChanged = typeof SkillChanged.Type;

const strict = { onExcessProperty: "error" } as const;
export const decodeSkill = Schema.decodeUnknownSync(Skill);
export const decodeSkillList = Schema.decodeUnknownSync(SkillList);
export const decodeSkillVersionList = Schema.decodeUnknownSync(SkillVersionList);
export const decodeSkillVersionDetail = Schema.decodeUnknownSync(SkillVersionDetail);
export const decodeBotSkill = Schema.decodeUnknownSync(BotSkill);
export const decodeBotSkillList = Schema.decodeUnknownSync(BotSkillList);
export const decodeSkillCreateRequest = Schema.decodeUnknownSync(SkillCreateRequest, strict);
export const decodeSkillPatchRequest = Schema.decodeUnknownSync(SkillPatchRequest, strict);
export const decodeSkillVersionCreateRequest = Schema.decodeUnknownSync(SkillVersionCreateRequest, strict);
export const decodeSkillSetCurrentRequest = Schema.decodeUnknownSync(SkillSetCurrentRequest, strict);
export const decodeBotSkillPutRequest = Schema.decodeUnknownSync(BotSkillPutRequest, strict);
export const decodeSkillImportPreview = Schema.decodeUnknownSync(SkillImportPreview);
export const decodeSkillGithubImportRequest = Schema.decodeUnknownSync(SkillGithubImportRequest, strict);
export const decodeSkillVersionPublishRequest = Schema.decodeUnknownSync(SkillVersionPublishRequest, strict);
