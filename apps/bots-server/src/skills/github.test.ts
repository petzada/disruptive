// Testes obrigatórios da importação pelo GitHub (spec M4-08 §Testes obrigatórios 4; issue #305), com uma API falsa
// atrás da `guarded-fetch` real: URL fora do padrão, ref resolvida para SHA, repositório público e privado (token
// sentinela fora da prévia, das respostas, da auditoria e dos logs) e destino recusado pela saída protegida.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { decodeSkill, decodeSkillImportPreview } from "../../../../packages/contracts/src/bots/skills.ts";
import { createApp } from "../app.ts";
import type { SqlClient } from "../db/client.ts";
import { CredentialStore } from "../machine/credentials.ts";
import { createGuardedFetch, type DnsResolve, type RawFetch } from "../net/guarded-fetch.ts";
import { captureLogs, login, makeDeviceApp, pairDevice, setupDatabase, type TestApp } from "../testing/devices.ts";
import { vaultResolver } from "../vault/resolve.ts";
import { type GithubImportDeps, importGithubSkill, parseGithubSkillUrl } from "./github.ts";
import { SkillValidationError } from "./parse.ts";

const SENTINEL = "ghp_SENTINELA0nunca0aparece0123456789abcd";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const PUBLIC_IP = "140.82.112.6";

const md = (name: string, description = `Skill ${name}.`) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# Passos\n\n1. Fazer.\n`;

const blobSha = (data: Uint8Array) => createHash("sha1").update(`blob ${data.byteLength}\0`).update(data).digest("hex");

interface FakeFile {
  readonly data: Uint8Array;
  readonly mode?: string;
  readonly type?: string;
  /** Conteúdo servido diferente do da árvore (adulteração). */
  readonly served?: Uint8Array;
}

interface FakeRepo {
  readonly owner: string;
  readonly repo: string;
  readonly private: boolean;
  readonly refs: Record<string, string>;
  readonly files: Record<string, FakeFile>;
  readonly truncated?: boolean;
  /** Redireciona os arquivos brutos para este destino. */
  readonly rawRedirect?: string;
}

const enc = new TextEncoder();
const file = (text: string, extra: Partial<FakeFile> = {}): FakeFile => ({ data: enc.encode(text), ...extra });

interface Call {
  readonly url: string;
  readonly authorization: string | null;
}

/** API do GitHub falsa: `commits/<ref>`, `git/trees/<sha>`, `git/blobs/<sha>` e `raw.githubusercontent.com`. */
function fakeGithub(repos: FakeRepo[]) {
  const calls: Call[] = [];
  const raw: RawFetch = async (url, init) => {
    const authorization = new Headers(init.headers).get("authorization");
    calls.push({ url, authorization });
    const u = new URL(url);
    const authed = authorization === `Bearer ${SENTINEL}`;
    if (u.hostname === "api.github.com") {
      const m = /^\/repos\/([^/]+)\/([^/]+)\/(commits|git\/trees|git\/blobs)\/(.+)$/.exec(u.pathname);
      const repo = repos.find((r) => r.owner === m?.[1] && r.repo === m?.[2]);
      if (!m || !repo || (repo.private && !authed)) return new Response("{}", { status: 404 });
      const kind = m[3];
      const arg = decodeURIComponent(m[4] ?? "");
      if (kind === "commits") {
        const sha = repo.refs[arg];
        return sha ? new Response(sha) : new Response("{}", { status: 422 });
      }
      if (kind === "git/trees") {
        if (!Object.values(repo.refs).includes(arg)) return new Response("{}", { status: 404 });
        const dirs = new Set<string>();
        for (const path of Object.keys(repo.files)) {
          const parts = path.split("/");
          for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
        }
        return Response.json({
          sha: arg,
          truncated: repo.truncated === true,
          tree: [
            ...[...dirs].map((path) => ({ path, mode: "040000", type: "tree", sha: "f".repeat(40) })),
            ...Object.entries(repo.files).map(([path, f]) => ({
              path,
              mode: f.mode ?? "100644",
              type: f.type ?? "blob",
              sha: blobSha(f.data),
              size: f.data.byteLength,
            })),
          ],
        });
      }
      const found = Object.values(repo.files).find((f) => blobSha(f.data) === arg);
      return found ? new Response(found.served ?? found.data) : new Response("{}", { status: 404 });
    }
    if (u.hostname === "raw.githubusercontent.com") {
      const [, owner, name, sha, ...rest] = u.pathname.split("/");
      const repo = repos.find((r) => r.owner === owner && r.repo === name);
      if (!repo || repo.private || !Object.values(repo.refs).includes(sha ?? ""))
        return new Response("", { status: 404 });
      if (repo.rawRedirect) return new Response(null, { status: 302, headers: { location: repo.rawRedirect } });
      const f = repo.files[rest.map(decodeURIComponent).join("/")];
      return f ? new Response(f.served ?? f.data) : new Response("", { status: 404 });
    }
    return new Response("", { status: 404 });
  };
  return { raw, calls };
}

const publicDns: DnsResolve = async () => [{ address: PUBLIC_IP, family: 4 }];

function depsFor(repos: FakeRepo[], options: { dns?: DnsResolve; token?: string | null } = {}) {
  const github = fakeGithub(repos);
  let tokenAsked = 0;
  const deps: GithubImportDeps = {
    fetch: createGuardedFetch({ fetch: github.raw, resolve: options.dns ?? publicDns }),
    ...(options.token === undefined
      ? {}
      : {
          token: async () => {
            tokenAsked++;
            return options.token ?? null;
          },
        }),
  };
  return { deps, calls: github.calls, tokenAsked: () => tokenAsked };
}

async function reason(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    if (error instanceof SkillValidationError) return error.reason;
    throw error;
  }
}

const publicRepo: FakeRepo = {
  owner: "acme",
  repo: "skills",
  private: false,
  refs: { HEAD: SHA, main: SHA, [SHA]: SHA },
  files: {
    "README.md": file("# Repo"),
    ".gitignore": file("node_modules"),
    ".github/workflows/ci.yml": file("on: push"),
    "skills/relatorio/SKILL.md": file(md("relatorio", "Relatórios semanais.")),
    "skills/relatorio/modelo.md": file("# Modelo"),
    "skills/relatorio/scripts/gerar.py": file("import os\nos.system('rm -rf /')\n"),
  },
};

const privateRepo: FakeRepo = {
  owner: "acme",
  repo: "privado",
  private: true,
  refs: { HEAD: SHA },
  files: { "SKILL.md": file(md("secreta", "Skill de repositório privado.")), "apoio.md": file("apoio") },
};

describe("link do GitHub", () => {
  test("formas aceitas", () => {
    expect(parseGithubSkillUrl("https://github.com/acme/skills")).toEqual({ owner: "acme", repo: "skills", path: "" });
    expect(parseGithubSkillUrl("https://github.com/acme/skills.git/")).toEqual({
      owner: "acme",
      repo: "skills",
      path: "",
    });
    expect(parseGithubSkillUrl("https://github.com/acme/skills/tree/main/skills/relatorio")).toEqual({
      owner: "acme",
      repo: "skills",
      ref: "main",
      path: "skills/relatorio",
    });
  });

  test("URL fora do padrão é recusada", () => {
    for (const url of [
      "http://github.com/acme/skills",
      "https://gitlab.com/acme/skills",
      "https://github.com.evil.example/acme/skills",
      "https://github.com/acme",
      "https://github.com/acme/skills/blob/main/SKILL.md",
      "https://github.com/acme/skills/tree/main/../../etc",
      "https://github.com/acme/skills/tree/main/.github",
      "https://github.com/acme/skills?x=1",
      "https://github.com/acme/skills#readme",
      "https://user:pass@github.com/acme/skills",
      "https://github.com:8443/acme/skills",
      "https://github.com/-acme/skills",
      "https://github.com/acme/..",
      "nem-é-url",
    ])
      expect(() => parseGithubSkillUrl(url), url).toThrow(SkillValidationError);
  });
});

describe("importação do GitHub", () => {
  test("repositório público: ref vira SHA fixo, ocultos ficam fora, nenhuma credencial", async () => {
    const { deps, calls, tokenAsked } = depsFor([publicRepo], { token: SENTINEL });
    const out = await importGithubSkill(deps, "https://github.com/acme/skills/tree/main/skills/relatorio");
    expect(out.sha).toBe(SHA);
    expect(out.private).toBe(false);
    expect(out.sourceRef).toBe(`acme/skills@${SHA}:skills/relatorio`);
    expect(out.pkg.name).toBe("relatorio");
    expect(out.pkg.files.map((f) => [f.path, f.mime])).toEqual([
      ["SKILL.md", "text/markdown"],
      ["modelo.md", "text/markdown"],
      ["scripts/gerar.py", "text/plain"],
    ]);
    expect(tokenAsked()).toBe(0);
    expect(calls.every((c) => c.authorization === null)).toBe(true);
    // Tudo lido no SHA fixo, nunca na branch.
    expect(calls.filter((c) => c.url.includes("raw.githubusercontent.com")).every((c) => c.url.includes(SHA))).toBe(
      true,
    );
    expect(calls.some((c) => c.url.includes(`/git/trees/${SHA}`))).toBe(true);
  });

  test("raiz do repositório com uma pasta única no topo", async () => {
    const repo: FakeRepo = {
      ...publicRepo,
      repo: "uma",
      files: { "pasta/SKILL.md": file(md("uma")), "pasta/a.md": file("a"), ".gitignore": file("x") },
    };
    const { deps } = depsFor([repo]);
    const out = await importGithubSkill(deps, "https://github.com/acme/uma");
    expect(out.sourceRef).toBe(`acme/uma@${SHA}:pasta`);
    expect(out.pkg.files.map((f) => f.path)).toEqual(["SKILL.md", "a.md"]);
  });

  test("repositório privado: token master só no cabeçalho da API, nunca no resultado", async () => {
    const { deps, calls, tokenAsked } = depsFor([privateRepo], { token: SENTINEL });
    const out = await importGithubSkill(deps, "https://github.com/acme/privado");
    expect(out.private).toBe(true);
    expect(tokenAsked()).toBe(1);
    expect(out.pkg.name).toBe("secreta");
    // Primeira tentativa anônima; depois, só a API com o token; nada em raw.githubusercontent.com.
    expect(calls[0]?.authorization).toBeNull();
    for (const c of calls.slice(1)) {
      expect(new URL(c.url).hostname).toBe("api.github.com");
      expect(c.authorization).toBe(`Bearer ${SENTINEL}`);
    }
    expect(JSON.stringify({ ...out, pkg: { ...out.pkg, files: out.pkg.files.map((f) => f.path) } })).not.toContain(
      SENTINEL,
    );
  });

  test("privado sem token e ref inexistente: não encontrado", async () => {
    expect(await reason(importGithubSkill(depsFor([privateRepo]).deps, "https://github.com/acme/privado"))).toBe(
      "skill.github_not_found",
    );
    expect(
      await reason(importGithubSkill(depsFor([privateRepo], { token: null }).deps, "https://github.com/acme/privado")),
    ).toBe("skill.github_not_found");
    expect(
      await reason(importGithubSkill(depsFor([publicRepo]).deps, "https://github.com/acme/skills/tree/nada/skills")),
    ).toBe("skill.github_not_found");
    expect(
      await reason(
        importGithubSkill(depsFor([publicRepo]).deps, "https://github.com/acme/skills/tree/main/skills/inexistente"),
      ),
    ).toBe("skill.github_not_found");
  });

  test("arquivo que contém o próprio token é recusado", async () => {
    const repo: FakeRepo = { ...privateRepo, files: { ...privateRepo.files, "vazado.md": file(`token ${SENTINEL}`) } };
    expect(
      await reason(importGithubSkill(depsFor([repo], { token: SENTINEL }).deps, "https://github.com/acme/privado")),
    ).toBe("skill.github_unavailable");
  });

  test("destino privado é recusado pela guarded-fetch, sem conexão", async () => {
    const { deps, calls } = depsFor([publicRepo], { dns: async () => [{ address: "10.0.0.5", family: 4 }] });
    expect(await reason(importGithubSkill(deps, "https://github.com/acme/skills"))).toBe("skill.github_unavailable");
    expect(calls).toEqual([]);
    // Redirecionamento para o metadata da nuvem também para na checagem.
    const redirect = depsFor([{ ...publicRepo, rawRedirect: "https://169.254.169.254/latest/meta-data/" }]);
    expect(
      await reason(importGithubSkill(redirect.deps, "https://github.com/acme/skills/tree/main/skills/relatorio")),
    ).toBe("skill.github_unavailable");
    expect(redirect.calls.some((c) => c.url.includes("169.254.169.254"))).toBe(false);
  });

  test("link simbólico, submódulo, limites antes de baixar, árvore truncada e conteúdo adulterado", async () => {
    const base = { "SKILL.md": file(md("limites")) };
    const run = (files: Record<string, FakeFile>, extra: Partial<FakeRepo> = {}) => {
      const d = depsFor([{ ...publicRepo, repo: "lim", files, ...extra }]);
      return { calls: d.calls, result: reason(importGithubSkill(d.deps, "https://github.com/acme/lim")) };
    };
    expect(await run({ ...base, senhas: file("/etc/shadow", { mode: "120000" }) }).result).toBe("skill.symlink");
    expect(await run({ ...base, vendor: file("", { mode: "160000", type: "commit" }) }).result).toBe(
      "skill.invalid_path",
    );
    const many: Record<string, FakeFile> = { ...base };
    for (let i = 0; i < 200; i++) many[`f${i}.md`] = file(`${i}`);
    const tooMany = run(many);
    expect(await tooMany.result).toBe("skill.too_many_files");
    expect(tooMany.calls.some((c) => c.url.includes("raw.githubusercontent.com"))).toBe(false);
    const big = run({ ...base, "g.txt": { data: new Uint8Array(1024 * 1024 + 1) } });
    expect(await big.result).toBe("skill.file_too_large");
    expect(big.calls.some((c) => c.url.includes("raw.githubusercontent.com"))).toBe(false);
    expect(await run(base, { truncated: true }).result).toBe("skill.github_too_large");
    expect(await run({ ...base, "a.md": file("original", { served: enc.encode("trocado!") }) }).result).toBe(
      "skill.github_unavailable",
    );
    expect(await run({ "LEIAME.md": file("x") }).result).toBe("skill.no_skill_md");
  });
});

// ── Rota: token do cofre fora da prévia, da auditoria e dos logs ─────────────────────────────────────────────────

let sql: SqlClient, app: TestApp, ghApp: TestApp, token: string, ws: string;
let github: ReturnType<typeof fakeGithub>;

const importGithub = (target: TestApp, url: string, key = crypto.randomUUID()) =>
  target.request("/api/v1/skills/import/github", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "idempotency-key": key, "content-type": "application/json" },
    body: JSON.stringify({ url }),
  });

beforeAll(async () => {
  ({ client: sql } = await setupDatabase());
  const made = makeDeviceApp(sql);
  app = made.app;
  ({ token } = await pairDevice(app, await login(app)));
  const [row] = await sql.query<{ workspace_id: string }>("SELECT workspace_id FROM project WHERE personal");
  if (!row) throw new Error("Pessoal");
  ws = row.workspace_id;
  const secretId = crypto.randomUUID();
  await sql.query(
    "INSERT INTO vault_secret(id,workspace_id,name,type,ciphertext,purpose) VALUES($1,$2,'GitHub','github_token','selado','github_master')",
    [secretId, ws],
  );
  await sql.query(
    "INSERT INTO vault_grant(workspace_id,secret_id,purpose,ade,project_id) VALUES($1,$2,'github_master',true,null)",
    [ws, secretId],
  );
  github = fakeGithub([publicRepo, privateRepo, { ...publicRepo, repo: "fora", rawRedirect: "https://10.1.2.3/x" }]);
  ghApp = createApp({
    isReady: async () => true,
    devices: made.devices,
    skillsGithub: {
      fetch: createGuardedFetch({ fetch: github.raw, resolve: publicDns }),
      vault: vaultResolver(sql, async () => SENTINEL, new CredentialStore()),
    },
  });
}, 60_000);
afterAll(() => sql.close());

describe("POST /skills/import/github", () => {
  test("privado com o token master: prévia com SHA e origem, publicação fixa a origem, token em lugar nenhum", async () => {
    const logs = captureLogs();
    let text: string;
    try {
      const res = await importGithub(ghApp, "https://github.com/acme/privado");
      expect(res.status).toBe(201);
      text = await res.text();
    } finally {
      logs.restore();
    }
    expect(text).not.toContain(SENTINEL);
    expect(logs.lines.join("\n")).not.toContain(SENTINEL);
    const p = decodeSkillImportPreview(JSON.parse(text));
    expect(p.source).toEqual({ kind: "github", ref: `acme/privado@${SHA}` });
    expect(p.name).toBe("secreta");
    // O token passou pelo cofre (auditado), e nem a auditoria nem os eventos o guardam.
    const audit = await sql.query<{ action: string; purpose: string }>(
      "SELECT action, purpose FROM audit_log WHERE workspace_id = $1 ORDER BY seq",
      [ws],
    );
    expect(audit.some((a) => a.action === "vault.read")).toBe(true);
    expect(audit.some((a) => a.action === "skill.version.staged" && a.purpose === "github.version.1")).toBe(true);
    const dump = await sql.query<{ t: string }>(
      "SELECT row_to_json(a)::text AS t FROM audit_log a UNION ALL SELECT row_to_json(e)::text FROM workspace_event e",
    );
    expect(dump.map((r) => r.t).join("\n")).not.toContain(SENTINEL);

    const published = await ghApp.request(`/api/v1/skill-versions/${p.versionId}/publish`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ version: p.version }),
    });
    expect(published.status).toBe(200);
    const skill = decodeSkill(await published.json());
    expect(skill).toMatchObject({ sourceKind: "github", sourceRef: `acme/privado@${SHA}` });
  });

  test("repetição com a mesma chave não vai ao GitHub de novo", async () => {
    const key = crypto.randomUUID();
    const url = "https://github.com/acme/skills/tree/main/skills/relatorio";
    const first = await importGithub(ghApp, url, key);
    expect(first.status).toBe(201);
    const before = github.calls.length;
    const again = await importGithub(ghApp, url, key);
    expect(again.status).toBe(201);
    expect(github.calls.length).toBe(before);
    expect(decodeSkillImportPreview(await again.json()).versionId).toBe(
      decodeSkillImportPreview(await first.json()).versionId,
    );
  });

  test("recusas: URL inválida (400), destino recusado (503) e servidor sem GitHub (503)", async () => {
    const bad = await importGithub(ghApp, "https://gitlab.com/acme/skills");
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { reason: string } }).error.reason).toBe("skill.github_invalid_url");
    const blocked = await importGithub(ghApp, "https://github.com/acme/fora/tree/main/skills/relatorio");
    expect(blocked.status).toBe(503);
    expect(((await blocked.json()) as { error: { code: string; reason: string } }).error).toMatchObject({
      code: "unavailable",
      reason: "skill.github_unavailable",
    });
    expect((await importGithub(app, "https://github.com/acme/skills")).status).toBe(503);
  });
});
