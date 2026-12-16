import { afterEach, describe, expect, test } from "bun:test";
import type { BotsApiRequest, BotsApiResponse } from "@disruptive/desktop";
import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const skills = await import("../src/lib/bots/skills.ts");
const { toBotsError } = await import("../src/lib/bots/errors.ts");
const { toBase64 } = await import("../src/lib/bots/native.ts");
const { createBotsApi, httpBotsApi } = await import("../src/lib/bots/api.ts");
const { botSkillRows } = await import("../src/bots/skills/BotSkills.tsx");
const { rowKeyTarget } = await import("../src/bots/skills/SkillsPage.tsx");
const { mountSkills, mountBotSkills } = await import("./fixtures/skills.tsx");

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const SKILL = id(1);
const V1 = id(11);
const V2 = id(12);
const STAGED = id(13);
const BOT = id(50);
const NOW = "2026-12-16T10:00:00.000Z";

/** Conteúdo hostil: tem que aparecer como texto, nunca virar elemento. */
const HOSTILE = '<script>window.__pwned = true</script><img src=x onerror="window.__pwned = true">';
const md = (name: string, body: string, description = "Revisa PRs com calma.") =>
  `---\nname: ${name}\ndescription: ${description}\nallowed-tools: Bash\n---\n\n${body}\n`;

function skill(extra: Record<string, unknown> = {}) {
  return {
    id: SKILL,
    name: "revisar-pr",
    description: "Revisa PRs com calma.",
    sourceKind: "github",
    sourceRef: "dono/repo@0123456789abcdef0123456789abcdef01234567:skills/revisar-pr",
    currentVersion: { id: V2, number: 2 },
    version: 3,
    updatedAt: NOW,
    ...extra,
  };
}
const other = {
  id: id(2),
  name: "escrever-changelog",
  description: "Escreve o changelog da release.",
  sourceKind: "editor",
  currentVersion: { id: id(21), number: 1 },
  version: 1,
  updatedAt: NOW,
};
const versionInfo = (vid: string, number: number, extra: Record<string, unknown> = {}) => ({
  id: vid,
  skillId: SKILL,
  number,
  state: "published",
  files: [
    { path: "SKILL.md", mime: "text/markdown", bytes: 80 },
    { path: "scripts/run.sh", mime: "text/plain", bytes: 20 },
  ],
  createdAt: NOW,
  ...extra,
});
const detail = (vid: string, number: number, content: string, extra: Record<string, unknown> = {}) => ({
  id: vid,
  skillId: SKILL,
  number,
  state: "published",
  name: "revisar-pr",
  description: "Revisa PRs com calma.",
  frontmatter: { name: "revisar-pr", description: "Revisa PRs com calma.", "allowed-tools": "Bash" },
  content,
  files: [
    { path: "SKILL.md", mime: "text/markdown", bytes: content.length, text: content },
    { path: "scripts/run.sh", mime: "text/plain", bytes: 20, text: "rm -rf / # nunca roda" },
  ],
  createdAt: NOW,
  ...extra,
});

type Handler = (req: BotsApiRequest) => BotsApiResponse | Promise<BotsApiResponse> | undefined;
const ok = (body: unknown, status = 200): BotsApiResponse => ({ status, body });
const fail = (code: string, reason?: string) => {
  throw reason === undefined ? { code } : { code, reason };
};

/** Servidor falso: registra cada pedido e responde pelo `handler`, com padrões para leitura. */
function server(handler: Handler = () => undefined) {
  const calls: BotsApiRequest[] = [];
  const transport = async (req: BotsApiRequest): Promise<BotsApiResponse> => {
    calls.push(req);
    const custom = await handler(req);
    if (custom !== undefined) return custom;
    const path = req.path;
    if (req.method === "GET" && path.startsWith("/skills?")) return ok({ items: [skill(), other], nextCursor: null });
    if (req.method === "GET" && path === `/skills/${SKILL}`) return ok(skill());
    if (req.method === "GET" && path.startsWith(`/skills/${SKILL}/versions`))
      return ok({
        items: [versionInfo(V2, 2), versionInfo(V1, 1, { note: "Primeira <b>versão</b>" })],
        nextCursor: null,
      });
    if (req.method === "GET" && path === `/skill-versions/${V2}`)
      return ok(detail(V2, 2, md("revisar-pr", `Passo novo\n${HOSTILE}`)));
    if (req.method === "GET" && path === `/skill-versions/${V1}`)
      return ok(detail(V1, 1, md("revisar-pr", `Passo antigo\n${HOSTILE}`)));
    throw { code: "not_found" };
  };
  return { calls, transport };
}

const buttons = (root: ParentNode, label: string) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent?.trim() === label);
const button = (root: ParentNode, label: string) => {
  const found = buttons(root, label)[0];
  if (found === undefined) throw new Error(`botão: ${label}`);
  return found;
};
const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.innerHTML = "";
  delete (globalThis as { __pwned?: boolean }).__pwned;
});

describe("regras puras", () => {
  test("validação ao vivo do SKILL.md devolve os motivos do servidor", () => {
    expect(skills.checkSkillDraft(md("revisar-pr", "Faça assim.")).issues).toEqual([]);
    expect(skills.checkSkillDraft(md("revisar-pr", "Faça assim.")).name).toBe("revisar-pr");
    expect(skills.checkSkillDraft("sem cabeçalho").issues).toEqual(["skill.no_frontmatter"]);
    expect(skills.checkSkillDraft("---\nsó texto\n---\ncorpo").issues).toEqual(["skill.invalid_frontmatter"]);
    expect(skills.checkSkillDraft(md("Revisar PR", "x")).issues).toEqual(["skill.invalid_name"]);
    expect(skills.checkSkillDraft(md("ok", "", "")).issues).toEqual(["skill.invalid_description", "skill.empty_body"]);
    expect(skills.checkSkillDraft(md("outro-nome", "x"), "revisar-pr").issues).toEqual(["skill.name_mismatch"]);
    expect(skills.checkSkillDraft(md("ok", "x".repeat(200_001))).issues).toEqual(["skill.body_too_long"]);
    // Bloco `>` no frontmatter, CRLF e BOM.
    expect(
      skills.checkSkillDraft("﻿---\r\nname: ok\r\ndescription: >\r\n  longa\r\n  descrição\r\n---\r\nCorpo").issues,
    ).toEqual([]);
  });

  test("motivos conhecidos viram chave; desconhecidos nunca mostram o texto cru", () => {
    expect(skills.reasonSlug("skill.symlink")).toBe("symlink");
    expect(skills.reasonSlug("skill.github_unavailable")).toBe("github_unavailable");
    expect(skills.reasonSlug("skill.qualquer")).toBe("unknown");
    expect(skills.reasonSlug(undefined)).toBe("unknown");
    expect(toBotsError({ code: "invalid_input", reason: "skill.invalid_name" })).toEqual({
      code: "invalid_input",
      reason: "skill.invalid_name",
    });
    expect(toBotsError({ code: "invalid_input", reason: "Nome inválido: Minha Skill" })).toEqual({
      code: "invalid_input",
    });
  });

  test("busca no alfabeto seguro do proxy, scripts, zip e link do GitHub", () => {
    expect(skills.skillsPath("", false)).toBe("/skills?limit=100");
    expect(skills.skillsPath("  revisão de PR  ", true)).toBe(
      "/skills?query=revisão+de+PR&includeArchived=true&limit=100",
    );
    expect(skills.skillsPath("a%20b <script>", false)).toBe("/skills?query=a+20b+script&limit=100");
    expect(skills.isScriptPath("scripts/run.sh")).toBe(true);
    expect(skills.isScriptPath("tool.PY")).toBe(true);
    expect(skills.isScriptPath("README.md")).toBe(false);
    expect(skills.isScriptPath(".sh")).toBe(false);
    expect(skills.zipProblem({ name: "skill.zip", size: 10, type: "" })).toBeUndefined();
    expect(skills.zipProblem({ name: "skill.tar", size: 10, type: "application/x-tar" })).toBe("skill.invalid_zip");
    expect(skills.zipProblem({ name: "skill.zip", size: 11 * 1024 * 1024, type: "application/zip" })).toBe(
      "skill.zip_too_large",
    );
    expect(skills.looksLikeGithubUrl("https://github.com/dono/repo")).toBe(true);
    expect(skills.looksLikeGithubUrl("https://github.com/dono/repo/tree/main/skills/x")).toBe(true);
    expect(skills.looksLikeGithubUrl("http://github.com/dono/repo")).toBe(false);
    expect(skills.looksLikeGithubUrl("https://gitlab.com/dono/repo")).toBe(false);
    expect(skills.looksLikeGithubUrl("https://github.com/dono")).toBe(false);
    expect(toBase64(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toBe("UEsDBA==");
    expect(rowKeyTarget("ArrowDown", 0, 3)).toBe(1);
    expect(rowKeyTarget("ArrowUp", 0, 3)).toBeUndefined();
    expect(rowKeyTarget("End", 0, 3)).toBe(2);
    expect(rowKeyTarget("Home", 2, 3)).toBe(0);
    expect(rowKeyTarget("Enter", 0, 3)).toBeUndefined();
  });

  test("linhas do bot: ligadas primeiro pelo estado do servidor, arquivadas só quando ligadas", () => {
    const rows = botSkillRows(
      [
        {
          skillId: id(3),
          name: "antiga",
          description: "d",
          enabled: true,
          archivedAt: NOW,
          version: 2,
          addedAt: NOW,
        },
      ],
      [skill() as never, other as never, { ...other, id: id(4), name: "zz", archivedAt: NOW } as never],
    );
    expect(rows.map((row) => [row.name, row.bound !== undefined, row.archived])).toEqual([
      ["antiga", true, true],
      ["escrever-changelog", false, false],
      ["revisar-pr", false, false],
    ]);
  });

  test("API: PUT, Idempotency-Key em toda mutação, versão otimista e o zip binário", async () => {
    const { calls, transport } = server((req) => {
      if (req.method === "GET") return undefined;
      if (req.path.startsWith("/skills/import/")) return ok(preview(), 201);
      if (req.path.startsWith("/bots/")) return ok(bound(), 200);
      return ok(skill(), 200);
    });
    const api = createBotsApi(transport).skills;
    if (api === undefined) throw new Error("api");
    const current = skill() as never;
    await api.create(md("nova", "x"));
    await api.addVersion(current, {
      content: md("revisar-pr", "y"),
      files: [{ path: "a.txt", content: "a" }],
      note: " ok ",
    });
    await api.setCurrent(current, V1);
    await api.archive(current, true);
    await api.importZip(new Uint8Array([0x50, 0x4b]));
    await api.importGithub(" https://github.com/dono/repo ");
    await api.publish({ versionId: STAGED, version: 4 });
    await api.putBotSkill(BOT, SKILL, { enabled: true });
    await api.putBotSkill(BOT, SKILL, { current: bound() as never, enabled: true, pinnedVersionId: V1 });
    const mutations = calls.filter((c) => c.method !== "GET");
    expect(mutations.every((c) => typeof c.idempotencyKey === "string" && c.idempotencyKey.length === 36)).toBe(true);
    expect(mutations.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /skills",
      `POST /skills/${SKILL}/versions`,
      `POST /skills/${SKILL}/current`,
      `PATCH /skills/${SKILL}`,
      "POST /skills/import/zip",
      "POST /skills/import/github",
      `POST /skill-versions/${STAGED}/publish`,
      `PUT /bots/${BOT}/skills/${SKILL}`,
      `PUT /bots/${BOT}/skills/${SKILL}`,
    ]);
    expect(mutations[1]?.body).toEqual({
      version: 3,
      content: md("revisar-pr", "y"),
      files: [{ path: "a.txt", content: "a" }],
      note: "ok",
    });
    expect(mutations[2]?.body).toEqual({ version: 3, versionId: V1 });
    expect(mutations[3]?.body).toEqual({ version: 3, archived: true });
    expect(mutations[4]?.zip).toEqual(new Uint8Array([0x50, 0x4b]));
    expect(mutations[4]?.body).toBeUndefined();
    expect(mutations[5]?.body).toEqual({ url: "https://github.com/dono/repo" });
    expect(mutations[6]?.body).toEqual({ version: 4 });
    expect(mutations[7]?.body).toEqual({ version: 0, enabled: true });
    expect(mutations[8]?.body).toEqual({ version: 5, enabled: true, pinnedVersionId: V1 });
  });

  test("HTTP: o zip vai como application/zip e o motivo da recusa volta sem o valor", async () => {
    const seen: { headers: Record<string, string>; body: unknown }[] = [];
    const api = httpBotsApi({
      origin: "https://vps.example.test",
      token: "t",
      fetch: async (_url, init) => {
        seen.push({ headers: init.headers as Record<string, string>, body: init.body });
        return new Response(
          JSON.stringify({ error: { code: "invalid_input", requestId: "r", reason: "skill.symlink" } }),
          {
            status: 400,
          },
        );
      },
    }).skills;
    const error = await api?.importZip(new Uint8Array([1, 2, 3])).catch((cause: unknown) => cause);
    expect(error).toEqual({ code: "invalid_input", reason: "skill.symlink" });
    expect(seen[0]?.headers["Content-Type"]).toBe("application/zip");
    expect(seen[0]?.body).toEqual(new Uint8Array([1, 2, 3]));
  });
});

function preview(extra: Record<string, unknown> = {}) {
  return {
    skillId: SKILL,
    versionId: STAGED,
    number: 3,
    version: 4,
    name: "revisar-pr",
    description: "Revisa PRs com calma.",
    source: { kind: "zip" },
    files: [
      { path: "SKILL.md", mime: "text/markdown", bytes: 90 },
      { path: "scripts/instalar.sh", mime: "text/plain", bytes: 30 },
      { path: "exemplos.md", mime: "text/markdown", bytes: 30 },
    ],
    diffFromCurrent: {
      from: { id: V2, number: 2 },
      added: ["exemplos.md", "scripts/instalar.sh"],
      removed: ["scripts/run.sh"],
      changed: ["SKILL.md"],
      unchanged: 0,
    },
    ...extra,
  };
}
function bound(extra: Record<string, unknown> = {}) {
  return {
    skillId: SKILL,
    name: "revisar-pr",
    description: "Revisa PRs com calma.",
    enabled: true,
    currentVersion: { id: V2, number: 2 },
    version: 5,
    addedAt: NOW,
    ...extra,
  };
}

describe("tela de Skills", () => {
  test("lista, busca com espera e teclado nas linhas", async () => {
    const { calls, transport } = server((req) =>
      req.path.startsWith("/skills?query=") ? ok({ items: [other], nextCursor: null }) : undefined,
    );
    const view = mountSkills(transport);
    unmount = view.unmount;
    await waitFor(() => view.root.querySelectorAll(".sk-row").length === 2);
    expect([...view.root.querySelectorAll(".sk-row-name")].map((n) => n.textContent)).toEqual([
      "revisar-pr",
      "escrever-changelog",
    ]);
    expect(view.root.textContent).toContain("v2");
    // O modo simples esconde a origem exata (repositório e SHA).
    expect(view.root.textContent).not.toContain("0123456789abcdef");

    const rows = [...view.root.querySelectorAll<HTMLButtonElement>(".sk-row")];
    rows[0]?.focus();
    rows[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement).toBe(rows[1] ?? null);
    rows[1]?.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(document.activeElement).toBe(rows[0] ?? null);

    const search = view.root.querySelector<HTMLInputElement>('input[type="search"]');
    if (!search) throw new Error("busca");
    type(search, "changelog");
    type(search, "changelog fiscal");
    await waitFor(() => view.root.querySelectorAll(".sk-row").length === 1);
    const queries = calls.filter((c) => c.path.startsWith("/skills?query="));
    expect(queries.map((c) => c.path)).toEqual(["/skills?query=changelog+fiscal&limit=100"]);

    // Busca sem resultado mostra o vazio pequeno com "Limpar busca".
    const empty = server((req) =>
      req.method === "GET" && req.path.startsWith("/skills?") ? ok({ items: [], nextCursor: null }) : undefined,
    );
    view.unmount();
    const second = mountSkills(empty.transport);
    unmount = second.unmount;
    await waitFor(() => second.root.textContent?.includes("Nenhuma skill ainda") === true);
    expect(buttons(second.root, "Importar").length).toBeGreaterThan(0);
  });

  test("conteúdo com <script> e <img onerror> aparece como texto; Avançado mostra a origem exata", async () => {
    const { transport } = server();
    const view = mountSkills(transport, "advanced");
    unmount = view.unmount;
    await waitFor(() => view.root.querySelectorAll(".sk-row").length === 2);
    view.root.querySelector<HTMLButtonElement>(".sk-row")?.click();
    await waitFor(() => view.root.querySelector(".sk-pre") !== null);
    const pre = view.root.querySelector(".sk-pre");
    expect(pre?.textContent).toContain("<script>window.__pwned = true</script>");
    expect(pre?.textContent).toContain('<img src=x onerror="window.__pwned = true">');
    expect(view.root.querySelector("script, img")).toBeNull();
    expect((globalThis as { __pwned?: boolean }).__pwned).toBeUndefined();
    // A nota da versão também é texto.
    expect(view.root.querySelector(".sk-version-note")?.textContent).toBe("Primeira <b>versão</b>");
    expect(view.root.querySelector(".sk-version-note b")).toBeNull();
    // Campos extras do frontmatter: guardados, sem dar permissão.
    expect(view.root.textContent).toContain("nunca dão permissão");
    expect(view.root.textContent).toContain("allowed-tools");
    // Scripts marcados: guardados como texto, nunca rodam.
    expect(view.root.textContent).toContain("Script · nunca roda");
    // Avançado: repositório e SHA, tipos e ids.
    expect(view.root.textContent).toContain("dono/repo@0123456789abcdef");
    expect(view.root.textContent).toContain("text/markdown");
    expect(view.root.textContent).toContain(SKILL);

    view.uiMode.setMode("simple");
    await settle();
    expect(view.root.textContent).not.toContain("dono/repo@0123456789abcdef");
    expect(view.root.textContent).not.toContain("text/markdown");
    expect(view.root.textContent).not.toContain(SKILL);
  });

  test("histórico: diferença para a atual, voltar para a versão 1 e 409 recarregando", async () => {
    let restoreCalls = 0;
    const { calls, transport } = server((req) => {
      if (req.method === "POST" && req.path === `/skills/${SKILL}/current`) {
        restoreCalls += 1;
        if (restoreCalls === 1) fail("conflict");
        return ok(skill({ currentVersion: { id: V1, number: 1 }, version: 5 }));
      }
      return undefined;
    });
    const view = mountSkills(transport);
    unmount = view.unmount;
    await waitFor(() => view.root.querySelectorAll(".sk-row").length === 2);
    view.root.querySelector<HTMLButtonElement>(".sk-row")?.click();
    await waitFor(() => view.root.querySelectorAll(".sk-version").length === 2);
    expect(view.root.querySelector(".sk-version")?.textContent).toContain("Atual");

    const show = button(view.root, "Ver diferença");
    expect(show.getAttribute("aria-expanded")).toBe("false");
    show.click();
    await waitFor(() => view.root.querySelector(".sk-diff") !== null);
    const lines = [...view.root.querySelectorAll(".sk-diff .dc-diff-line")];
    expect(lines.some((l) => l.classList.contains("is-del") && l.textContent?.includes("Passo novo"))).toBe(true);
    expect(lines.some((l) => l.classList.contains("is-add") && l.textContent?.includes("Passo antigo"))).toBe(true);
    expect(view.root.querySelector(".sk-diff script, .sk-diff img")).toBeNull();

    // Primeira tentativa: 409 recarrega e avisa, sem trocar nada.
    button(view.root, "Voltar para esta versão").click();
    await waitFor(() => dialog() !== null);
    expect(dialog()?.textContent).toContain("Voltar para a versão 1?");
    button(dialog() as HTMLElement, "Voltar para esta versão").click();
    await waitFor(() => view.root.textContent?.includes("mudou em outro lugar") === true);
    const restores = calls.filter((c) => c.path === `/skills/${SKILL}/current`);
    expect(restores[0]?.body).toEqual({ version: 3, versionId: V1 });
    expect(calls.filter((c) => c.method === "GET" && c.path === `/skills/${SKILL}`).length).toBeGreaterThanOrEqual(2);

    // Segunda: confirma e avisa que é a atual.
    button(view.root, "Ver diferença").click();
    await waitFor(() => buttons(view.root, "Voltar para esta versão").length === 1);
    button(view.root, "Voltar para esta versão").click();
    await waitFor(() => dialog() !== null);
    button(dialog() as HTMLElement, "Voltar para esta versão").click();
    await waitFor(() => view.root.textContent?.includes("esta é a versão atual agora") === true);
    expect(restoreCalls).toBe(2);
  });

  test("editor: validação ao vivo, recusa do servidor traduzida e 409 mantendo o texto", async () => {
    let versionCalls = 0;
    const { calls, transport } = server((req) => {
      if (req.method === "POST" && req.path === "/skills") fail("invalid_input", "skill.hidden_path");
      if (req.method === "POST" && req.path === `/skills/${SKILL}/versions`) {
        versionCalls += 1;
        if (versionCalls === 1) fail("conflict");
        return ok(skill({ currentVersion: { id: id(14), number: 3 }, version: 5 }), 201);
      }
      if (req.method === "GET" && req.path === `/skills/${SKILL}` && versionCalls > 0) return ok(skill({ version: 4 }));
      return undefined;
    });
    const view = mountSkills(transport);
    unmount = view.unmount;
    await waitFor(() => view.root.querySelectorAll(".sk-row").length === 2);

    button(view.root, "Nova skill").click();
    await settle();
    const textarea = view.root.querySelector<HTMLTextAreaElement>("textarea");
    if (!textarea) throw new Error("editor");
    // O modelo já é válido.
    expect(view.root.textContent).toContain("Tudo certo com minha-skill.");
    type(textarea, "---\nname: Nome Ruim\ndescription:\n---\n");
    await settle();
    const checks = [...view.root.querySelectorAll(".sk-check.is-bad")].map((li) => li.textContent);
    expect(checks).toEqual([
      expect.stringContaining("letras minúsculas"),
      expect.stringContaining("description é obrigatória"),
      expect.stringContaining("Escreva as instruções"),
    ]);
    // O motivo nunca repete o valor recusado.
    expect(checks.join(" ")).not.toContain("Nome Ruim");
    const create = button(view.root, "Criar skillCtrl ↵");
    expect(create.disabled).toBe(true);

    type(textarea, md("nova-skill", "Faça assim."));
    await settle();
    expect(create.disabled).toBe(false);
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    await waitFor(() => view.root.querySelector("[role=alert]") !== null);
    expect(view.root.querySelector("[role=alert]")?.textContent).toContain("arquivo ou pasta oculta");
    expect(calls.filter((c) => c.path === "/skills" && c.method === "POST")).toHaveLength(1);

    // Editar: abre com o texto atual; 409 recarrega a skill e mantém o texto; salvar de novo usa a versão nova.
    button(view.root, "Cancelar").click();
    await waitFor(() => view.root.querySelectorAll(".sk-row").length === 2);
    view.root.querySelector<HTMLButtonElement>(".sk-row")?.click();
    await waitFor(() => buttons(view.root, "Editar").length === 1 && !button(view.root, "Editar").disabled);
    button(view.root, "Editar").click();
    await settle();
    const editor = view.root.querySelector<HTMLTextAreaElement>("textarea");
    expect(editor?.value).toContain("Passo novo");
    expect(view.root.textContent).toContain("1 arquivo de apoio segue na nova versão.");
    if (!editor) throw new Error("editor");
    type(editor, md("outro-nome", "x"));
    await settle();
    expect(view.root.textContent).toContain("O name não pode mudar");
    type(editor, md("revisar-pr", "Versão três"));
    await settle();
    button(view.root, "Publicar versãoCtrl ↵").click();
    await waitFor(() => view.root.textContent?.includes("ganhou outra versão") === true);
    expect(view.root.querySelector<HTMLTextAreaElement>("textarea")?.value).toContain("Versão três");
    button(view.root, "Publicar versãoCtrl ↵").click();
    await waitFor(() => view.root.textContent?.includes("Nova versão publicada") === true);
    const posted = calls
      .filter((c) => c.path === `/skills/${SKILL}/versions`)
      .map((c) => c.body as { version: number });
    expect(posted.map((b) => b.version)).toEqual([3, 4]);
    expect(calls.find((c) => c.path === `/skills/${SKILL}/versions`)?.body).toMatchObject({
      files: [{ path: "scripts/run.sh", content: "rm -rf / # nunca roda" }],
    });
  });

  test("importar zip: prévia com arquivos, diferença e aviso de scripts; publicar", async () => {
    const { calls, transport } = server((req) => {
      if (req.path === "/skills/import/zip") return ok(preview(), 201);
      if (req.method === "GET" && req.path === `/skill-versions/${STAGED}`)
        return ok(detail(STAGED, 3, md("revisar-pr", "Passo importado <script>x()</script>"), { state: "staged" }));
      if (req.path === `/skill-versions/${STAGED}/publish`)
        return ok(skill({ currentVersion: { id: STAGED, number: 3 }, version: 5 }));
      return undefined;
    });
    const view = mountSkills(transport);
    unmount = view.unmount;
    await waitFor(() => view.root.querySelectorAll(".sk-row").length === 2);
    button(view.root, "Importar").click();
    await waitFor(() => dialog() !== null);
    const sheet = dialog() as HTMLElement;
    // Arrastar tem alternativa por botão (o seletor de arquivos fica fora da ordem do Tab).
    expect(buttons(sheet, "Escolher arquivo .zip")).toHaveLength(1);
    const input = sheet.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("arquivo");
    expect(input.tabIndex).toBe(-1);

    // Um arquivo que não é zip é recusado antes de sair daqui.
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [new File(["x"], "skill.tar", { type: "application/x-tar" })],
    });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => sheet.querySelector("[role=alert]") !== null);
    expect(sheet.querySelector("[role=alert]")?.textContent).toContain("não é um zip válido");
    expect(calls.some((c) => c.path === "/skills/import/zip")).toBe(false);

    Object.defineProperty(input, "files", {
      configurable: true,
      value: [new File([new Uint8Array([0x50, 0x4b, 3, 4])], "revisar-pr.zip", { type: "application/zip" })],
    });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => (dialog()?.textContent ?? "").includes("Conteúdo de terceiros"));
    const zip = calls.find((c) => c.path === "/skills/import/zip");
    expect(zip?.zip).toEqual(new Uint8Array([0x50, 0x4b, 3, 4]));
    const text = dialog()?.textContent ?? "";
    expect(text).toContain("A versão 3 (a atual é a 2)");
    expect(text).toContain("1 script fica guardado como texto e nunca roda.");
    expect(text).toContain("Arquivo removido: scripts/run.sh");
    expect(text).toContain("scripts/instalar.sh");
    await waitFor(() => dialog()?.querySelector(".sk-diff") !== null);
    expect(dialog()?.querySelector(".sk-diff")?.textContent).toContain("<script>x()</script>");
    expect(dialog()?.querySelector("script")).toBeNull();
    expect(calls.some((c) => c.path.endsWith("/publish"))).toBe(false);

    button(dialog() as HTMLElement, "Publicar").click();
    await waitFor(() => view.root.textContent?.includes("Skill publicada") === true);
    expect(calls.find((c) => c.path === `/skill-versions/${STAGED}/publish`)?.body).toEqual({ version: 4 });
    expect(dialog()).toBeNull();
  });

  test("importar do GitHub: link conferido, recusa traduzida e descartar a prévia", async () => {
    let githubCalls = 0;
    const { calls, transport } = server((req) => {
      if (req.path === "/skills/import/github") {
        githubCalls += 1;
        if (githubCalls === 1) fail("invalid_input", "skill.no_skill_md");
        const { diffFromCurrent: _, ...fresh } = preview({
          source: { kind: "github", ref: "dono/repo@abcdef0123456789abcdef0123456789abcdef01" },
          skillId: id(9),
          number: 1,
          version: 1,
        });
        return ok(fresh, 201);
      }
      if (req.method === "GET" && req.path === `/skill-versions/${STAGED}`)
        return ok(detail(STAGED, 1, md("revisar-pr", "Do GitHub"), { state: "staged" }));
      if (req.path === `/skill-versions/${STAGED}/discard`) return { status: 204, body: null };
      return undefined;
    });
    const view = mountSkills(transport);
    unmount = view.unmount;
    await waitFor(() => view.root.querySelectorAll(".sk-row").length === 2);
    button(view.root, "Importar").click();
    await waitFor(() => dialog() !== null);
    const url = dialog()?.querySelector<HTMLInputElement>('input[type="url"]');
    if (!url) throw new Error("url");
    type(url, "https://gitlab.com/dono/repo");
    await settle();
    button(dialog() as HTMLElement, "Buscar no GitHub").click();
    await waitFor(() => dialog()?.querySelector("[role=alert]") !== null);
    expect(dialog()?.querySelector("[role=alert]")?.textContent).toContain("https://github.com/dono/repo");
    expect(calls.some((c) => c.path === "/skills/import/github")).toBe(false);

    type(url, "https://github.com/dono/repo/tree/main/skills/revisar-pr");
    await settle();
    button(dialog() as HTMLElement, "Buscar no GitHub").click();
    await waitFor(() => (dialog()?.textContent ?? "").includes("Não achei o SKILL.md"));
    button(dialog() as HTMLElement, "Buscar no GitHub").click();
    await waitFor(() => (dialog()?.textContent ?? "").includes("Uma skill nova"));
    // Simples: sem o SHA.
    expect(dialog()?.textContent).not.toContain("abcdef0123456789");
    expect(dialog()?.textContent).toContain("GitHub");
    await waitFor(() => dialog()?.querySelector(".sk-pre") !== null);
    expect(dialog()?.querySelector(".sk-pre")?.textContent).toContain("Do GitHub");

    button(dialog() as HTMLElement, "Descartar").click();
    await waitFor(() => dialog() === null);
    const discard = calls.find((c) => c.path === `/skill-versions/${STAGED}/discard`);
    expect(discard?.method).toBe("POST");
    expect(discard?.idempotencyKey).toBeDefined();
    expect(calls.some((c) => c.path.endsWith("/publish"))).toBe(false);
  });
});

describe("Skills na tela do bot", () => {
  test("ligar, fixar versão, desligar e 409 recarregando", async () => {
    let state: Record<string, unknown> | undefined;
    let puts = 0;
    const { calls, transport } = server((req) => {
      if (req.method === "GET" && req.path.startsWith(`/bots/${BOT}/skills`))
        return ok({ items: state === undefined ? [] : [state], nextCursor: null });
      if (req.method === "PUT") {
        puts += 1;
        if (puts === 4) fail("conflict");
        const body = req.body as { version: number; enabled: boolean; pinnedVersionId?: string };
        state = bound({
          enabled: body.enabled,
          version: body.version + 1,
          ...(body.pinnedVersionId === undefined ? {} : { pinnedVersion: { id: body.pinnedVersionId, number: 1 } }),
        });
        return ok(state);
      }
      return undefined;
    });
    const view = mountBotSkills(BOT, transport);
    unmount = view.unmount;
    await waitFor(() => view.root.querySelectorAll(".sk-bot-row").length === 2);
    const toggle = () =>
      view.root.querySelector<HTMLInputElement>(`[data-skill="${SKILL}"] input[type="checkbox"]`) as HTMLInputElement;
    expect(toggle().checked).toBe(false);
    expect(toggle().getAttribute("aria-label")).toBe("Usar a skill revisar-pr neste bot");

    // Ligar cria a ligação com `version: 0`.
    toggle().click();
    await waitFor(() => view.root.textContent?.includes("Skill ligada neste bot.") === true);
    expect(calls.filter((c) => c.method === "PUT")[0]?.body).toEqual({ version: 0, enabled: true });
    expect(toggle().checked).toBe(true);

    // Fixar na v1: as versões publicadas carregam ao focar o seletor.
    const select = () =>
      view.root.querySelector<HTMLSelectElement>(`[data-skill="${SKILL}"] select`) as HTMLSelectElement;
    select().dispatchEvent(new FocusEvent("focus"));
    await waitFor(() => select().options.length === 3);
    expect([...select().options].map((o) => o.textContent)).toEqual([
      "Seguir a atual (v2)",
      "Fixar na v2",
      "Fixar na v1",
    ]);
    select().value = V1;
    select().dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => view.root.textContent?.includes("Versão fixada") === true);
    expect(calls.filter((c) => c.method === "PUT")[1]?.body).toEqual({
      version: 1,
      enabled: true,
      pinnedVersionId: V1,
    });

    // Desligar mantém a versão fixada.
    toggle().click();
    await waitFor(() => view.root.textContent?.includes("Skill desligada neste bot.") === true);
    expect(calls.filter((c) => c.method === "PUT")[2]?.body).toEqual({
      version: 2,
      enabled: false,
      pinnedVersionId: V1,
    });

    // 409: recarrega a lista e avisa.
    const loads = calls.filter((c) => c.path.startsWith(`/bots/${BOT}/skills?`)).length;
    toggle().click();
    await waitFor(() => view.root.textContent?.includes("mudaram em outro lugar") === true);
    expect(calls.filter((c) => c.path.startsWith(`/bots/${BOT}/skills?`)).length).toBeGreaterThan(loads);
    expect(calls.filter((c) => c.method !== "GET").every((c) => c.idempotencyKey !== undefined)).toBe(true);
  });

  test("bot sem vínculo ativo com um projeto: a seção explica e não oferece skills", async () => {
    const { transport } = server((req) => (req.path.startsWith(`/bots/${BOT}/skills`) ? fail("not_found") : undefined));
    const view = mountBotSkills(BOT, transport);
    unmount = view.unmount;
    await waitFor(() => view.root.textContent?.includes("Ligue o bot a um projeto") === true);
    expect(view.root.querySelector(".sk-bot-row")).toBeNull();
  });
});
