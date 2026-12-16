// Testes obrigatórios de validação de pacote de skill (spec M4-08 §Testes obrigatórios 1; issue #304).
import { describe, expect, test } from "bun:test";
import { SKILL_LIMITS } from "../../../../packages/contracts/src/bots/skills.ts";
import {
  buildEditorPackage,
  buildSkillPackage,
  canonicalSha256,
  checkSkillPath,
  parseSkillMarkdown,
  SkillValidationError,
} from "./parse.ts";

const SKILL =
  "---\nname: relatorio-semanal\ndescription: Monta o relatório semanal do projeto.\n---\n\n# Passos\n\n1. Ler.\n";
const enc = new TextEncoder();

function reason(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    if (error instanceof SkillValidationError) return error.reason;
    throw error;
  }
}

const skillMd = (front: string, body = "Corpo.") => `---\n${front}\n---\n${body}`;

describe("parseSkillMarkdown", () => {
  test("lê nome, descrição, corpo e guarda o frontmatter inteiro", () => {
    const parsed = parseSkillMarkdown(
      "\uFEFF---\r\nname: relatorio\r\ndescription: Faz relatórios.\r\nallowed-tools: [Bash]\r\nmetadata:\r\n  autor: x\r\n---\r\nCorpo\r\n",
    );
    expect(parsed.name).toBe("relatorio");
    expect(parsed.description).toBe("Faz relatórios.");
    expect(parsed.body).toBe("Corpo");
    // Campos extras (inclusive os que pedem permissão) são guardados como dado.
    expect(parsed.frontmatter["allowed-tools"]).toEqual(["Bash"]);
    expect(parsed.frontmatter.metadata).toEqual({ autor: "x" });
  });

  test("YAML inválido cai para a leitura por linhas; booleano ou número valem como texto escrito", () => {
    const parsed = parseSkillMarkdown(skillMd("name: a1\ndescription: Use quando: houver dúvida: sim"));
    expect(parsed.description).toBe("Use quando: houver dúvida: sim");
    expect(parseSkillMarkdown(skillMd("name: x1\ndescription: Yes")).description).toBe("Yes");
  });

  test("frontmatter ausente, vazio ou sem fechamento é recusado", () => {
    expect(reason(() => parseSkillMarkdown("# Só corpo"))).toBe("skill.no_frontmatter");
    expect(reason(() => parseSkillMarkdown("---\nname: a\ndescription: b\n"))).toBe("skill.no_frontmatter");
    expect(reason(() => parseSkillMarkdown("---\n\n---\ncorpo"))).toBe("skill.invalid_frontmatter");
    expect(reason(() => parseSkillMarkdown(skillMd("- a\n- b")))).toBe("skill.invalid_frontmatter");
  });

  test("nome fora do padrão é recusado", () => {
    for (const name of ["", "Relatorio", "-abc", "com espaço", "a_b", "á", "a".repeat(65), '"../x"'])
      expect(reason(() => parseSkillMarkdown(skillMd(`name: ${name}\ndescription: d`)))).toBe("skill.invalid_name");
    expect(reason(() => parseSkillMarkdown(skillMd(`name: ${"a".repeat(64)}\ndescription: d`)))).toBeUndefined();
    expect(reason(() => parseSkillMarkdown(skillMd("description: d")))).toBe("skill.invalid_name");
  });

  test("descrição ausente ou longa demais e corpo vazio ou longo demais são recusados", () => {
    expect(reason(() => parseSkillMarkdown(skillMd("name: a")))).toBe("skill.invalid_description");
    expect(reason(() => parseSkillMarkdown(skillMd(`name: a\ndescription: ${"d".repeat(1025)}`)))).toBe(
      "skill.invalid_description",
    );
    expect(reason(() => parseSkillMarkdown(skillMd(`name: a\ndescription: ${"d".repeat(1024)}`)))).toBeUndefined();
    expect(reason(() => parseSkillMarkdown(skillMd("name: a\ndescription: d", "  \n ")))).toBe("skill.empty_body");
    expect(
      reason(() => parseSkillMarkdown(skillMd("name: a\ndescription: d", "x".repeat(SKILL_LIMITS.bodyChars + 1)))),
    ).toBe("skill.body_too_long");
  });

  test("frontmatter enorme por aliases é recusado", () => {
    const bomb = ["name: a", "description: d", "a: &a [x, x, x, x, x, x, x, x, x, x]"];
    for (let i = 0; i < 8; i++) {
      const [prev, next] = [String.fromCharCode(97 + i), String.fromCharCode(98 + i)];
      bomb.push(`${next}: &${next} [${Array(10).fill(`*${prev}`).join(", ")}]`);
    }
    // Cai para a leitura por linhas, que não expande aliases: fica pequeno e o nome continua lido.
    const parsed = parseSkillMarkdown(skillMd(bomb.join("\n")));
    expect(parsed.name).toBe("a");
    expect(JSON.stringify(parsed.frontmatter).length).toBeLessThan(64 * 1024);
  });
});

describe("caminhos", () => {
  test("aceita caminhos relativos simples", () => {
    for (const path of ["refs/guia.md", "scripts/rodar.sh", "a_b/c-d.e/f.txt", "LEIAME"])
      expect(checkSkillPath(path)).toBe(path);
  });

  test("recusa .., absolutos, barra invertida, vazios e ocultos", () => {
    for (const path of ["../x.md", "a/../b.md", "a/./b.md", "/etc/passwd", "C:/x.md", "a\\b.md", "a//b.md", "", "a/"])
      expect(reason(() => checkSkillPath(path))).toBe("skill.invalid_path");
    for (const path of [".env", ".git/config", "a/.oculto", "a/.."])
      expect(reason(() => checkSkillPath(path))).toBe(path === "a/.." ? "skill.invalid_path" : "skill.hidden_path");
    expect(reason(() => checkSkillPath(`a/${"b".repeat(255)}`))).toBe("skill.invalid_path");
  });
});

describe("buildSkillPackage", () => {
  test("monta o pacote com o SKILL.md primeiro, tipos, tamanhos e hash canônico", () => {
    const pkg = buildEditorPackage(SKILL, [
      { path: "scripts/rodar.sh", content: "#!/bin/sh\nrm -rf /\n" },
      { path: "refs/guia.md", content: "# Guia" },
    ]);
    expect(pkg.name).toBe("relatorio-semanal");
    expect(pkg.files.map((f) => [f.path, f.mime])).toEqual([
      ["SKILL.md", "text/markdown"],
      ["refs/guia.md", "text/markdown"],
      // Script vira texto: nunca é executado.
      ["scripts/rodar.sh", "text/plain"],
    ]);
    expect(pkg.fileCount).toBe(3);
    expect(pkg.totalBytes).toBe(pkg.files.reduce((n, f) => n + f.content.byteLength, 0));
    expect(pkg.sha256.byteLength).toBe(32);
    // A ordem de entrada não muda o hash.
    const again = buildEditorPackage(SKILL, [
      { path: "refs/guia.md", content: "# Guia" },
      { path: "scripts/rodar.sh", content: "#!/bin/sh\nrm -rf /\n" },
    ]);
    expect(Buffer.from(again.sha256).equals(Buffer.from(pkg.sha256))).toBe(true);
    expect(Buffer.from(canonicalSha256(pkg.files)).equals(Buffer.from(pkg.sha256))).toBe(true);
    const changed = buildEditorPackage(SKILL, [{ path: "refs/guia.md", content: "# Guia 2" }]);
    expect(Buffer.from(changed.sha256).equals(Buffer.from(pkg.sha256))).toBe(false);
  });

  test("limite de arquivos conta o SKILL.md", () => {
    const files = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `f${i}.txt`, content: "x" }));
    expect(buildEditorPackage(SKILL, files(SKILL_LIMITS.maxFiles - 1)).fileCount).toBe(SKILL_LIMITS.maxFiles);
    expect(reason(() => buildEditorPackage(SKILL, files(SKILL_LIMITS.maxFiles)))).toBe("skill.too_many_files");
  });

  test("limites de bytes por arquivo e por versão", () => {
    const mb = "x".repeat(SKILL_LIMITS.fileBytes);
    expect(reason(() => buildEditorPackage(SKILL, [{ path: "a.txt", content: `${mb}x` }]))).toBe(
      "skill.file_too_large",
    );
    expect(reason(() => buildEditorPackage(`${SKILL}${mb}`))).toBe("skill.file_too_large");
    const five = Array.from({ length: 5 }, (_, i) => ({ path: `f${i}.txt`, content: mb }));
    expect(reason(() => buildEditorPackage(SKILL, five))).toBe("skill.too_large");
    const fits = Array.from({ length: 4 }, (_, i) => ({ path: `f${i}.txt`, content: mb }));
    expect(buildEditorPackage(SKILL, fits).totalBytes).toBeLessThanOrEqual(SKILL_LIMITS.maxBytes);
  });

  test("caminhos inseguros, ocultos e duplicatas por caixa são recusados", () => {
    expect(reason(() => buildEditorPackage(SKILL, [{ path: "../fora.md", content: "x" }]))).toBe("skill.invalid_path");
    expect(reason(() => buildEditorPackage(SKILL, [{ path: "/abs.md", content: "x" }]))).toBe("skill.invalid_path");
    expect(reason(() => buildEditorPackage(SKILL, [{ path: ".env", content: "x" }]))).toBe("skill.hidden_path");
    expect(
      reason(() =>
        buildEditorPackage(SKILL, [
          { path: "Guia.md", content: "x" },
          { path: "guia.md", content: "y" },
        ]),
      ),
    ).toBe("skill.duplicate_path");
    expect(reason(() => buildEditorPackage(SKILL, [{ path: "skill.md", content: "x" }]))).toBe("skill.duplicate_path");
    expect(
      reason(() =>
        buildEditorPackage(SKILL, [
          { path: "a", content: "x" },
          { path: "a/b.md", content: "y" },
        ]),
      ),
    ).toBe("skill.duplicate_path");
  });

  test("texto precisa ser UTF-8; binário só imagem ou PDF com assinatura certa", () => {
    const md = enc.encode(SKILL);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1]);
    const pdf = enc.encode("%PDF-1.7\n");
    const pkg = buildSkillPackage(md, [
      { path: "img/logo.png", content: png },
      { path: "doc.pdf", content: pdf },
    ]);
    expect(pkg.files.map((f) => f.mime)).toEqual(["text/markdown", "application/pdf", "image/png"]);
    const invalidUtf8 = new Uint8Array([0xc3, 0x28]);
    expect(reason(() => buildSkillPackage(md, [{ path: "a.md", content: invalidUtf8 }]))).toBe("skill.not_utf8");
    expect(reason(() => buildSkillPackage(md, [{ path: "app.exe", content: invalidUtf8 }]))).toBe(
      "skill.binary_not_allowed",
    );
    expect(reason(() => buildSkillPackage(md, [{ path: "x.bin", content: new Uint8Array([1, 0, 2]) }]))).toBe(
      "skill.binary_not_allowed",
    );
    // Extensão de imagem com conteúdo de executável é recusada.
    expect(reason(() => buildSkillPackage(md, [{ path: "logo.png", content: enc.encode("MZ\x90") }]))).toBe(
      "skill.binary_not_allowed",
    );
    expect(reason(() => buildSkillPackage(invalidUtf8))).toBe("skill.not_utf8");
  });
});
