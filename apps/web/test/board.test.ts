import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const { columnSlug, issueSearchTerm, moveKey, moveTarget, githubHref, sortBoard } = await import(
  "../src/lib/bots/board.ts"
);
const { boardErrorKey, boardPath } = await import("../src/bots/BoardPage.tsx");
const { COL, COLUMNS, ISSUES, PROJECT_ID, boardController, boardServer, mountBoard, task, taskId } = await import(
  "./fixtures/board.tsx"
);

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.innerHTML = "";
});

const press = (target: EventTarget, key: string, init: KeyboardEventInit = {}) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));

const buttonByText = (root: ParentNode, text: string) => {
  const found = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.trim() === text,
  );
  if (!found) throw new Error(`button ${text}`);
  return found;
};

const cardIds = (root: ParentNode, column: string) =>
  Array.from(root.querySelectorAll<HTMLElement>(`[data-column-id="${column}"] [data-task-id]`)).map(
    (el) => el.dataset.taskId,
  );

const openButton = (root: ParentNode, id: string) => {
  const found = root.querySelector<HTMLButtonElement>(`[data-task-id="${id}"] .bd-card-open`);
  if (!found) throw new Error(`card ${id}`);
  return found;
};

const type = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
};

function setup(
  options: Parameters<typeof boardServer>[0] = {},
  mountOptions: Parameters<typeof mountBoard>[1] = {},
  before?: (server: ReturnType<typeof boardServer>) => void,
) {
  const server = boardServer(options);
  before?.(server);
  const controller = boardController(server.transport);
  const view = mountBoard(controller, mountOptions);
  unmount = view.unmount;
  return { server, controller, view };
}

describe("regras puras do quadro", () => {
  test("movimento por teclado: Alt+setas, colunas vizinhas e limites", () => {
    expect(moveKey({ key: "ArrowRight", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false })).toBe("right");
    expect(moveKey({ key: "ArrowUp", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false })).toBe("up");
    expect(moveKey({ key: "ArrowUp", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false })).toBeUndefined();
    expect(moveKey({ key: "ArrowUp", altKey: true, ctrlKey: true, metaKey: false, shiftKey: false })).toBeUndefined();
    const a = task(1, "A", COL.todo, 0);
    const b = task(2, "B", COL.todo, 1);
    const board = sortBoard(COLUMNS, [b, a]);
    expect(moveTarget(board, a, "right")).toEqual({ columnId: COL.in_progress });
    expect(moveTarget(board, a, "left")).toBeUndefined();
    expect(moveTarget(board, a, "up")).toBeUndefined();
    expect(moveTarget(board, a, "down")).toEqual({ position: 1 });
    expect(moveTarget(board, b, "up")).toEqual({ position: 0 });
    expect(moveTarget(board, b, "down")).toBeUndefined();
  });

  test("busca de issue só com caracteres que o proxy aceita; slug único; links só do GitHub", () => {
    expect(issueSearchTerm("  login   bug ")).toBe("login+bug");
    expect(issueSearchTerm("#12 <img>")).toBe("12+img");
    expect(issueSearchTerm("ação 100%")).toBe("ação+100");
    expect(issueSearchTerm("%%%")).toBe("");
    expect(issueSearchTerm("x".repeat(100))).toHaveLength(60);
    expect(columnSlug("Bloqueado", ["todo"])).toBe("bloqueado");
    expect(columnSlug("A fazer", ["a-fazer"])).toBe("a-fazer-2");
    expect(columnSlug("✨", [])).toBe("coluna");
    expect(githubHref("https://github.com/acme/site/issues/12")).toBe("https://github.com/acme/site/issues/12");
    expect(githubHref("javascript:alert(1)")).toBeUndefined();
    expect(githubHref("https://evil.example/acme/site/issues/1")).toBeUndefined();
    expect(boardPath(PROJECT_ID)).toBe(`/bot-projects/${PROJECT_ID}/board`);
    expect(boardErrorKey("conflict")).toBe("board.conflict");
    expect(boardErrorKey("network")).toBe("board.errors.offline");
  });
});

describe("tela do quadro · estados", () => {
  test("carregando", async () => {
    const { server, view } = (() => {
      const server = boardServer();
      server.state.hang = true;
      const view = mountBoard(boardController(server.transport));
      unmount = view.unmount;
      return { server, view };
    })();
    await settle();
    expect(server.calls[0]?.path).toBe(`/projects/${PROJECT_ID}/board?limit=100`);
    expect(view.root.querySelector(".bot-empty-page[role=status]")?.textContent).toContain("Carregando o quadro");
    expect(view.root.querySelector(".bd-columns")).toBeNull();
  });

  test("vazio: as 4 colunas padrão e o convite para criar", async () => {
    const { view } = setup();
    await waitFor(() => view.root.querySelector(".bd-columns") !== null);
    const names = Array.from(view.root.querySelectorAll(".bd-col-name")).map((el) => el.textContent);
    expect(names).toEqual(["A fazer", "Em andamento", "Em revisão", "Feito"]);
    expect(view.root.querySelector(".bd-empty")?.textContent).toContain("Nenhuma tarefa neste projeto");
    expect(view.root.querySelector(".thread-head")?.textContent).toContain("Quadro · Loja");
  });

  test("em inglês, as colunas padrão saem traduzidas", async () => {
    const { view } = setup({}, { locale: "en" });
    await waitFor(() => view.root.querySelector(".bd-columns") !== null);
    const names = Array.from(view.root.querySelectorAll(".bd-col-name")).map((el) => el.textContent);
    expect(names).toEqual(["To do", "In progress", "In review", "Done"]);
  });

  test("erro de rede mostra Tentar de novo, que recarrega", async () => {
    const { server, view } = setup({ tasks: [task(1, "Arrumar login", COL.todo, 0)] }, {}, (s) => {
      s.state.fail = () => ({ code: "network" });
    });
    await waitFor(() => view.root.querySelector('[role="alert"]') !== null);
    expect(view.root.textContent).toContain("Não deu para carregar o quadro.");
    expect(view.root.textContent).toContain("A VPS não respondeu");
    server.state.fail = undefined;
    buttonByText(view.root, "Tentar de novo").click();
    await waitFor(() => cardIds(view.root, COL.todo).length === 1);
  });

  test("paginação segue o nextCursor até null", async () => {
    const tasks = [1, 2, 3, 4, 5].map((n) => task(n, `T${n}`, COL.todo, n - 1));
    const { server, view } = setup({ tasks, pageSize: 2 });
    await waitFor(() => cardIds(view.root, COL.todo).length === 5);
    const gets = server.calls.filter((c) => c.method === "GET").map((c) => c.path);
    expect(gets).toEqual([
      `/projects/${PROJECT_ID}/board?limit=100`,
      `/projects/${PROJECT_ID}/board?limit=100&after=c2`,
      `/projects/${PROJECT_ID}/board?limit=100&after=c4`,
    ]);
    expect(cardIds(view.root, COL.todo)).toEqual([1, 2, 3, 4, 5].map(taskId));
  });

  test("board.changed do projeto aberto recarrega; de outro projeto, não", async () => {
    const { server, controller, view } = setup();
    await waitFor(() => view.root.querySelector(".bd-columns") !== null);
    const before = server.calls.length;
    const frame = (projectId: string) => ({
      v: 1,
      eventId: `e-${projectId}`,
      seq: 1,
      type: "board.changed",
      at: "2026-12-16T10:00:00.000Z",
      data: { projectId },
    });
    controller.applyEvent(frame("b0b0b0b0-0000-4000-8000-00000000ffff"));
    expect(server.calls.length).toBe(before);
    server.state.tasks.push(task(9, "Feita por um bot", COL.in_review, 0));
    controller.applyEvent(frame(PROJECT_ID));
    await waitFor(() => cardIds(view.root, COL.in_review).length === 1);
  });
});

describe("tela do quadro · tarefas", () => {
  test("cria tarefa sem issue: Idempotency-Key, coluna escolhida e foco no cartão novo", async () => {
    const { server, view } = setup();
    await waitFor(() => view.root.querySelector(".bd-columns") !== null);
    const trigger = buttonByText(view.root, "Nova tarefa");
    trigger.focus();
    trigger.click();
    await waitFor(() => document.querySelector(".bd-dialog") !== null);
    const dialog = document.querySelector<HTMLElement>(".bd-dialog");
    if (!dialog) throw new Error("dialog");
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    // Sem título nem issue, não envia.
    buttonByText(dialog, "Criar tarefa").click();
    flush();
    expect(dialog.textContent).toContain("Dê um título ou ligue uma issue.");
    const title = dialog.querySelector<HTMLInputElement>("input:not([type=search]):not([type=checkbox])");
    if (!title) throw new Error("title");
    type(title, "  Revisar checkout  ");
    buttonByText(dialog, "Criar tarefa").click();
    await waitFor(() => document.querySelector(".bd-dialog") === null);
    const post = server.calls.find((c) => c.method === "POST");
    expect(post?.path).toBe(`/projects/${PROJECT_ID}/tasks`);
    expect(post?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(post?.body).toEqual({ title: "Revisar checkout", columnId: COL.todo });
    await waitFor(() => cardIds(view.root, COL.todo).length === 1);
    await waitFor(() => document.activeElement?.classList.contains("bd-card-open") === true);
    expect(document.activeElement?.textContent).toBe("Revisar checkout");
  });

  test("cria tarefa ligada a uma issue: busca com debounce, Enter liga e o título vem da issue", async () => {
    const { server, view } = setup();
    await waitFor(() => view.root.querySelector(".bd-columns") !== null);
    buttonByText(view.root, "Nova tarefa").click();
    await waitFor(() => document.querySelector(".bd-dialog [role=listbox]") !== null);
    const dialog = document.querySelector<HTMLElement>(".bd-dialog");
    if (!dialog) throw new Error("dialog");
    const first = server.calls.find((c) => c.path.includes("github-issues"));
    expect(first?.path).toBe(`/projects/${PROJECT_ID}/github-issues?repo=acme/site&page=1`);
    const search = dialog.querySelector<HTMLInputElement>("input[type=search]");
    if (!search) throw new Error("search");
    type(search, "no  safari");
    await waitFor(() => server.calls.some((c) => c.path.includes("query=no+safari")));
    await waitFor(() => dialog.querySelectorAll("[role=option]").length === 1);
    press(search, "Enter");
    flush();
    expect(dialog.querySelector(".bd-issue-picked")?.textContent).toContain("Login quebra no Safari");
    expect(dialog.querySelector(".bd-issue-picked")?.textContent).toContain("Origem externa");
    buttonByText(dialog, "Criar tarefa").click();
    await waitFor(() => document.querySelector(".bd-dialog") === null);
    const post = server.calls.find((c) => c.method === "POST");
    expect(post?.body).toEqual({ columnId: COL.todo, githubIssue: { repo: "acme/site", number: 12 } });
    await waitFor(() => cardIds(view.root, COL.todo).length === 1);
    const card = view.root.querySelector<HTMLElement>("[data-task-id]");
    expect(card?.textContent).toContain("Login quebra no Safari");
    expect(card?.textContent).toContain("Origem externa");
    const link = card?.querySelector<HTMLAnchorElement>("a.bd-out");
    expect(link?.getAttribute("href")).toBe("https://github.com/acme/site/issues/12");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toContain("noopener");
  });

  test("título de issue com <img onerror> aparece como texto, no seletor e no cartão", async () => {
    const evil = ISSUES[1];
    if (!evil) throw new Error("fixture");
    const { view } = setup({
      tasks: [
        task(1, evil.title, COL.todo, 0, {
          githubRepo: "acme/site",
          githubIssueNumber: 13,
          githubIssueUrl: evil.url,
        }),
      ],
    });
    await waitFor(() => cardIds(view.root, COL.todo).length === 1);
    expect(document.querySelector("img")).toBeNull();
    expect(openButton(view.root, taskId(1)).textContent).toBe(evil.title);
    buttonByText(view.root, "Nova tarefa").click();
    await waitFor(() => document.querySelectorAll(".bd-dialog [role=option]").length === 2);
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector('.bd-dialog [data-issue-number="13"]')?.textContent).toContain(evil.title);
  });

  test("move entre colunas e na coluna só com o teclado, e o foco fica no cartão", async () => {
    const { server, view } = setup({
      tasks: [task(1, "A", COL.todo, 0), task(2, "B", COL.todo, 1), task(3, "C", COL.todo, 2)],
    });
    await waitFor(() => cardIds(view.root, COL.todo).length === 3);
    const a = openButton(view.root, taskId(1));
    expect(a.getAttribute("aria-keyshortcuts")).toBe("Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown");
    a.focus();
    press(a, "ArrowRight", { altKey: true });
    await waitFor(() => cardIds(view.root, COL.in_progress).length === 1);
    const patch = server.calls.find((c) => c.method === "PATCH");
    expect(patch?.path).toBe(`/projects/${PROJECT_ID}/tasks/${taskId(1)}`);
    expect(patch?.body).toEqual({ columnId: COL.in_progress, version: 1 });
    expect(patch?.idempotencyKey).toBeDefined();
    await waitFor(() => document.activeElement === openButton(view.root, taskId(1)));
    expect(view.root.querySelector('[aria-live="polite"]')?.textContent).toContain(
      "A foi para Em andamento, posição 1",
    );
    // C sobe acima de B na coluna A fazer; a versão de B, renumerada pelo servidor, vem recarregada.
    const c = openButton(view.root, taskId(3));
    c.focus();
    press(c, "ArrowUp", { altKey: true });
    await waitFor(() => cardIds(view.root, COL.todo)[0] === taskId(3));
    expect(server.calls.filter((call) => call.method === "PATCH").at(-1)?.body).toEqual({ position: 0, version: 1 });
    const b = openButton(view.root, taskId(2));
    b.focus();
    press(b, "ArrowUp", { altKey: true });
    await waitFor(() => cardIds(view.root, COL.todo)[0] === taskId(2));
    expect(server.calls.filter((call) => call.method === "PATCH").at(-1)?.body).toEqual({ position: 0, version: 1 });
    // Ao subir B, o servidor renumerou C (versão 3); o quadro recarregado já manda a versão nova.
    const c2 = openButton(view.root, taskId(3));
    c2.focus();
    press(c2, "ArrowUp", { altKey: true });
    await waitFor(() => cardIds(view.root, COL.todo)[0] === taskId(3));
    expect(server.calls.filter((call) => call.method === "PATCH").at(-1)?.body).toEqual({ position: 0, version: 3 });
    // No limite não envia nada.
    const sent = server.calls.length;
    press(openButton(view.root, taskId(3)), "ArrowLeft", { altKey: true });
    await settle();
    expect(server.calls.length).toBe(sent);
  });

  test("409 recarrega o estado mais recente e avisa, sem sobrescrever", async () => {
    const { server, view } = setup({ tasks: [task(1, "A", COL.todo, 0)] });
    await waitFor(() => cardIds(view.root, COL.todo).length === 1);
    // Um bot moveu a tarefa enquanto a tela estava aberta.
    server.state.tasks = [task(1, "A", COL.in_review, 0, { version: 2 })];
    const a = openButton(view.root, taskId(1));
    a.focus();
    press(a, "ArrowRight", { altKey: true });
    await waitFor(() => cardIds(view.root, COL.in_review).length === 1);
    expect(view.root.querySelector(".bd-notice[role=alert]")?.textContent).toContain("O quadro mudou em outro lugar");
    expect(server.state.tasks[0]?.columnId).toBe(COL.in_review);
    expect(server.state.tasks[0]?.version).toBe(2);
  });

  test("409 na edição mantém o texto digitado e salva com a versão nova", async () => {
    const { server, view } = setup({ tasks: [task(1, "A", COL.todo, 0)] });
    await waitFor(() => cardIds(view.root, COL.todo).length === 1);
    openButton(view.root, taskId(1)).click();
    await waitFor(() => document.querySelector(".bd-dialog") !== null);
    const dialog = document.querySelector<HTMLElement>(".bd-dialog");
    const title = dialog?.querySelector<HTMLInputElement>("input:not([type=search]):not([type=checkbox])");
    if (!dialog || !title) throw new Error("dialog");
    type(title, "A revisada");
    server.state.tasks = [task(1, "A", COL.todo, 0, { version: 3, description: "nota do bot" })];
    buttonByText(dialog, "Salvar tarefa").click();
    await waitFor(() => dialog.textContent?.includes("A tarefa mudou enquanto você editava") === true);
    expect(title.value).toBe("A revisada");
    buttonByText(dialog, "Salvar tarefa").click();
    await waitFor(() => document.querySelector(".bd-dialog") === null);
    const patches = server.calls.filter((c) => c.method === "PATCH");
    expect(patches.map((p) => (p.body as { version: number }).version)).toEqual([1, 3]);
    expect(server.state.tasks[0]?.title).toBe("A revisada");
    expect(server.state.tasks[0]?.description).toBe("nota do bot");
  });

  test("diálogo: Esc fecha e o foco volta ao botão", async () => {
    const { view } = setup();
    await waitFor(() => view.root.querySelector(".bd-columns") !== null);
    const trigger = buttonByText(view.root, "Nova tarefa");
    trigger.focus();
    trigger.click();
    await waitFor(() => document.querySelector(".bd-dialog") !== null);
    await waitFor(() => document.querySelector(".bd-dialog")?.contains(document.activeElement) === true);
    press(document.activeElement ?? document.body, "Escape");
    await waitFor(() => document.querySelector(".bd-dialog") === null);
    await waitFor(() => document.activeElement === trigger);
  });

  test("diálogo: reabrir logo após fechar não perde o foco para o botão (issue #341)", async () => {
    const { view } = setup();
    await waitFor(() => view.root.querySelector(".bd-columns") !== null);
    const trigger = buttonByText(view.root, "Nova tarefa");
    const focusInDialog = () => document.querySelector(".bd-dialog")?.contains(document.activeElement) === true;
    trigger.focus();
    trigger.click();
    await waitFor(focusInDialog);
    press(document.activeElement ?? document.body, "Escape");
    await waitFor(() => document.querySelector(".bd-dialog") === null);
    // Reabre antes de acabarem as tentativas de devolver o foco do fechamento anterior.
    trigger.click();
    await waitFor(focusInDialog);
    // A última tentativa do fechamento anterior roda 120 ms depois dele; espera com folga e confere que o foco ficou.
    await settle(200);
    expect(focusInDialog()).toBe(true);
  });
});
