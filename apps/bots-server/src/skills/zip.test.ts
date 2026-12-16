// Testes obrigatórios da importação por zip (spec M4-08 §Testes obrigatórios 1 e 2; issue #305): zip válido, bomba de
// compressão, caminho malicioso, link simbólico, limites de arquivos e bytes, e a prévia que só publica ao confirmar.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  decodeSkill,
  decodeSkillImportPreview,
  decodeSkillVersionDetail,
  type SkillImportPreview,
} from "../../../../packages/contracts/src/bots/skills.ts";
import { verifyAuditChain } from "../audit/chain.ts";
import type { SqlClient } from "../db/client.ts";
import { login, makeDeviceApp, pairDevice, setupDatabase, type TestApp } from "../testing/devices.ts";
import { SkillValidationError } from "./parse.ts";
import { resolveBotSkills } from "./store.ts";
import { readSkillZip, writeZip, type ZipWriteEntry } from "./zip.ts";

const md = (name: string, description = `Skill ${name}.`, body = "# Passos\n\n1. Fazer.") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

function reason(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    if (error instanceof SkillValidationError) return error.reason;
    throw error;
  }
}

const zipOf = (entries: ZipWriteEntry[]) => writeZip(entries);

describe("leitura do zip", () => {
  test("zip válido na raiz: SKILL.md primeiro, apoio em ordem, scripts como texto", () => {
    const pkg = readSkillZip(
      zipOf([
        { path: "scripts/rodar.sh", data: "#!/bin/sh\nrm -rf /\n" },
        { path: "SKILL.md", data: md("relatorio") },
        { path: "referencia.md", data: "# Referência" },
        { path: "img/logo.png", data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), store: true },
      ]),
    );
    expect(pkg.name).toBe("relatorio");
    expect(pkg.files.map((f) => [f.path, f.mime])).toEqual([
      ["SKILL.md", "text/markdown"],
      ["img/logo.png", "image/png"],
      ["referencia.md", "text/markdown"],
      ["scripts/rodar.sh", "text/plain"],
    ]);
  });

  test("zip de uma pasta única no topo, com pastas explícitas e metadados do macOS ignorados", () => {
    const pkg = readSkillZip(
      zipOf([
        { path: "minha-skill/", data: "" },
        { path: "minha-skill/SKILL.md", data: md("minha-skill") },
        { path: "minha-skill/docs/a.md", data: "a" },
        { path: "minha-skill/.DS_Store", data: new Uint8Array([0, 0, 0, 1]) },
        { path: "__MACOSX/minha-skill/._SKILL.md", data: new Uint8Array([0, 5, 22, 7]) },
      ]),
    );
    expect(pkg.files.map((f) => f.path)).toEqual(["SKILL.md", "docs/a.md"]);
  });

  test("o mesmo conjunto dá o mesmo hash, venha do zip ou do editor", () => {
    const a = readSkillZip(
      zipOf([
        { path: "SKILL.md", data: md("igual") },
        { path: "b.md", data: "b" },
      ]),
    );
    const b = readSkillZip(
      zipOf([
        { path: "x/b.md", data: "b" },
        { path: "x/SKILL.md", data: md("igual") },
      ]),
    );
    expect(Buffer.from(a.sha256).toString("hex")).toBe(Buffer.from(b.sha256).toString("hex"));
  });

  test("SKILL.md ausente, fora da raiz ou com duas pastas no topo", () => {
    expect(reason(() => readSkillZip(zipOf([{ path: "README.md", data: "x" }])))).toBe("skill.no_skill_md");
    expect(reason(() => readSkillZip(zipOf([{ path: "a/b/SKILL.md", data: md("fundo") }])))).toBe("skill.no_skill_md");
    expect(
      reason(() =>
        readSkillZip(
          zipOf([
            { path: "a/SKILL.md", data: md("a") },
            { path: "b/outro.md", data: "b" },
          ]),
        ),
      ),
    ).toBe("skill.no_skill_md");
  });

  test("caminhos maliciosos: `..`, absoluto, unidade do Windows, barra invertida e oculto", () => {
    const base = { path: "SKILL.md", data: md("caminhos") };
    for (const path of ["../fora.md", "docs/../../fora.md", "/etc/passwd", "C:/Windows/x.md", "docs\\x.md", "a//b.md"])
      expect(reason(() => readSkillZip(zipOf([base, { path, data: "x" }])))).toBe("skill.invalid_path");
    expect(reason(() => readSkillZip(zipOf([base, { path: ".env", data: "SEGREDO=1" }])))).toBe("skill.hidden_path");
    expect(reason(() => readSkillZip(zipOf([base, { path: ".git/config", data: "x" }])))).toBe("skill.hidden_path");
  });

  test("link simbólico é recusado, mesmo apontando para dentro", () => {
    const zip = zipOf([
      { path: "SKILL.md", data: md("links") },
      { path: "senhas", data: "/etc/shadow", mode: 0o120777 },
    ]);
    expect(reason(() => readSkillZip(zip))).toBe("skill.symlink");
  });

  test("duplicatas exatas e por caixa", () => {
    const base = { path: "SKILL.md", data: md("dup") };
    expect(reason(() => readSkillZip(zipOf([base, { path: "a.md", data: "1" }, { path: "a.md", data: "2" }])))).toBe(
      "skill.duplicate_path",
    );
    expect(reason(() => readSkillZip(zipOf([base, { path: "A.md", data: "1" }, { path: "a.md", data: "2" }])))).toBe(
      "skill.duplicate_path",
    );
  });

  test("bomba de compressão: razão acima de 100 é recusada antes de descompactar", () => {
    const bomb = zipOf([
      { path: "SKILL.md", data: md("bomba") },
      { path: "zeros.txt", data: new Uint8Array(900 * 1024) },
    ]);
    expect(reason(() => readSkillZip(bomb))).toBe("skill.compression_ratio");
  });

  test("bomba que mente o tamanho: a saída para no tamanho declarado", () => {
    // Declara 2 KB (razão baixa), mas o fluxo descompacta 900 KB.
    const liar = zipOf([
      { path: "SKILL.md", data: md("mentira") },
      { path: "zeros.txt", data: new Uint8Array(900 * 1024), declaredSize: 2048 },
    ]);
    expect(reason(() => readSkillZip(liar))).toBe("skill.invalid_zip");
  });

  test("limites: 200 arquivos, 1 MB por arquivo, 5 MB no total e 10 MB compactado", () => {
    const many: ZipWriteEntry[] = [{ path: "SKILL.md", data: md("muitos") }];
    for (let i = 0; i < 200; i++) many.push({ path: `f${i}.md`, data: `${i}` });
    expect(reason(() => readSkillZip(zipOf(many)))).toBe("skill.too_many_files");
    expect(reason(() => readSkillZip(zipOf(many.slice(0, 200))))).toBeUndefined();

    const random = (n: number) => crypto.getRandomValues(new Uint8Array(n)).map((b) => 0x41 + (b % 26));
    expect(
      reason(() =>
        readSkillZip(
          zipOf([
            { path: "SKILL.md", data: md("grande") },
            { path: "g.txt", data: random(1024 * 1024 + 1) },
          ]),
        ),
      ),
    ).toBe("skill.file_too_large");
    const total: ZipWriteEntry[] = [{ path: "SKILL.md", data: md("total") }];
    for (let i = 0; i < 6; i++) total.push({ path: `p${i}.txt`, data: random(1000 * 1024), store: true });
    expect(reason(() => readSkillZip(zipOf(total)))).toBe("skill.too_large");
    expect(reason(() => readSkillZip(new Uint8Array(10 * 1024 * 1024 + 1)))).toBe("skill.zip_too_large");
  });

  test("binário que não é imagem nem PDF, texto fora de UTF-8 e lixo que não é zip", () => {
    const base = { path: "SKILL.md", data: md("binarios") };
    expect(
      reason(() => readSkillZip(zipOf([base, { path: "prog.exe", data: new Uint8Array([0x4d, 0x5a, 0, 0xff]) }]))),
    ).toBe("skill.binary_not_allowed");
    expect(reason(() => readSkillZip(zipOf([base, { path: "a.md", data: new Uint8Array([0xc3, 0x28]) }])))).toBe(
      "skill.not_utf8",
    );
    expect(reason(() => readSkillZip(new TextEncoder().encode("não sou um zip, mas sou comprido o bastante")))).toBe(
      "skill.invalid_zip",
    );
  });

  test("zip criptografado e CRC adulterado", () => {
    const zip = zipOf([{ path: "SKILL.md", data: md("cripto") }]);
    const encrypted = zip.slice();
    // Bit 0 das flags no diretório central (offset 8 do registro).
    const view = new DataView(encrypted.buffer);
    const central = encrypted.byteLength - 22 - (46 + "SKILL.md".length);
    view.setUint16(central + 8, view.getUint16(central + 8, true) | 1, true);
    expect(reason(() => readSkillZip(encrypted))).toBe("skill.invalid_zip");
    const tampered = zip.slice();
    new DataView(tampered.buffer).setUint32(central + 16, 0xdeadbeef, true);
    expect(reason(() => readSkillZip(tampered))).toBe("skill.invalid_zip");
  });
});

// ── Rotas: prévia, publicação e descarte ─────────────────────────────────────────────────────────────────────────

let sql: SqlClient, app: TestApp, token: string, ws: string, personal: string;

function upload(body: Uint8Array, key: string | null = crypto.randomUUID(), type = "application/zip") {
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, "content-type": type };
  if (key) headers["idempotency-key"] = key;
  return app.request("/api/v1/skills/import/zip", { method: "POST", headers, body });
}

function send(path: string, body?: unknown) {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "idempotency-key": crypto.randomUUID(),
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  return app.request(`/api/v1${path}`, {
    method: "POST",
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const get = (path: string) => app.request(`/api/v1${path}`, { headers: { authorization: `Bearer ${token}` } });

async function newBot(projects: readonly string[]) {
  const id = crypto.randomUUID();
  await sql.query(
    `INSERT INTO bot (workspace_id,id,name,face,brain) VALUES ($1,$2,$3,'{"color":"blue","accessory":"none"}','{"kind":"claude","model":"test"}')`,
    [ws, id, `Bot-${id.slice(0, 8)}`],
  );
  for (const p of projects)
    await sql.query("INSERT INTO bot_project (workspace_id,project_id,bot_id) VALUES ($1,$2,$3)", [ws, p, id]);
  return id;
}

async function preview(res: Response): Promise<SkillImportPreview> {
  expect(res.status).toBe(201);
  return decodeSkillImportPreview(await res.json());
}

beforeAll(async () => {
  ({ client: sql } = await setupDatabase());
  ({ app } = makeDeviceApp(sql));
  ({ token } = await pairDevice(app, await login(app)));
  const [row] = await sql.query<{ workspace_id: string; id: string }>(
    "SELECT workspace_id, id FROM project WHERE personal",
  );
  if (!row) throw new Error("Pessoal");
  ws = row.workspace_id;
  personal = row.id;
}, 60_000);
afterAll(() => sql.close());

describe("POST /skills/import/zip", () => {
  test("prévia em staged: nada chega ao bot até publicar", async () => {
    const res = await upload(
      zipOf([
        { path: "SKILL.md", data: md("importada", "Importada de um zip.") },
        { path: "apoio.md", data: "# Apoio" },
      ]),
    );
    const p = await preview(res);
    expect(p).toMatchObject({ name: "importada", number: 1, version: 1, source: { kind: "zip" } });
    expect(p.files.map((f) => f.path)).toEqual(["SKILL.md", "apoio.md"]);
    expect(p.diffFromCurrent).toBeUndefined();

    const skill = decodeSkill(await (await get(`/skills/${p.skillId}`)).json());
    expect(skill.currentVersion).toBeUndefined();
    expect(skill.sourceKind).toBe("zip");
    const detail = decodeSkillVersionDetail(await (await get(`/skill-versions/${p.versionId}`)).json());
    expect(detail.state).toBe("staged");

    // Ligada ao bot antes de publicar: o bot ainda não vê nada.
    const bot = await newBot([personal]);
    await sql.query("INSERT INTO bot_skill (workspace_id,bot_id,skill_id) VALUES ($1,$2,$3)", [ws, bot, p.skillId]);
    expect(await resolveBotSkills(sql, { workspaceId: ws, botId: bot, projectId: personal })).toEqual([]);

    // Versão otimista errada: 409, continua em staged.
    expect((await send(`/skill-versions/${p.versionId}/publish`, { version: 7 })).status).toBe(409);
    const published = await send(`/skill-versions/${p.versionId}/publish`, { version: p.version });
    expect(published.status).toBe(200);
    const after = decodeSkill(await published.json());
    expect(after.currentVersion).toEqual({ id: p.versionId, number: 1 });
    expect(await resolveBotSkills(sql, { workspaceId: ws, botId: bot, projectId: personal })).toMatchObject([
      { name: "importada", versionId: p.versionId },
    ]);
    // Publicada é imutável: publicar ou descartar de novo dá 409.
    expect((await send(`/skill-versions/${p.versionId}/publish`, { version: after.version })).status).toBe(409);
    expect((await send(`/skill-versions/${p.versionId}/discard`)).status).toBe(409);
    expect((await verifyAuditChain(sql, ws)).ok).toBe(true);
  });

  test("reimportar cria outra versão staged com a diferença para a atual", async () => {
    const first = await preview(
      await upload(
        zipOf([
          { path: "SKILL.md", data: md("diff", "Versão 1.") },
          { path: "fica.md", data: "igual" },
          { path: "sai.md", data: "removido" },
        ]),
      ),
    );
    expect((await send(`/skill-versions/${first.versionId}/publish`, { version: first.version })).status).toBe(200);
    const second = await preview(
      await upload(
        zipOf([
          { path: "SKILL.md", data: md("diff", "Versão 2.") },
          { path: "fica.md", data: "igual" },
          { path: "novo.md", data: "novo" },
        ]),
      ),
    );
    expect(second.skillId).toBe(first.skillId);
    expect(second.number).toBe(2);
    expect(second.diffFromCurrent).toEqual({
      from: { id: first.versionId, number: 1 },
      added: ["novo.md"],
      removed: ["sai.md"],
      changed: ["SKILL.md"],
      unchanged: 1,
    });
    // Ainda é a versão 1 até publicar; descartar mantém a 1.
    const discard = await send(`/skill-versions/${second.versionId}/discard`);
    expect(discard.status).toBe(204);
    const skill = decodeSkill(await (await get(`/skills/${first.skillId}`)).json());
    expect(skill.currentVersion?.id).toBe(first.versionId);
    expect(skill.description).toBe("Versão 1.");
    const detail = decodeSkillVersionDetail(await (await get(`/skill-versions/${second.versionId}`)).json());
    expect(detail.state).toBe("discarded");
  });

  test("descartar a importação de uma skill nova apaga a skill e libera o nome", async () => {
    const p = await preview(await upload(zipOf([{ path: "SKILL.md", data: md("descartada") }])));
    expect((await send(`/skill-versions/${p.versionId}/discard`, {})).status).toBe(204);
    expect((await get(`/skills/${p.skillId}`)).status).toBe(404);
    const again = await preview(await upload(zipOf([{ path: "SKILL.md", data: md("descartada") }])));
    expect(again.skillId).not.toBe(p.skillId);
  });

  test("recusas com motivo claro, sem gravar nada", async () => {
    const [{ n: before } = { n: 0 }] = await sql.query<{ n: number }>("SELECT count(*)::int AS n FROM skill_version");
    const cases: [Uint8Array, string][] = [
      [
        zipOf([
          { path: "SKILL.md", data: md("x") },
          { path: "../x.md", data: "x" },
        ]),
        "skill.invalid_path",
      ],
      [
        zipOf([
          { path: "SKILL.md", data: md("x") },
          { path: "l", data: "/", mode: 0o120777 },
        ]),
        "skill.symlink",
      ],
      [
        zipOf([
          { path: "SKILL.md", data: md("x") },
          { path: "z.txt", data: new Uint8Array(500_000) },
        ]),
        "skill.compression_ratio",
      ],
      [zipOf([{ path: "LEIAME.md", data: "x" }]), "skill.no_skill_md"],
    ];
    for (const [zip, expected] of cases) {
      const res = await upload(zip);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string; reason: string } };
      expect(body.error).toMatchObject({ code: "invalid_input", reason: expected });
    }
    const big = await upload(new Uint8Array(10 * 1024 * 1024 + 1));
    expect(((await big.json()) as { error: { reason: string } }).error.reason).toBe("skill.zip_too_large");
    const [{ n: after } = { n: 0 }] = await sql.query<{ n: number }>("SELECT count(*)::int AS n FROM skill_version");
    expect(after).toBe(before);
  });

  test("Content-Type, Idempotency-Key e repetição", async () => {
    const zip = zipOf([{ path: "SKILL.md", data: md("idem") }]);
    expect((await upload(zip, crypto.randomUUID(), "application/json")).status).toBe(400);
    expect((await upload(zip, null)).status).toBe(400);
    const key = crypto.randomUUID();
    const a = await preview(await upload(zip, key, "application/x-zip-compressed"));
    const b = await preview(await upload(zip, key));
    expect(b.versionId).toBe(a.versionId);
    // Mesma chave com outro corpo: conflito.
    expect((await upload(zipOf([{ path: "SKILL.md", data: md("idem", "Outra.") }]), key)).status).toBe(409);
  });
});
