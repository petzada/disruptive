/**
 * Importação de uma skill a partir do GitHub (spec M4-08 §Regras de segurança 5; issue #305).
 *
 * Porte reduzido de `parseGithubUrl` e da leitura de repositório de agentes.chat (`packages/engine/src/skills.ts`,
 * desktop-v0.9.12, AGPL-3.0), sem biblioteca pública, sem atualização automática e sem baixar o arquivo do
 * repositório inteiro:
 * - só `https://github.com/<owner>/<repo>`, com `tree/<ref>/<caminho>` opcional (a `ref` é um segmento: branch, tag
 *   ou SHA). Sem `ref`, vale a branch padrão (`HEAD`);
 * - a `ref` vira um SHA fixo (`commits/<ref>`), e tudo depois é lido nesse SHA: a árvore (`git/trees/<sha>`) mostra
 *   tamanhos, modos e links simbólicos ANTES de baixar qualquer arquivo, e os limites de {@link SKILL_LIMITS} valem
 *   já ali;
 * - repositório público: leitura anônima (API para SHA e árvore, `raw.githubusercontent.com` para os arquivos);
 *   repositório privado (o anônimo dá 404): a mesma leitura pela API com o token master, que vem de
 *   `resolveForProxy(..., "github_master")` pelo chamador e só vai no cabeçalho `Authorization` para `api.github.com`;
 * - toda chamada sai pela `guarded-fetch` (destino interno recusado, redirecionamento conferido a cada salto e sem
 *   credencial para outra origem), e cada arquivo tem o SHA-1 de blob do git conferido;
 * - nomes ocultos do repositório (`.github/`, `.gitignore`) não entram na skill; link simbólico e submódulo recusam.
 *
 * O token nunca aparece no resultado, numa recusa nem num log: toda falha é um {@link SkillValidationError} com um
 * motivo da lista fechada, e um arquivo que contenha o próprio token é recusado.
 */
import { createHash } from "node:crypto";
import { SKILL_LIMITS, SKILL_MAIN_FILE } from "../../../../packages/contracts/src/bots/skills.ts";
import type { GuardedFetch } from "../net/guarded-fetch.ts";
import {
  buildSkillPackage,
  checkSkillPath,
  type RawSkillFile,
  type SkillPackage,
  SkillValidationError,
} from "./parse.ts";
import { skillRoot } from "./zip.ts";

const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const REF = /^[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;
/** A árvore de um repositório grande tem alguns MB; acima disso a importação é recusada. */
const MAX_TREE_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const CONCURRENCY = 4;
/** `source_ref` cabe na nota da versão (300 caracteres) com o prefixo `Importada do GitHub: `. */
export const MAX_GITHUB_REF_CHARS = 279;

export interface GithubTarget {
  readonly owner: string;
  readonly repo: string;
  /** `undefined`: branch padrão. */
  readonly ref?: string;
  /** Pasta da skill no repositório, `""` na raiz. */
  readonly path: string;
}

export interface GithubImportDeps {
  readonly fetch: GuardedFetch;
  /** Token master para repositório privado (`resolveForProxy`), pedido só quando a leitura anônima não encontra. */
  readonly token?: () => Promise<string | null>;
}

export interface GithubImport {
  readonly pkg: SkillPackage;
  readonly sha: string;
  /** `owner/repo@<sha>` mais `:<caminho>` fora da raiz. */
  readonly sourceRef: string;
  readonly private: boolean;
}

const fail = (reason: ConstructorParameters<typeof SkillValidationError>[0]) => new SkillValidationError(reason);

/** Lê e confere o link. Qualquer coisa fora de `https://github.com/<owner>/<repo>[/tree/<ref>[/<caminho>]]` é recusada. */
export function parseGithubSkillUrl(raw: string): GithubTarget {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw fail("skill.github_invalid_url");
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "github.com" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  )
    throw fail("skill.github_invalid_url");
  let segments: string[];
  try {
    segments = url.pathname.replace(/\/+$/, "").split("/").slice(1).map(decodeURIComponent);
  } catch {
    throw fail("skill.github_invalid_url");
  }
  const [owner, repoRaw, mode, ref, ...rest] = segments;
  const repo = repoRaw?.replace(/\.git$/, "");
  if (!owner || !repo || !OWNER.test(owner) || !REPO.test(repo) || repo === "." || repo === "..")
    throw fail("skill.github_invalid_url");
  if (mode === undefined) return { owner, repo, path: "" };
  if (mode !== "tree" || !ref || !REF.test(ref)) throw fail("skill.github_invalid_url");
  const path = rest.join("/");
  if (path !== "") {
    try {
      checkSkillPath(path);
    } catch {
      throw fail("skill.github_invalid_url");
    }
  }
  return { owner, repo, ref, path };
}

/** Lê o corpo até `max` bytes; `null` se passar. */
async function readLimited(response: Response, max: number): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** SHA-1 do blob do git (`blob <tamanho>\0<conteúdo>`). */
function gitBlobSha(content: Uint8Array): string {
  return createHash("sha1").update(`blob ${content.byteLength}\0`).update(content).digest("hex");
}

interface TreeEntry {
  readonly path: string;
  readonly mode: string;
  readonly type: string;
  readonly sha: string;
  readonly size?: number;
}

function parseTree(body: Uint8Array): { entries: TreeEntry[]; truncated: boolean } {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw fail("skill.github_unavailable");
  }
  const tree = (json as { tree?: unknown })?.tree;
  if (!Array.isArray(tree)) throw fail("skill.github_unavailable");
  const entries: TreeEntry[] = [];
  for (const item of tree) {
    const e = item as Record<string, unknown>;
    if (
      typeof e.path !== "string" ||
      typeof e.mode !== "string" ||
      typeof e.type !== "string" ||
      typeof e.sha !== "string"
    )
      throw fail("skill.github_unavailable");
    entries.push({
      path: e.path,
      mode: e.mode,
      type: e.type,
      sha: e.sha,
      ...(typeof e.size === "number" ? { size: e.size } : {}),
    });
  }
  return { entries, truncated: (json as { truncated?: unknown }).truncated === true };
}

/**
 * Lê a skill do link num SHA fixo e devolve o pacote validado. Recusas: `skill.github_invalid_url`,
 * `skill.github_not_found` (repositório, `ref` ou pasta inexistente, ou privado sem token), `skill.github_too_large`,
 * `skill.github_unavailable` (rede, limite de taxa, destino recusado pela `guarded-fetch`) e as do pacote.
 */
export async function importGithubSkill(deps: GithubImportDeps, rawUrl: string): Promise<GithubImport> {
  const target = parseGithubSkillUrl(rawUrl);
  const repoPath = `${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`;
  let token: string | null = null;

  const request = async (url: string, accept: string): Promise<Response> => {
    const headers: Record<string, string> = { accept, "user-agent": "disruptive-bots-server" };
    if (token !== null && url.startsWith(`${API}/`)) {
      headers.authorization = `Bearer ${token}`;
      headers["x-github-api-version"] = "2022-11-28";
    }
    try {
      return await deps.fetch(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch {
      // Destino recusado pela saída protegida, rede ou tempo esgotado: só o código, nunca a URL nem o cabeçalho.
      throw fail("skill.github_unavailable");
    }
  };

  const statusError = async (response: Response) => {
    await response.body?.cancel().catch(() => {});
    if (response.status === 404 || response.status === 422) return fail("skill.github_not_found");
    return fail("skill.github_unavailable");
  };

  // 1. A ref vira um SHA fixo. Anônimo primeiro; 404 (privado) tenta de novo com o token master, se houver.
  const commitUrl = `${API}/repos/${repoPath}/commits/${encodeURIComponent(target.ref ?? "HEAD")}`;
  let response = await request(commitUrl, "application/vnd.github.sha");
  if ((response.status === 404 || response.status === 401) && deps.token) {
    await response.body?.cancel().catch(() => {});
    let resolved: string | null;
    try {
      resolved = await deps.token();
    } catch {
      throw fail("skill.github_unavailable");
    }
    if (!resolved) throw fail("skill.github_not_found");
    token = resolved;
    response = await request(commitUrl, "application/vnd.github.sha");
  }
  if (!response.ok) throw await statusError(response);
  const shaBody = await readLimited(response, 256);
  const sha = shaBody ? new TextDecoder().decode(shaBody).trim().toLowerCase() : "";
  if (!SHA.test(sha)) throw fail("skill.github_unavailable");

  // 2. A árvore no SHA: modos, tamanhos e caminhos conferidos antes de baixar qualquer arquivo.
  response = await request(`${API}/repos/${repoPath}/git/trees/${sha}?recursive=1`, "application/vnd.github+json");
  if (!response.ok) throw await statusError(response);
  const treeBody = await readLimited(response, MAX_TREE_BYTES);
  if (!treeBody) throw fail("skill.github_too_large");
  const tree = parseTree(treeBody);
  if (tree.truncated) throw fail("skill.github_too_large");

  const prefix = target.path === "" ? "" : `${target.path}/`;
  if (prefix !== "" && !tree.entries.some((e) => e.type === "tree" && e.path === target.path))
    throw fail("skill.github_not_found");
  const files: { path: string; sha: string; size: number; repoPath: string }[] = [];
  for (const entry of tree.entries) {
    if (!entry.path.startsWith(prefix)) continue;
    const path = entry.path.slice(prefix.length);
    // Nomes ocultos do repositório (`.github/`, `.gitignore`, `.env`) ficam fora da skill.
    if (path.split("/").some((segment) => segment.startsWith("."))) continue;
    if (entry.type === "tree") continue;
    if (entry.mode === "120000") throw fail("skill.symlink");
    if (entry.type !== "blob") throw fail("skill.invalid_path");
    if (typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size < 0)
      throw fail("skill.github_unavailable");
    files.push({ path, sha: entry.sha, size: entry.size, repoPath: entry.path });
  }
  if (files.length > SKILL_LIMITS.maxFiles) throw fail("skill.too_many_files");
  let total = 0;
  for (const file of files) {
    if (file.size > SKILL_LIMITS.fileBytes) throw fail("skill.file_too_large");
    total += file.size;
    if (total > SKILL_LIMITS.maxBytes) throw fail("skill.too_large");
  }
  const root = skillRoot(files.map((f) => f.path));
  const inside = files.map((f) => ({ ...f, path: f.path.slice(root.length) }));
  for (const f of inside) if (f.path !== SKILL_MAIN_FILE) checkSkillPath(f.path);

  // 3. Os arquivos, cada um com tamanho e SHA-1 de blob conferidos.
  const download = async (file: (typeof inside)[number]): Promise<Uint8Array> => {
    const url =
      token === null
        ? `${RAW}/${repoPath}/${sha}/${file.repoPath.split("/").map(encodeURIComponent).join("/")}`
        : `${API}/repos/${repoPath}/git/blobs/${file.sha}`;
    const res = await request(url, token === null ? "*/*" : "application/vnd.github.raw");
    if (!res.ok) throw await statusError(res);
    const content = await readLimited(res, file.size);
    if (!content || content.byteLength !== file.size || gitBlobSha(content) !== file.sha)
      throw fail("skill.github_unavailable");
    return content;
  };
  const contents = new Array<Uint8Array>(inside.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, inside.length) }, async () => {
      while (next < inside.length) {
        const index = next++;
        const file = inside[index];
        if (file) contents[index] = await download(file);
      }
    }),
  );

  if (token !== null) {
    // Um arquivo que contenha o próprio token nunca chega à prévia.
    const needle = new TextEncoder().encode(token);
    if (contents.some((content) => Buffer.from(content).includes(needle))) throw fail("skill.github_unavailable");
  }

  let skillMd: Uint8Array | undefined;
  const others: RawSkillFile[] = [];
  inside.forEach((file, index) => {
    const content = contents[index] ?? new Uint8Array();
    if (file.path === SKILL_MAIN_FILE) skillMd = content;
    else others.push({ path: file.path, content });
  });
  if (!skillMd) throw fail("skill.no_skill_md");
  const pkg = buildSkillPackage(skillMd, others);
  const folder = `${target.path === "" ? "" : target.path}${root === "" ? "" : `${target.path === "" ? "" : "/"}${root.slice(0, -1)}`}`;
  const sourceRef = `${target.owner}/${target.repo}@${sha}${folder === "" ? "" : `:${folder}`}`;
  if (sourceRef.length > MAX_GITHUB_REF_CHARS) throw fail("skill.github_invalid_url");
  return { pkg, sha, sourceRef, private: token !== null };
}
