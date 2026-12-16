/**
 * Skills, versões imutáveis e ligação aos bots (spec M4-08 §Modelo de dados e §Regras de segurança; issue #304).
 *
 * - Uma versão entra em `staged`, recebe os arquivos e só então é publicada. Depois de `published` (ou `discarded`)
 *   nada nela muda: o gatilho `skill_version_guard` da migração 0025 recusa, e este módulo nunca tenta.
 * - A skill aponta para a versão atual (`current_version_id`) e guarda a descrição dela. Voltar versão só troca o
 *   ponteiro para outra versão publicada da mesma skill; os números nunca se repetem.
 * - As skills são globais do bot (`bot_skill`), mas só valem enquanto o bot tem vínculo ativo
 *   (`bot_project.removed_at IS NULL`): as rotas de ligação exigem um vínculo ativo, e {@link resolveBotSkills} só
 *   devolve skills para um projeto em que o vínculo do turno está ativo.
 * - Todas as funções de escrita rodam na transação da rota, depois de `lockAuditChain`, que serializa as mutações do
 *   workspace.
 */
import type {
  BotSkill,
  BotSkillPutRequest,
  Skill,
  SkillImportPreview,
  SkillImportSource,
  SkillVersion,
  SkillVersionDetail,
  SkillVersionDiff,
  SkillVersionRef,
} from "../../../../packages/contracts/src/bots/skills.ts";
import type { SqlExecutor } from "../db/client.ts";
import type { SkillPackage } from "./parse.ts";

export type SkillStoreError = "not_found" | "conflict" | "invalid_input";

const UNIQUE_VIOLATION = "23505";
const textDecoder = new TextDecoder();

interface SkillRow extends Record<string, unknown> {
  id: string;
  name: string;
  description: string;
  source_kind: Skill["sourceKind"];
  source_ref: string | null;
  archived_at: Date | string | null;
  version: number;
  updated_at: Date | string;
  current_id: string | null;
  current_number: number | null;
}

interface VersionRow extends Record<string, unknown> {
  id: string;
  skill_id: string;
  number: number;
  state: SkillVersion["state"];
  note: string | null;
  created_at: Date | string;
}

interface FileInfoRow extends Record<string, unknown> {
  version_id: string;
  path: string;
  mime: string;
  bytes: number;
}

interface BotSkillRow extends Record<string, unknown> {
  skill_id: string;
  name: string;
  description: string;
  enabled: boolean;
  pinned_id: string | null;
  pinned_number: number | null;
  current_id: string | null;
  current_number: number | null;
  archived_at: Date | string | null;
  version: number;
  added_at: Date | string;
}

const toIso = (value: Date | string): string => (value instanceof Date ? value : new Date(value)).toISOString();

function sqlState(error: unknown): string | undefined {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code ?? e?.cause?.code;
}

const SKILL_SELECT = `
  SELECT s.id, s.name, s.description, s.source_kind, s.source_ref, s.archived_at, s.version, s.updated_at,
         v.id AS current_id, v.number AS current_number
    FROM skill s
    LEFT JOIN skill_version v ON v.workspace_id = s.workspace_id AND v.id = s.current_version_id`;

function ref(id: string | null, number: number | null): SkillVersionRef | undefined {
  return id === null || number === null ? undefined : { id, number };
}

function toSkill(row: SkillRow): Skill {
  const current = ref(row.current_id, row.current_number);
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    sourceKind: row.source_kind,
    ...(row.source_ref === null ? {} : { sourceRef: row.source_ref }),
    ...(current ? { currentVersion: current } : {}),
    ...(row.archived_at === null ? {} : { archivedAt: toIso(row.archived_at) }),
    version: row.version,
    updatedAt: toIso(row.updated_at),
  };
}

function toBotSkill(row: BotSkillRow): BotSkill {
  const pinned = ref(row.pinned_id, row.pinned_number);
  const current = ref(row.current_id, row.current_number);
  return {
    skillId: row.skill_id,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    ...(pinned ? { pinnedVersion: pinned } : {}),
    ...(current ? { currentVersion: current } : {}),
    ...(row.archived_at === null ? {} : { archivedAt: toIso(row.archived_at) }),
    version: row.version,
    addedAt: toIso(row.added_at),
  };
}

export async function getSkill(sql: SqlExecutor, workspaceId: string, skillId: string): Promise<Skill | "not_found"> {
  const [row] = await sql.query<SkillRow>(`${SKILL_SELECT} WHERE s.workspace_id = $1 AND s.id = $2`, [
    workspaceId,
    skillId,
  ]);
  return row ? toSkill(row) : "not_found";
}

export interface SkillListFilter {
  readonly query?: string;
  readonly includeArchived: boolean;
  readonly limit: number;
  /** Última posição da página anterior, em ordem `(name, id)`. */
  readonly after?: { readonly name: string; readonly id: string };
}

/** Skills em ordem estável `(name, id)`, com busca simples no nome e na descrição. */
export async function listSkills(
  sql: SqlExecutor,
  workspaceId: string,
  filter: SkillListFilter,
): Promise<{ items: Skill[]; hasMore: boolean }> {
  const params: unknown[] = [workspaceId];
  const where = ["s.workspace_id = $1"];
  if (!filter.includeArchived) where.push("s.archived_at IS NULL");
  if (filter.query) {
    params.push(`%${filter.query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    where.push(`(s.name ILIKE $${params.length} OR s.description ILIKE $${params.length})`);
  }
  if (filter.after) {
    params.push(filter.after.name, filter.after.id);
    where.push(`(s.name COLLATE "C", s.id) > ($${params.length - 1}::text COLLATE "C", $${params.length}::uuid)`);
  }
  params.push(filter.limit + 1);
  const rows = await sql.query<SkillRow>(
    `${SKILL_SELECT} WHERE ${where.join(" AND ")} ORDER BY s.name COLLATE "C" ASC, s.id ASC LIMIT $${params.length}`,
    params,
  );
  return { items: rows.slice(0, filter.limit).map(toSkill), hasMore: rows.length > filter.limit };
}

/** Grava uma versão nova (em `staged`, com os arquivos) e a publica se pedido. Devolve o id. */
async function insertVersion(
  tx: SqlExecutor,
  workspaceId: string,
  skillId: string,
  pkg: SkillPackage,
  options: { note?: string | undefined; publish: boolean },
): Promise<{ id: string; number: number }> {
  const [next] = await tx.query<{ number: number }>(
    "SELECT COALESCE(max(number), 0)::int + 1 AS number FROM skill_version WHERE workspace_id = $1 AND skill_id = $2",
    [workspaceId, skillId],
  );
  const number = next?.number ?? 1;
  const [version] = await tx.query<{ id: string }>(
    `INSERT INTO skill_version (workspace_id, skill_id, number, frontmatter, body, sha256, file_count, total_bytes, note)
     VALUES ($1, $2, $3, $4::text::jsonb, $5, $6, $7, $8, $9) RETURNING id`,
    [
      workspaceId,
      skillId,
      number,
      JSON.stringify(pkg.frontmatter),
      pkg.body,
      pkg.sha256,
      pkg.fileCount,
      pkg.totalBytes,
      options.note ?? null,
    ],
  );
  if (!version) throw new Error("skill_version");
  // Lotes de até 50 arquivos por comando (6 parâmetros cada).
  for (let start = 0; start < pkg.files.length; start += 50) {
    const batch = pkg.files.slice(start, start + 50);
    const params: unknown[] = [];
    const values = batch.map((file) => {
      params.push(workspaceId, version.id, file.path, file.mime, file.content, file.sha256);
      const n = params.length;
      return `($${n - 5}, $${n - 4}, $${n - 3}, $${n - 2}, $${n - 1}, $${n})`;
    });
    await tx.query(
      `INSERT INTO skill_file (workspace_id, version_id, path, mime, content, sha256) VALUES ${values.join(", ")}`,
      params,
    );
  }
  if (options.publish) {
    await tx.query("UPDATE skill_version SET state = 'published' WHERE workspace_id = $1 AND id = $2", [
      workspaceId,
      version.id,
    ]);
  }
  return { id: version.id, number };
}

/** `POST /skills`: cria a skill pelo editor com a versão 1 publicada. `conflict` se o nome já existe entre as ativas. */
export async function createSkill(
  tx: SqlExecutor,
  workspaceId: string,
  pkg: SkillPackage,
): Promise<Skill | SkillStoreError> {
  let row: { id: string } | undefined;
  await tx.exec("SAVEPOINT skill_create");
  try {
    [row] = await tx.query<{ id: string }>(
      `INSERT INTO skill (workspace_id, name, description, source_kind) VALUES ($1, $2, $3, 'editor') RETURNING id`,
      [workspaceId, pkg.name, pkg.description],
    );
    await tx.exec("RELEASE SAVEPOINT skill_create");
  } catch (error) {
    await tx.exec("ROLLBACK TO SAVEPOINT skill_create");
    await tx.exec("RELEASE SAVEPOINT skill_create");
    if (sqlState(error) === UNIQUE_VIOLATION) return "conflict";
    throw error;
  }
  if (!row) throw new Error("skill");
  const version = await insertVersion(tx, workspaceId, row.id, pkg, { publish: true });
  await tx.query("UPDATE skill SET current_version_id = $3 WHERE workspace_id = $1 AND id = $2", [
    workspaceId,
    row.id,
    version.id,
  ]);
  return getSkill(tx, workspaceId, row.id);
}

/** Trava a skill e confere existência, versão otimista e se ainda está ativa. */
async function lockSkill(
  tx: SqlExecutor,
  workspaceId: string,
  skillId: string,
  expectedVersion: number,
  options: { allowArchived?: boolean } = {},
): Promise<{ name: string; archived: boolean } | SkillStoreError> {
  const [row] = await tx.query<{ name: string; version: number; archived_at: Date | string | null }>(
    "SELECT name, version, archived_at FROM skill WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
    [workspaceId, skillId],
  );
  if (!row) return "not_found";
  if (row.version !== expectedVersion) return "conflict";
  if (row.archived_at !== null && !options.allowArchived) return "conflict";
  return { name: row.name, archived: row.archived_at !== null };
}

/**
 * `POST /skills/:id/versions`: nova versão publicada pelo editor, que vira a atual. O `name` do frontmatter precisa ser
 * o da skill (`invalid_input`); versão divergente ou skill arquivada dão `conflict`.
 */
export async function addSkillVersion(
  tx: SqlExecutor,
  workspaceId: string,
  skillId: string,
  input: { version: number; pkg: SkillPackage; note?: string | undefined },
): Promise<{ skill: Skill; versionId: string } | SkillStoreError | "name_mismatch"> {
  const locked = await lockSkill(tx, workspaceId, skillId, input.version);
  if (typeof locked === "string") return locked;
  if (locked.name !== input.pkg.name) return "name_mismatch";
  const version = await insertVersion(tx, workspaceId, skillId, input.pkg, { note: input.note, publish: true });
  await tx.query(
    `UPDATE skill SET current_version_id = $3, description = $4, version = version + 1, updated_at = now()
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, skillId, version.id, input.pkg.description],
  );
  const skill = await getSkill(tx, workspaceId, skillId);
  if (typeof skill === "string") return skill;
  return { skill, versionId: version.id };
}

/** `POST /skills/:id/current`: aponta para outra versão publicada da mesma skill (voltar ou avançar). */
export async function setCurrentSkillVersion(
  tx: SqlExecutor,
  workspaceId: string,
  skillId: string,
  input: { version: number; versionId: string },
): Promise<Skill | SkillStoreError> {
  const locked = await lockSkill(tx, workspaceId, skillId, input.version);
  if (typeof locked === "string") return locked;
  const [target] = await tx.query<{ state: string; description: string | null }>(
    `SELECT state, btrim(frontmatter ->> 'description') AS description FROM skill_version
      WHERE workspace_id = $1 AND skill_id = $2 AND id = $3`,
    [workspaceId, skillId, input.versionId],
  );
  if (!target) return "not_found";
  if (target.state !== "published") return "conflict";
  // A descrição da skill é a da versão atual (a do frontmatter, já validada ao publicar).
  await tx.query(
    `UPDATE skill SET current_version_id = $3, description = COALESCE(NULLIF($4, ''), description),
            version = version + 1, updated_at = now()
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, skillId, input.versionId, target.description ?? ""],
  );
  return getSkill(tx, workspaceId, skillId);
}

/** `PATCH /skills/:id`: arquivar ou desarquivar. Desarquivar com o nome já usado por outra skill ativa dá `conflict`. */
export async function patchSkill(
  tx: SqlExecutor,
  workspaceId: string,
  skillId: string,
  input: { version: number; archived?: boolean | undefined },
): Promise<{ skill: Skill; change?: "archived" | "unarchived" } | SkillStoreError> {
  const locked = await lockSkill(tx, workspaceId, skillId, input.version, { allowArchived: true });
  if (typeof locked === "string") return locked;
  if (input.archived === undefined || input.archived === locked.archived) {
    const skill = await getSkill(tx, workspaceId, skillId);
    return typeof skill === "string" ? skill : { skill };
  }
  await tx.exec("SAVEPOINT skill_patch");
  try {
    await tx.query(
      `UPDATE skill SET archived_at = ${input.archived ? "now()" : "NULL"}, version = version + 1, updated_at = now()
        WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, skillId],
    );
    await tx.exec("RELEASE SAVEPOINT skill_patch");
  } catch (error) {
    await tx.exec("ROLLBACK TO SAVEPOINT skill_patch");
    await tx.exec("RELEASE SAVEPOINT skill_patch");
    if (sqlState(error) === UNIQUE_VIOLATION) return "conflict";
    throw error;
  }
  const skill = await getSkill(tx, workspaceId, skillId);
  if (typeof skill === "string") return skill;
  return { skill, change: input.archived ? "archived" : "unarchived" };
}

async function fileInfos(
  sql: SqlExecutor,
  workspaceId: string,
  versionIds: string[],
): Promise<Map<string, FileInfoRow[]>> {
  const byVersion = new Map<string, FileInfoRow[]>();
  if (versionIds.length === 0) return byVersion;
  const rows = await sql.query<FileInfoRow>(
    `SELECT version_id, path, mime, octet_length(content)::int AS bytes FROM skill_file
      WHERE workspace_id = $1 AND version_id = ANY($2::uuid[]) ORDER BY version_id, path COLLATE "C"`,
    [workspaceId, versionIds],
  );
  for (const row of rows) {
    const list = byVersion.get(row.version_id) ?? [];
    list.push(row);
    byVersion.set(row.version_id, list);
  }
  return byVersion;
}

function toVersion(row: VersionRow, files: FileInfoRow[]): SkillVersion {
  return {
    id: row.id,
    skillId: row.skill_id,
    number: row.number,
    state: row.state,
    files: files.map((f) => ({ path: f.path, mime: f.mime, bytes: f.bytes })),
    ...(row.note === null ? {} : { note: row.note }),
    createdAt: toIso(row.created_at),
  };
}

/** Versões de uma skill, da mais nova para a mais antiga (`number DESC`). */
export async function listSkillVersions(
  sql: SqlExecutor,
  workspaceId: string,
  skillId: string,
  page: { limit: number; beforeNumber?: number },
): Promise<{ items: SkillVersion[]; hasMore: boolean } | "not_found"> {
  const [skill] = await sql.query("SELECT 1 FROM skill WHERE workspace_id = $1 AND id = $2", [workspaceId, skillId]);
  if (!skill) return "not_found";
  const rows = await sql.query<VersionRow>(
    `SELECT id, skill_id, number, state, note, created_at FROM skill_version
      WHERE workspace_id = $1 AND skill_id = $2 AND ($3::int IS NULL OR number < $3::int)
      ORDER BY number DESC LIMIT $4`,
    [workspaceId, skillId, page.beforeNumber ?? null, page.limit + 1],
  );
  const items = rows.slice(0, page.limit);
  const files = await fileInfos(
    sql,
    workspaceId,
    items.map((r) => r.id),
  );
  return { items: items.map((r) => toVersion(r, files.get(r.id) ?? [])), hasMore: rows.length > page.limit };
}

/** `GET /skill-versions/:id`: a versão com o `SKILL.md` e os arquivos de texto (binários só com os metadados). */
export async function getSkillVersion(
  sql: SqlExecutor,
  workspaceId: string,
  versionId: string,
): Promise<SkillVersionDetail | "not_found"> {
  const [row] = await sql.query<VersionRow & { frontmatter: Record<string, unknown>; name: string }>(
    `SELECT v.id, v.skill_id, v.number, v.state, v.note, v.created_at, v.frontmatter, s.name
       FROM skill_version v JOIN skill s ON s.workspace_id = v.workspace_id AND s.id = v.skill_id
      WHERE v.workspace_id = $1 AND v.id = $2`,
    [workspaceId, versionId],
  );
  if (!row) return "not_found";
  const files = await sql.query<{ path: string; mime: string; content: Uint8Array }>(
    `SELECT path, mime, content FROM skill_file WHERE workspace_id = $1 AND version_id = $2 ORDER BY path COLLATE "C"`,
    [workspaceId, versionId],
  );
  const isText = (mime: string) => !/^(image\/(png|jpeg|gif|webp)|application\/pdf)$/.test(mime);
  const main = files.find((f) => f.path === "SKILL.md");
  const description = row.frontmatter.description;
  return {
    id: row.id,
    skillId: row.skill_id,
    number: row.number,
    state: row.state,
    name: row.name,
    description: typeof description === "string" ? description.trim() : "",
    frontmatter: row.frontmatter,
    content: main ? textDecoder.decode(main.content) : "",
    files: files.map((f) => ({
      path: f.path,
      mime: f.mime,
      bytes: f.content.byteLength,
      ...(isText(f.mime) ? { text: textDecoder.decode(f.content) } : {}),
    })),
    ...(row.note === null ? {} : { note: row.note }),
    createdAt: toIso(row.created_at),
  };
}

// ── Importação: versões em `staged`, publicação e descarte (#305) ─────────────────────────────────────────────────

const ZIP_NOTE = "Importada de um zip";
const GITHUB_NOTE = "Importada do GitHub: ";

/** Nota da versão importada: mostra a origem e guarda o `source_ref` até a publicação. */
export function importNote(source: SkillImportSource): string {
  return source.kind === "github" ? `${GITHUB_NOTE}${source.ref ?? ""}` : ZIP_NOTE;
}

function sourceFromNote(note: string | null): SkillImportSource | undefined {
  if (note === ZIP_NOTE) return { kind: "zip" };
  if (note?.startsWith(GITHUB_NOTE) && note.length > GITHUB_NOTE.length)
    return { kind: "github", ref: note.slice(GITHUB_NOTE.length) };
  return undefined;
}

const bytesHex = (value: Uint8Array) => Buffer.from(value).toString("hex");

/** Diferença por arquivo entre o pacote e a versão atual da skill. */
async function diffFrom(
  tx: SqlExecutor,
  workspaceId: string,
  current: SkillVersionRef,
  pkg: SkillPackage,
): Promise<SkillVersionDiff> {
  const rows = await tx.query<{ path: string; sha256: Uint8Array }>(
    "SELECT path, sha256 FROM skill_file WHERE workspace_id = $1 AND version_id = $2",
    [workspaceId, current.id],
  );
  const before = new Map(rows.map((r) => [r.path, bytesHex(r.sha256)]));
  const added: string[] = [];
  const changed: string[] = [];
  let unchanged = 0;
  for (const file of pkg.files) {
    const old = before.get(file.path);
    if (old === undefined) added.push(file.path);
    else if (old !== bytesHex(file.sha256)) changed.push(file.path);
    else unchanged++;
    before.delete(file.path);
  }
  const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    from: current,
    added: added.sort(byPath),
    removed: [...before.keys()].sort(byPath),
    changed: changed.sort(byPath),
    unchanged,
  };
}

/**
 * Importação por zip ou GitHub: grava o pacote como versão `staged` e devolve a prévia. Nada vira atual nem chega ao
 * bot antes de {@link publishSkillVersion}. Com uma skill ativa do mesmo nome, a versão entra nela (com a diferença
 * para a atual); sem, nasce uma skill nova sem versão atual, com a origem da importação.
 */
export async function stageImportedVersion(
  tx: SqlExecutor,
  workspaceId: string,
  pkg: SkillPackage,
  source: SkillImportSource,
): Promise<SkillImportPreview | SkillStoreError> {
  const [existing] = await tx.query<{ id: string; version: number }>(
    "SELECT id, version FROM skill WHERE workspace_id = $1 AND name = $2 AND archived_at IS NULL FOR UPDATE",
    [workspaceId, pkg.name],
  );
  let skillId: string;
  if (existing) skillId = existing.id;
  else {
    let row: { id: string } | undefined;
    await tx.exec("SAVEPOINT skill_import");
    try {
      [row] = await tx.query<{ id: string }>(
        `INSERT INTO skill (workspace_id, name, description, source_kind, source_ref)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [workspaceId, pkg.name, pkg.description, source.kind, source.ref ?? null],
      );
      await tx.exec("RELEASE SAVEPOINT skill_import");
    } catch (error) {
      await tx.exec("ROLLBACK TO SAVEPOINT skill_import");
      await tx.exec("RELEASE SAVEPOINT skill_import");
      if (sqlState(error) === UNIQUE_VIOLATION) return "conflict";
      throw error;
    }
    if (!row) throw new Error("skill");
    skillId = row.id;
  }
  const version = await insertVersion(tx, workspaceId, skillId, pkg, { note: importNote(source), publish: false });
  const skill = await getSkill(tx, workspaceId, skillId);
  if (typeof skill === "string") return skill;
  const diff = skill.currentVersion ? await diffFrom(tx, workspaceId, skill.currentVersion, pkg) : undefined;
  return {
    skillId,
    versionId: version.id,
    number: version.number,
    version: skill.version,
    name: pkg.name,
    description: pkg.description,
    source,
    files: pkg.files.map((f) => ({ path: f.path, mime: f.mime, bytes: f.content.byteLength })),
    ...(diff ? { diffFromCurrent: diff } : {}),
  };
}

/** Trava uma versão e a skill dela. `not_found` de outro workspace; `conflict` fora de `staged`. */
async function lockStaged(
  tx: SqlExecutor,
  workspaceId: string,
  versionId: string,
): Promise<{ skillId: string; note: string | null; description: string | null } | SkillStoreError> {
  const [row] = await tx.query<{ skill_id: string; state: string; note: string | null; description: string | null }>(
    `SELECT skill_id, state, note, btrim(frontmatter ->> 'description') AS description FROM skill_version
      WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
    [workspaceId, versionId],
  );
  if (!row) return "not_found";
  if (row.state !== "staged") return "conflict";
  return { skillId: row.skill_id, note: row.note, description: row.description };
}

/**
 * `POST /skill-versions/:id/publish`: a versão `staged` vira `published` e passa a ser a atual da skill (descrição e
 * origem da importação junto). `version` é a da skill: divergente ou skill arquivada dão `conflict`.
 */
export async function publishSkillVersion(
  tx: SqlExecutor,
  workspaceId: string,
  versionId: string,
  input: { version: number },
): Promise<{ skill: Skill; number: number } | SkillStoreError> {
  const staged = await lockStaged(tx, workspaceId, versionId);
  if (typeof staged === "string") return staged;
  const locked = await lockSkill(tx, workspaceId, staged.skillId, input.version);
  if (typeof locked === "string") return locked;
  const [published] = await tx.query<{ number: number }>(
    "UPDATE skill_version SET state = 'published' WHERE workspace_id = $1 AND id = $2 RETURNING number",
    [workspaceId, versionId],
  );
  if (!published) throw new Error("skill_version");
  const source = sourceFromNote(staged.note);
  await tx.query(
    `UPDATE skill SET current_version_id = $3, description = COALESCE(NULLIF($4, ''), description),
            source_kind = COALESCE($5, source_kind), source_ref = CASE WHEN $5::text IS NULL THEN source_ref ELSE $6 END,
            version = version + 1, updated_at = now()
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, staged.skillId, versionId, staged.description ?? "", source?.kind ?? null, source?.ref ?? null],
  );
  const skill = await getSkill(tx, workspaceId, staged.skillId);
  if (typeof skill === "string") return skill;
  return { skill, number: published.number };
}

/**
 * `POST /skill-versions/:id/discard`: a versão `staged` vira `discarded` (imutável). Uma skill nascida da importação
 * que fica sem versão publicada nem outra `staged` é apagada, e o nome volta a ficar livre.
 */
export async function discardSkillVersion(
  tx: SqlExecutor,
  workspaceId: string,
  versionId: string,
): Promise<{ skillId: string; skill?: Skill } | SkillStoreError> {
  const staged = await lockStaged(tx, workspaceId, versionId);
  if (typeof staged === "string") return staged;
  await tx.query("SELECT 1 FROM skill WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [workspaceId, staged.skillId]);
  await tx.query("UPDATE skill_version SET state = 'discarded' WHERE workspace_id = $1 AND id = $2", [
    workspaceId,
    versionId,
  ]);
  const [kept] = await tx.query(
    `SELECT 1 FROM skill s WHERE s.workspace_id = $1 AND s.id = $2
        AND (s.current_version_id IS NOT NULL
             OR EXISTS (SELECT 1 FROM skill_version v WHERE v.workspace_id = s.workspace_id AND v.skill_id = s.id
                                                       AND v.state <> 'discarded'))`,
    [workspaceId, staged.skillId],
  );
  if (!kept) {
    await tx.query("DELETE FROM skill WHERE workspace_id = $1 AND id = $2", [workspaceId, staged.skillId]);
    return { skillId: staged.skillId };
  }
  const skill = await getSkill(tx, workspaceId, staged.skillId);
  return typeof skill === "string" ? skill : { skillId: staged.skillId, skill };
}

// ── Ligação aos bots ────────────────────────────────────────────────────────────────────────────────────────────────

export interface BotScope {
  readonly workspaceId: string;
  readonly botId: string;
}

/** O bot existe no workspace e tem ao menos um vínculo ativo com projeto. */
async function botActive(sql: SqlExecutor, scope: BotScope, lock: boolean): Promise<{ status: string } | undefined> {
  const [row] = await sql.query<{ status: string }>(
    `SELECT b.status FROM bot b
      WHERE b.workspace_id = $1 AND b.id = $2
        AND EXISTS (SELECT 1 FROM bot_project bp
                     WHERE bp.workspace_id = b.workspace_id AND bp.bot_id = b.id AND bp.removed_at IS NULL)
      ${lock ? "FOR UPDATE OF b" : ""}`,
    [scope.workspaceId, scope.botId],
  );
  return row;
}

const BOT_SKILL_SELECT = `
  SELECT bs.skill_id, s.name, s.description, bs.enabled, bs.version, bs.added_at, s.archived_at,
         p.id AS pinned_id, p.number AS pinned_number, c.id AS current_id, c.number AS current_number
    FROM bot_skill bs
    JOIN skill s ON s.workspace_id = bs.workspace_id AND s.id = bs.skill_id
    LEFT JOIN skill_version p ON p.workspace_id = bs.workspace_id AND p.id = bs.pinned_version_id
    LEFT JOIN skill_version c ON c.workspace_id = s.workspace_id AND c.id = s.current_version_id`;

/** `GET /bots/:id/skills`: skills ligadas ao bot, em ordem `(name, skill_id)`. */
export async function listBotSkills(
  sql: SqlExecutor,
  scope: BotScope,
  page: { limit: number; after?: { name: string; id: string } },
): Promise<{ items: BotSkill[]; hasMore: boolean } | "not_found"> {
  if (!(await botActive(sql, scope, false))) return "not_found";
  const params: unknown[] = [scope.workspaceId, scope.botId];
  let after = "";
  if (page.after) {
    params.push(page.after.name, page.after.id);
    after = 'AND (s.name COLLATE "C", bs.skill_id) > ($3::text COLLATE "C", $4::uuid)';
  }
  params.push(page.limit + 1);
  const rows = await sql.query<BotSkillRow>(
    `${BOT_SKILL_SELECT} WHERE bs.workspace_id = $1 AND bs.bot_id = $2 ${after}
      ORDER BY s.name COLLATE "C" ASC, bs.skill_id ASC LIMIT $${params.length}`,
    params,
  );
  return { items: rows.slice(0, page.limit).map(toBotSkill), hasMore: rows.length > page.limit };
}

/**
 * `PUT /bots/:id/skills/:skillId`: liga, desliga ou fixa a versão. Sem ligação, `version: 0` cria. Bot sem vínculo
 * ativo, skill de outro workspace ou versão fixada de outra skill dão `not_found`; skill arquivada, versão fixada que
 * não está publicada ou versão divergente dão `conflict`.
 */
export async function putBotSkill(
  tx: SqlExecutor,
  scope: BotScope & { skillId: string },
  input: BotSkillPutRequest,
): Promise<{ botSkill: BotSkill; botStatus: string } | SkillStoreError> {
  const bot = await botActive(tx, scope, true);
  if (!bot) return "not_found";
  const [skill] = await tx.query<{ archived_at: Date | string | null }>(
    "SELECT archived_at FROM skill WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
    [scope.workspaceId, scope.skillId],
  );
  if (!skill) return "not_found";
  if (input.pinnedVersionId !== undefined) {
    const [pinned] = await tx.query<{ state: string }>(
      "SELECT state FROM skill_version WHERE workspace_id = $1 AND skill_id = $2 AND id = $3",
      [scope.workspaceId, scope.skillId, input.pinnedVersionId],
    );
    if (!pinned) return "not_found";
    if (pinned.state !== "published") return "conflict";
  }
  const ids = [scope.workspaceId, scope.botId, scope.skillId];
  const [current] = await tx.query<{ version: number }>(
    "SELECT version FROM bot_skill WHERE workspace_id = $1 AND bot_id = $2 AND skill_id = $3 FOR UPDATE",
    ids,
  );
  if ((current?.version ?? 0) !== input.version) return "conflict";
  // Ligar uma skill arquivada é recusado; desligar ou trocar a fixação de uma ligação existente continua possível.
  if (skill.archived_at !== null && (!current || input.enabled)) return "conflict";
  await tx.query(
    current
      ? `UPDATE bot_skill SET enabled = $4, pinned_version_id = $5, version = version + 1
          WHERE workspace_id = $1 AND bot_id = $2 AND skill_id = $3`
      : `INSERT INTO bot_skill (workspace_id, bot_id, skill_id, enabled, pinned_version_id) VALUES ($1, $2, $3, $4, $5)`,
    [...ids, input.enabled, input.pinnedVersionId ?? null],
  );
  const [row] = await tx.query<BotSkillRow>(
    `${BOT_SKILL_SELECT} WHERE bs.workspace_id = $1 AND bs.bot_id = $2 AND bs.skill_id = $3`,
    ids,
  );
  if (!row) throw new Error("bot_skill");
  return { botSkill: toBotSkill(row), botStatus: bot.status };
}

/** `DELETE /bots/:id/skills/:skillId`. */
export async function deleteBotSkill(
  tx: SqlExecutor,
  scope: BotScope & { skillId: string },
): Promise<{ botStatus: string } | "not_found"> {
  const bot = await botActive(tx, scope, true);
  if (!bot) return "not_found";
  const [row] = await tx.query(
    "DELETE FROM bot_skill WHERE workspace_id = $1 AND bot_id = $2 AND skill_id = $3 RETURNING skill_id",
    [scope.workspaceId, scope.botId, scope.skillId],
  );
  return row ? { botStatus: bot.status } : "not_found";
}

export interface ResolvedBotSkill {
  readonly skillId: string;
  readonly name: string;
  readonly description: string;
  readonly versionId: string;
  readonly versionNumber: number;
}

/**
 * Skills que valem para o bot num turno do projeto: ligadas, ativas, de skill não arquivada, na versão fixada ou na
 * atual, em ordem por nome. Vínculo do bot com o projeto desfeito (`removed_at`) ou de outro workspace: lista vazia.
 * A descrição é a da versão efetiva. Base para o índice do prefixo e para `skill.read` (#305).
 */
export async function resolveBotSkills(
  sql: SqlExecutor,
  scope: BotScope & { projectId: string },
): Promise<ResolvedBotSkill[]> {
  const rows = await sql.query<{
    skill_id: string;
    name: string;
    description: string | null;
    version_id: string;
    version_number: number;
  }>(
    `SELECT s.id AS skill_id, s.name, btrim(v.frontmatter ->> 'description') AS description,
            v.id AS version_id, v.number AS version_number
       FROM bot_skill bs
       JOIN bot_project bp ON bp.workspace_id = bs.workspace_id AND bp.bot_id = bs.bot_id
                          AND bp.project_id = $3 AND bp.removed_at IS NULL
       JOIN skill s ON s.workspace_id = bs.workspace_id AND s.id = bs.skill_id AND s.archived_at IS NULL
       JOIN skill_version v ON v.workspace_id = bs.workspace_id
                           AND v.id = COALESCE(bs.pinned_version_id, s.current_version_id)
                           AND v.state = 'published'
      WHERE bs.workspace_id = $1 AND bs.bot_id = $2 AND bs.enabled
      ORDER BY s.name COLLATE "C" ASC`,
    [scope.workspaceId, scope.botId, scope.projectId],
  );
  return rows.map((r) => ({
    skillId: r.skill_id,
    name: r.name,
    description: r.description ?? "",
    versionId: r.version_id,
    versionNumber: r.version_number,
  }));
}
