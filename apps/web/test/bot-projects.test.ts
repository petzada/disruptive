import { afterEach, describe, expect, test } from "bun:test";
import type { BotsApiRequest, BotsApiResponse } from "@disruptive/desktop";
import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const { groupBotsByProject, REPO_PATTERN } = await import("../src/lib/bots/projects.ts");
const { projectErrorKey } = await import("../src/bots/ProjectPage.tsx");
const { botProjectDmPath, botProjectIdFromPath } = await import("../src/shell/sidebar/BotsSection.tsx");
const { newThreadTarget } = await import("../src/shell/sidebar/Sidebar.tsx");
const { BOT_DEPLOY, BOT_TESS } = await import("./fixtures/bots-form.tsx");
const {
  ALPHA,
  ZETA,
  PERSONAL,
  PROJECTS,
  botProject,
  dmServer,
  mountGroupedSection,
  mountProjectDm,
  mountProjectPage,
  projectsController,
} = await import("./fixtures/bot-projects.tsx");

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
});

const sections = (root: ParentNode) =>
  Array.from(root.querySelectorAll<HTMLElement>(".sb-bot-project")).map((el) => el.dataset.projectId);
const buttonByText = (root: ParentNode, text: string) => {
  const found = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.trim() === text,
  );
  if (!found) throw new Error(`button ${text}`);
  return found;
};

describe("agrupamento por projeto de bots", () => {
  test("nomeados de A a Z, Pessoal por último, arquivados fora e bot em 2 projetos nos 2", () => {
    const groups = groupBotsByProject(PROJECTS, [BOT_TESS, BOT_DEPLOY]);
    expect(groups.map((g) => g.project.id)).toEqual([ALPHA, ZETA, PERSONAL]);
    expect(groups.map((g) => g.bots.map((b) => b.id))).toEqual([[BOT_TESS.id], [BOT_TESS.id], [BOT_DEPLOY.id]]);
  });

  test("bot sem projeto ativo cai em Pessoal; sem Pessoal, os nomeados continuam", () => {
    const onlyArchived = [
      botProject(ALPHA, "Alpha", [BOT_TESS.id], { archivedAt: "2026-12-01T00:00:00.000Z" }),
      botProject(PERSONAL, "Pessoal", [], { personal: true }),
    ];
    const groups = groupBotsByProject(onlyArchived, [BOT_TESS]);
    expect(groups.map((g) => [g.project.id, g.bots.map((b) => b.id)])).toEqual([[PERSONAL, [BOT_TESS.id]]]);
    expect(groupBotsByProject([botProject(ZETA, "Zeta", [BOT_TESS.id])], [BOT_TESS])).toHaveLength(1);
    expect(groupBotsByProject([], [BOT_TESS])).toEqual([]);
  });

  test("rotas: DM por (bot, projeto) e página do projeto", () => {
    expect(botProjectDmPath(BOT_TESS.id, ALPHA)).toBe(`/bots/${BOT_TESS.id}?project=${ALPHA}`);
    expect(botProjectDmPath(BOT_TESS.id)).toBe(`/bots/${BOT_TESS.id}`);
    expect(botProjectIdFromPath(`/bot-projects/${ALPHA}`)).toBe(ALPHA);
    expect(botProjectIdFromPath("/bot-projects/new")).toBeUndefined();
    expect(REPO_PATTERN.test("empresa/site")).toBe(true);
    for (const bad of ["empresa", "a/../b", "a/b.git", "a/b/c", "https://github.com/a/b"]) {
      expect(REPO_PATTERN.test(bad)).toBe(false);
    }
  });

  test("Nova thread com um bot aberto vai para a conversa com ele, não para a ADE (#351)", () => {
    const dm = `/bots/${BOT_TESS.id}`;
    expect(newThreadTarget(dm, "", "ade-1")).toBe(dm);
    expect(newThreadTarget(dm, `?project=${ALPHA}`, "ade-1")).toBe(`${dm}?project=${ALPHA}`);
    expect(newThreadTarget(`${dm}/edit`, "", "ade-1")).toBe(dm);
    expect(newThreadTarget(dm, "?project=", undefined)).toBe(dm);
    // Sem bot aberto, continua a nova thread da ADE no projeto ativo.
    expect(newThreadTarget("/bots/new", "", "ade-1")).toBe("/new/ade-1");
    expect(newThreadTarget(`/bot-projects/${ALPHA}`, "", "ade-1")).toBe("/new/ade-1");
    expect(newThreadTarget("/thread/t1", "", "ade-1")).toBe("/new/ade-1");
    expect(newThreadTarget("/", "", undefined)).toBe("/new");
  });

  test("mensagens claras para 409 e 403", () => {
    expect(projectErrorKey("conflict", "save")).toBe("botProjects.errors.nameTaken");
    expect(projectErrorKey("conflict", "create")).toBe("botProjects.errors.nameTaken");
    expect(projectErrorKey("conflict", "link")).toBe("botProjects.errors.linked");
    expect(projectErrorKey("conflict", "repo")).toBe("botProjects.errors.repoTaken");
    expect(projectErrorKey("conflict", "memory")).toBe("botProjects.errors.changed");
    expect(projectErrorKey("forbidden", "archive")).toBe("botProjects.errors.forbidden");
    expect(projectErrorKey("forbidden", "unlink")).toBe("botProjects.errors.personalUnlink");
    expect(projectErrorKey("network", "save")).toBe("botProjects.errors.offline");
  });
});

describe("sidebar · seções por projeto", () => {
  test("ordena com Pessoal por último e mostra o mesmo bot nos 2 projetos", () => {
    const opened: Array<[string, string | undefined]> = [];
    const mounted = mountGroupedSection({ onOpenBot: (bot, project) => opened.push([bot, project]) });
    unmount = mounted.unmount;
    expect(sections(mounted.root)).toEqual([ALPHA, ZETA, PERSONAL]);
    const names = Array.from(mounted.root.querySelectorAll(".sb-bot-project-toggle")).map((b) => b.textContent);
    expect(names).toEqual(["Alpha", "Zeta", "Pessoal"]);
    expect(mounted.root.textContent).not.toContain("Antigo");
    const tess = mounted.root.querySelectorAll<HTMLButtonElement>(`[data-bot-id="${BOT_TESS.id}"]`);
    expect(tess).toHaveLength(2);
    // Cada linha tem nome acessível próprio, com o projeto.
    expect(tess[0]?.getAttribute("aria-label")).toContain("Alpha");
    expect(tess[1]?.getAttribute("aria-label")).toContain("Zeta");
    tess[1]?.click();
    mounted.root.querySelector<HTMLButtonElement>(`[data-bot-id="${BOT_DEPLOY.id}"]`)?.click();
    expect(opened).toEqual([
      [BOT_TESS.id, ZETA],
      [BOT_DEPLOY.id, PERSONAL],
    ]);
  });

  test("seção recolhível por teclado com aria-expanded e aria-controls", () => {
    const mounted = mountGroupedSection();
    unmount = mounted.unmount;
    const toggle = mounted.root.querySelector<HTMLButtonElement>(".sb-bot-project-toggle");
    if (!toggle) throw new Error("toggle");
    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const list = toggle.getAttribute("aria-controls");
    expect(list && mounted.root.querySelector(`#${list}`)).toBeTruthy();
    toggle.focus();
    expect(document.activeElement).toBe(toggle);
    toggle.click();
    flush();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(mounted.root.querySelectorAll(`[data-bot-id="${BOT_TESS.id}"]`)).toHaveLength(1);
    toggle.click();
    flush();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(mounted.root.querySelectorAll(`[data-bot-id="${BOT_TESS.id}"]`)).toHaveLength(2);
  });

  test("seleção marca só a DM do projeto aberto e atalho abre a página do projeto", () => {
    const projects: string[] = [];
    const mounted = mountGroupedSection({
      selectedBotId: BOT_TESS.id,
      selectedProjectId: ZETA,
      onOpenProject: (id) => projects.push(id),
    });
    unmount = mounted.unmount;
    const selected = mounted.root.querySelectorAll(".sb-bot-item.selected");
    expect(selected).toHaveLength(1);
    expect(selected[0]?.closest<HTMLElement>(".sb-bot-project")?.dataset.projectId).toBe(ZETA);
    mounted.root.querySelector<HTMLButtonElement>(`[data-project-id="${PERSONAL}"] .sb-bot-project-open`)?.click();
    expect(projects).toEqual([PERSONAL]);
  });

  test("em inglês, Pessoal vira Personal", () => {
    const mounted = mountGroupedSection({}, "en");
    unmount = mounted.unmount;
    expect(mounted.root.querySelector(`[data-project-id="${PERSONAL}"] .sb-bot-project-toggle`)?.textContent).toBe(
      "Personal",
    );
  });
});

describe("DM isolada por projeto", () => {
  test("(bot, projeto A) e (bot, projeto B) abrem conversas e históricos separados", async () => {
    const server = dmServer();
    const view = mountProjectDm(server.transport, ALPHA);
    unmount = view.unmount;
    await waitFor(() => !!view.root.textContent?.includes(`histórico de ${ALPHA}`));
    view.setProject(ZETA);
    await waitFor(() => !!view.root.textContent?.includes(`histórico de ${ZETA}`));
    expect(view.root.textContent).not.toContain(`histórico de ${ALPHA}`);
    view.setProject(ALPHA);
    await waitFor(() => !!view.root.textContent?.includes(`histórico de ${ALPHA}`));
    expect(view.root.textContent).not.toContain(`histórico de ${ZETA}`);
    const dms = server.calls.filter((c) => c.path.endsWith("/dm"));
    // Voltar a A reaproveita a conversa já aberta de (bot, A), sem misturar com B.
    expect(dms.map((c) => (c.body as { projectId?: string }).projectId)).toEqual([ALPHA, ZETA]);
    const reads = server.calls.filter((c) => c.path.includes("/messages")).map((c) => c.path.split("/")[2]);
    expect(new Set(reads)).toEqual(new Set([server.conversation(ALPHA), server.conversation(ZETA)]));
  });
});

describe("página do projeto", () => {
  function fakeServer(overrides: (request: BotsApiRequest) => BotsApiResponse | undefined = () => undefined) {
    const calls: BotsApiRequest[] = [];
    const memory = [
      {
        id: "e1e1e1e1-0000-4000-8000-000000000001",
        projectId: ALPHA,
        content: "<img src=x onerror=alert(1)> usar pnpm",
        external: true,
        pending: false,
        createdAt: "2026-12-15T10:00:00.000Z",
      },
    ];
    const alpha = botProject(ALPHA, "Alpha", [BOT_TESS.id], {
      context: "Contexto do Alpha",
      repos: [
        { id: "f1f1f1f1-0000-4000-8000-000000000001", repo: "empresa/site", createdAt: "2026-12-15T10:00:00.000Z" },
      ],
    });
    const personal = botProject(PERSONAL, "Pessoal", [BOT_DEPLOY.id], { personal: true });
    const transport = async (request: BotsApiRequest): Promise<BotsApiResponse> => {
      calls.push(request);
      const custom = overrides(request);
      if (custom) return custom;
      const { method, path } = request;
      if (method === "GET" && path.startsWith("/projects?"))
        return { status: 200, body: { items: [alpha, personal], nextCursor: null } };
      if (method === "GET" && path === `/projects/${ALPHA}/memory`)
        return { status: 200, body: { items: memory, nextCursor: null } };
      if (method === "GET" && path === `/projects/${PERSONAL}/memory`)
        return { status: 200, body: { items: [], nextCursor: null } };
      if (method === "GET" && path === `/projects/${ALPHA}`) return { status: 200, body: alpha };
      if (method === "POST" && path === `/projects/${ALPHA}/bots`)
        return { status: 201, body: { projectId: ALPHA, botId: (request.body as { botId: string }).botId } };
      if (method === "POST" && path === `/projects/${ALPHA}/memory`)
        return {
          status: 201,
          body: { ...memory[0], id: "e1e1e1e1-0000-4000-8000-000000000002", external: false, content: "fato novo" },
        };
      throw { code: "not_found" };
    };
    return { calls, transport };
  }

  test("mostra contexto com aviso de chaves, memória como texto e Pessoal sem arquivar", async () => {
    const server = fakeServer();
    const controller = projectsController(server.transport);
    await controller.load();
    const view = mountProjectPage(ALPHA, controller);
    unmount = view.unmount;
    await waitFor(() => !!view.root.textContent?.includes("usar pnpm"));
    expect(server.calls[0]?.path).toBe("/projects?includeArchived=true");
    expect(view.root.textContent).toContain("Não cole chaves, senhas ou tokens aqui.");
    expect(view.root.textContent).toContain("Abrir Ajustes › Chaves");
    expect(view.root.querySelector("textarea[maxlength='32000']")?.textContent ?? "").toBe("");
    expect(Array.from(view.root.querySelectorAll("textarea")).some((t) => t.value === "Contexto do Alpha")).toBe(true);
    // Conteúdo do servidor nunca vira HTML.
    expect(view.root.querySelector("img")).toBeNull();
    expect(view.root.textContent).toContain("empresa/site");
    expect(view.root.textContent).toContain("Origem externa");
    expect(view.root.textContent).toContain("Arquivar projeto");
    expect(view.root.textContent).toContain("Rotinas");
    // Vincular o bot que falta usa Idempotency-Key e recarrega a lista.
    buttonByText(view.root, "Vincular").click();
    await waitFor(() => server.calls.some((c) => c.method === "POST" && c.path === `/projects/${ALPHA}/bots`));
    const link = server.calls.find((c) => c.path === `/projects/${ALPHA}/bots`);
    expect(link?.body).toEqual({ botId: BOT_DEPLOY.id });
    expect(link?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    view.unmount();
    unmount = undefined;

    const page = mountProjectPage(PERSONAL, controller);
    unmount = page.unmount;
    await waitFor(() => !!page.root.textContent?.includes("Nada guardado ainda."));
    expect(page.root.textContent).not.toContain("Arquivar projeto");
    expect(page.root.textContent).toContain("não pode ser renomeado nem arquivado");
    const nameInput = page.root.querySelector<HTMLInputElement>("input[maxlength='100']");
    expect(nameInput?.hasAttribute("readonly")).toBe(true);
  });

  test("resumo do cofre lista só as chaves concedidas ao projeto, sem valores", async () => {
    const server = fakeServer();
    const controller = projectsController(server.transport);
    await controller.load();
    const secret = (id: string, name: string, projectIds: string[]) => ({
      id,
      name,
      type: "api_key" as const,
      version: 1,
      access: { botIds: [], projectIds, allBots: false, ade: false },
    });
    const view = mountProjectPage(ALPHA, controller, {
      list: async () => [secret("s1", "STRIPE_KEY", [ALPHA.toUpperCase()]), secret("s2", "OUTRO_PROJETO", [ZETA])],
    });
    unmount = view.unmount;
    await waitFor(() => !!view.root.textContent?.includes("STRIPE_KEY"));
    expect(view.root.textContent).not.toContain("OUTRO_PROJETO");
    expect(view.root.textContent).toContain("Chave de API");
    buttonByText(view.root, "Gerenciar no cofre").click();
    expect(view.visited).toEqual(["/settings/keys"]);
  });

  test("modo simples esconde o resumo do cofre; o seletor no topo traz de volta", async () => {
    const server = fakeServer();
    const controller = projectsController(server.transport);
    await controller.load();
    const view = mountProjectPage(
      ALPHA,
      controller,
      {
        list: async () => [
          {
            id: "s1",
            name: "STRIPE_KEY",
            type: "api_key" as const,
            version: 1,
            access: { botIds: [], projectIds: [ALPHA], allBots: false, ade: false },
          },
        ],
      },
      "pt-BR",
      "simple",
    );
    unmount = view.unmount;
    await waitFor(() => !!view.root.textContent?.includes("Memória compartilhada"));
    expect(view.root.textContent).not.toContain("Segredos com acesso ao projeto");
    expect(view.root.textContent).not.toContain("STRIPE_KEY");
    expect(view.root.textContent).toContain("Os segredos do projeto ficam no modo Avançado.");
    buttonByText(view.root, "Avançado").click();
    await waitFor(() => !!view.root.textContent?.includes("STRIPE_KEY"));
    expect(view.root.textContent).toContain("Segredos com acesso ao projeto");
    expect(view.uiMode.mode()).toBe("advanced");
  });

  test("nome duplicado (409) e Pessoal (403) dão mensagens claras e mantêm o rascunho", async () => {
    let status: "conflict" | "forbidden" = "conflict";
    const server = fakeServer((request) => {
      if (request.method === "PATCH") throw { code: status };
      return undefined;
    });
    const controller = projectsController(server.transport);
    await controller.load();
    const view = mountProjectPage(ALPHA, controller);
    unmount = view.unmount;
    await waitFor(() => !!view.root.querySelector("input[maxlength='100']"));
    const input = view.root.querySelector<HTMLInputElement>("input[maxlength='100']");
    if (!input) throw new Error("name");
    input.value = "Zeta";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    buttonByText(view.root, "Salvar").click();
    await waitFor(() => !!view.root.textContent?.includes("Já existe um projeto com esse nome."));
    const patch = server.calls.find((c) => c.method === "PATCH");
    expect(patch?.body).toEqual({ name: "Zeta" });
    expect(patch?.idempotencyKey).toBeDefined();
    expect(input.value).toBe("Zeta");
    status = "forbidden";
    buttonByText(view.root, "Salvar").click();
    await waitFor(() => !!view.root.textContent?.includes("não pode ser renomeado nem arquivado"));
    await settle();
  });
});
