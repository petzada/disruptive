import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const { searchPath, vpsSearchTerm } = await import("../src/lib/bots/search.ts");
const { actionsOnlyTerm, botDmPath, filterKinds, highlightParts, newSessionPath, nextFilter } = await import(
  "../src/shell/palette/actions.ts"
);
const { ADE_PROJECT, BOT_ID, VPS_PROJECT, deferred, mountPalette, paletteServer } = await import(
  "./fixtures/palette.tsx"
);

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.innerHTML = "";
});

function setup(options: Parameters<typeof mountPalette>[0] = {}) {
  const view = mountPalette(options);
  unmount = view.unmount;
  return view;
}

const press = (target: EventTarget, key: string, init: KeyboardEventInit = {}) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const box = () => {
  const found = document.querySelector<HTMLInputElement>('[role="combobox"]');
  if (!found) throw new Error("combobox");
  return found;
};
const options = () => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
const titles = () => options().map((el) => el.querySelector(".pal-title")?.textContent ?? "");
const selected = () => document.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
const pressedChip = () => document.querySelector<HTMLElement>('.pal-chip[aria-pressed="true"]')?.dataset.filter;

const type = (value: string) => {
  const input = box();
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

async function open() {
  const before = document.getElementById("before") as HTMLButtonElement;
  before.focus();
  press(before, "k", { ctrlKey: true });
  await waitFor(() => dialog() !== null && document.activeElement === box());
}

const adeThread = (id: string, title: string) => ({ kind: "threads" as const, id, title, subtitle: "loja-checkout" });

describe("regras puras da palette", () => {
  test("termo da VPS só com o alfabeto que o proxy aceita; caminho com kinds e limit", () => {
    expect(vpsSearchTerm("  login   bug ")).toBe("login+bug");
    expect(vpsSearchTerm("ação 100%")).toBe("ação+100");
    expect(vpsSearchTerm("<script>alert(1)</script>")).toBe("script+alert+1+script");
    expect(vpsSearchTerm("a..b / c#d e&f=g ?h")).toBe("a.b+c+d+e+f+g+h");
    expect(vpsSearchTerm("tess@qa: v1.2-rc_3,x")).toBe("tess@qa:+v1.2-rc_3,x");
    expect(vpsSearchTerm("%%% <>")).toBe("");
    expect([...vpsSearchTerm("ç".repeat(200))]).toHaveLength(120);
    expect(searchPath({ query: "nota fiscal" })).toBe("/search?q=nota+fiscal");
    expect(searchPath({ query: "x", kinds: ["bots", "messages"], limit: 99 })).toBe(
      "/search?q=x&kinds=bots,messages&limit=50",
    );
    expect(searchPath({ query: "x", kinds: [] })).toBeUndefined();
    expect(searchPath({ query: "<>" })).toBeUndefined();
  });

  test("filtros, modo só ações, rotas e realce por divisão de strings", () => {
    expect(filterKinds("all").ade).toEqual(["projects", "threads", "messages", "files"]);
    expect(filterKinds("files")).toEqual({ ade: ["files"], vps: [] });
    expect(filterKinds("routines")).toEqual({ ade: [], vps: ["routines"] });
    expect(nextFilter("all", false)).toBe("sessions");
    expect(nextFilter("all", true)).toBe("files");
    expect(nextFilter("files", false)).toBe("all");
    expect(actionsOnlyTerm("> bot")).toBe("bot");
    expect(actionsOnlyTerm("  >")).toBe("");
    expect(actionsOnlyTerm("bot >")).toBeUndefined();
    expect(newSessionPath("p 1", "corrigir & testar")).toBe("/new/p%201?prompt=corrigir%20%26%20testar");
    expect(newSessionPath(undefined)).toBe("/new");
    expect(botDmPath(BOT_ID, { draft: "oi tess" })).toBe(`/bots/${BOT_ID}?draft=oi+tess`);
    expect(highlightParts("Imposto e IMPOSTO", "imposto")).toEqual([
      { text: "Imposto", match: true },
      { text: " e ", match: false },
      { text: "IMPOSTO", match: true },
    ]);
    expect(highlightParts("a.b (c)", "(c)")).toEqual([
      { text: "a.b ", match: false },
      { text: "(c)", match: true },
    ]);
    expect(highlightParts("nada", "")).toEqual([{ text: "nada", match: false }]);
  });
});

describe("palette ⌘K", () => {
  test("Ctrl+K e ⌘K abrem de qualquer lugar; Esc fecha e devolve o foco", async () => {
    setup();
    expect(dialog()).toBeNull();
    await open();
    const shown = dialog();
    expect(shown?.getAttribute("aria-modal")).toBe("true");
    expect(shown?.getAttribute("aria-label")).toBe("Procurar ou pedir");
    expect(box().getAttribute("aria-controls")).toBe(document.querySelector('[role="listbox"]')?.id ?? "x");
    // Sem texto: Recentes e Ações.
    expect(titles()[0]).toBe("Corrigir imposto no checkout");
    expect(titles()).toContain("Abrir Decisões");
    press(box(), "Escape");
    await waitFor(() => dialog() === null);
    expect(document.activeElement?.id).toBe("before");

    // ⌘K (metaKey) também abre; Alt/Shift não.
    press(window, "k", { altKey: true, ctrlKey: true });
    await settle();
    expect(dialog()).toBeNull();
    press(window, "K", { metaKey: true });
    await waitFor(() => dialog() !== null);
  });

  test("↑/↓ andam com aria-activedescendant, Tab troca o filtro e Enter abre o item", async () => {
    const server = paletteServer();
    server.ade = async (request) =>
      request.kinds.includes("threads")
        ? [adeThread("t-1", "Imposto do frete"), adeThread("t-2", "Testes de imposto por estado")]
        : [];
    server.vps = async () => [
      { kind: "routines", id: VPS_PROJECT, title: "Testes de imposto do checkout", subtitle: "Loja" },
    ];
    const view = setup({ server });
    await open();
    type("imposto");
    await waitFor(() => titles().includes("Testes de imposto do checkout"));
    expect(titles().slice(0, 3)).toEqual([
      "Imposto do frete",
      "Testes de imposto por estado",
      "Testes de imposto do checkout",
    ]);
    // Seções na ordem da tela, a última é Ações (texto livre).
    const groups = Array.from(document.querySelectorAll(".pal-group")).map((el) => el.textContent);
    expect(groups).toEqual(["Sessões", "Rotinas", "Ações"]);
    expect(titles()).toContain("Nova sessão sobre “imposto”");
    expect(titles()).toContain("Pedir a Tess · QA sobre “imposto”");

    expect(box().getAttribute("aria-activedescendant")).toBe(options()[0]?.id ?? "x");
    press(box(), "ArrowDown");
    await settle();
    expect(box().getAttribute("aria-activedescendant")).toBe(options()[1]?.id ?? "x");
    expect(selected()?.textContent).toContain("Testes de imposto por estado");
    press(box(), "ArrowUp");
    press(box(), "ArrowUp");
    await settle();
    // Dá a volta: do primeiro vai para o último.
    expect(selected()).toBe(options().at(-1) ?? null);

    // Tab: próximo chip (Sessões), Shift+Tab volta; a busca refaz com as categorias do chip.
    expect(pressedChip()).toBe("all");
    press(box(), "Tab");
    await waitFor(() => pressedChip() === "sessions");
    await waitFor(() => server.adeCalls.at(-1)?.kinds.join() === "threads");
    expect(document.activeElement).toBe(box());
    const vpsBefore = server.vpsCalls.length;
    await settle(10);
    expect(server.vpsCalls.length).toBe(vpsBefore);
    press(box(), "Tab", { shiftKey: true });
    await waitFor(() => pressedChip() === "all");
    // Clique num chip também filtra.
    (document.querySelector('.pal-chip[data-filter="routines"]') as HTMLElement).click();
    await waitFor(() => server.vpsCalls.at(-1)?.kinds.join() === "routines");
    expect(server.adeCalls.at(-1)?.kinds.join()).not.toBe("routines");

    (document.querySelector('.pal-chip[data-filter="all"]') as HTMLElement).click();
    await waitFor(() => titles()[0] === "Imposto do frete");
    press(box(), "ArrowDown");
    press(box(), "Enter");
    await waitFor(() => dialog() === null);
    expect(view.visited).toEqual(["/thread/t-2"]);
  });

  test("cada tipo de resultado abre na rota certa", async () => {
    const server = paletteServer();
    server.ade = async () => [
      { kind: "projects", id: ADE_PROJECT, title: "loja-checkout" },
      { kind: "messages", id: "m-1", title: "Corrigir", snippet: "o caixa falhou", threadId: "t-9" },
      { kind: "files", id: "src/caixa.ts", title: "caixa.ts", path: "src/caixa.ts", projectId: ADE_PROJECT },
    ];
    server.vps = async () => [
      { kind: "bots", id: BOT_ID, title: "Caixa bot" },
      { kind: "projects", id: VPS_PROJECT, title: "Caixa" },
      { kind: "tasks", id: BOT_ID, title: "Caixa quebrado", projectId: VPS_PROJECT },
      {
        kind: "messages",
        id: VPS_PROJECT,
        title: "Tess · QA",
        snippet: "caixa ok",
        botId: BOT_ID,
        projectId: VPS_PROJECT,
      },
    ];
    const view = setup({ server });
    const expected: Record<string, string> = {
      "loja-checkout": `/new/${ADE_PROJECT}`,
      "o caixa falhou": "/thread/t-9",
      "caixa.ts": `file:${ADE_PROJECT}:src/caixa.ts`,
      "Caixa bot": `/bots/${BOT_ID}`,
      Caixa: `/bot-projects/${VPS_PROJECT}`,
      "Caixa quebrado": `/bot-projects/${VPS_PROJECT}/board`,
      "caixa ok": `/bots/${BOT_ID}?project=${VPS_PROJECT}`,
      "Pedir a Tess · QA sobre “caixa”": `/bots/${BOT_ID}?draft=caixa`,
      "Nova sessão sobre “caixa”": `/new/${ADE_PROJECT}?prompt=caixa`,
    };
    for (const [title, path] of Object.entries(expected)) {
      await open();
      type("caixa");
      await waitFor(() => titles().includes(title));
      const option = options().find((el) => el.querySelector(".pal-title")?.textContent === title);
      option?.click();
      await waitFor(() => dialog() === null);
      expect(view.visited.at(-1)).toBe(path);
    }
  });

  test("> mostra só ações, sem chips, e Enter faz a ação", async () => {
    const view = setup();
    await open();
    type("> tema");
    await settle();
    expect(document.querySelector(".pal-filters")).toBeNull();
    expect(titles()).toEqual(["Usar tema escuro"]);
    expect(document.querySelector(".pal-foot")?.textContent).toContain("só ações, porque a busca começa com");
    expect(view.server.adeCalls).toHaveLength(0);
    press(box(), "Tab");
    expect(document.activeElement).toBe(box());
    press(box(), "Enter");
    await waitFor(() => dialog() === null);
    expect(view.visited).toEqual(["theme:dark"]);

    await open();
    type(">");
    await settle();
    expect(titles()).toEqual([
      "Nova sessão",
      "Criar bot",
      "Novo projeto de bots",
      "Abrir Decisões",
      "Abrir Ferramentas",
      "Abrir Rotinas",
      "Abrir Tarefas",
      "Abrir Cofre de chaves",
      "Abrir Uso e custo",
      "Abrir Auditoria",
      "Ajustes",
      "Usar tema claro",
      "Usar modo Avançado",
    ]);
    type("> decisoes");
    await settle();
    expect(titles()).toEqual(["Abrir Decisões"]);
    expect(document.querySelector('[role="option"] mark')).toBeNull();
    type("> xyz");
    await settle();
    expect(options()).toHaveLength(0);
    expect(document.querySelector(".pal-empty")?.textContent).toContain("Nenhuma ação com “xyz”.");
  });

  test("VPS fora ou sem pareamento: a ADE continua e o rodapé avisa", async () => {
    const server = paletteServer();
    server.link = "offline";
    server.ade = async () => [adeThread("t-1", "Nota fiscal")];
    setup({ server });
    await open();
    type("nota");
    await waitFor(() => titles().includes("Nota fiscal"));
    expect(server.vpsCalls).toHaveLength(0);
    expect(document.querySelector('[data-notice="offline"]')?.textContent).toBe(
      "VPS fora · mostrando resultados locais",
    );

    // A VPS diz que está online mas não responde: a ADE já está na tela e o aviso aparece.
    server.link = "online";
    server.vps = () => Promise.reject({ code: "network" });
    type("nota f");
    await waitFor(() => server.vpsCalls.length === 1);
    await waitFor(() => document.querySelector('[data-notice="offline"]') !== null);
    expect(titles()).toContain("Nota fiscal");

    server.link = "unpaired";
    type("nota fi");
    await waitFor(() => document.querySelector('[data-notice="unpaired"]') !== null);
    expect(document.querySelector('[data-notice="unpaired"]')?.textContent).toBe(
      "Sem VPS pareada · mostrando resultados locais",
    );
    expect(server.vpsCalls).toHaveLength(1);
  });

  test("debounce de 150 ms e descarte da resposta antiga", async () => {
    const server = paletteServer();
    const slow = deferred<readonly ReturnType<typeof adeThread>[]>();
    server.ade = (request) =>
      request.query === "imp" ? slow.promise : Promise.resolve([adeThread("t-new", "Imposto novo")]);
    setup({ server, debounceMs: 150 });
    await open();
    type("i");
    type("im");
    type("imp");
    await settle(60);
    expect(server.adeCalls).toHaveLength(0);
    await waitFor(() => server.adeCalls.length === 1);
    expect(server.adeCalls[0]?.query).toBe("imp");
    expect(server.adeCalls[0]?.activeProjectId).toBe(ADE_PROJECT);

    type("imposto");
    await waitFor(() => titles().includes("Imposto novo"));
    expect(server.adeCalls.map((call) => call.query)).toEqual(["imp", "imposto"]);
    // A resposta de "imp" chega depois: fica de fora.
    slow.resolve([adeThread("t-old", "Imp antigo")]);
    await settle(20);
    expect(titles()).not.toContain("Imp antigo");
    expect(titles()).toContain("Imposto novo");

    // Limpar o texto cancela a busca pendente.
    type("nota");
    type("");
    await settle(200);
    expect(server.adeCalls).toHaveLength(2);
    expect(titles()[0]).toBe("Corrigir imposto no checkout");
  });

  test("realce seguro: <script> e <img onerror> aparecem como texto", async () => {
    const server = paletteServer();
    const evil = '<img src=x onerror="alert(1)"> img';
    server.ade = async () => [
      {
        kind: "messages",
        id: "m-x",
        title: "<script>alert(1)</script> img",
        snippet: evil,
        threadId: "t-x",
      },
    ];
    server.vps = async () => [{ kind: "bots", id: BOT_ID, title: "<b>img</b>", subtitle: "<script>x()</script>" }];
    setup({ server });
    await open();
    type("img");
    await waitFor(() => titles().includes(evil));
    const body = document.querySelector('[role="listbox"]') as HTMLElement;
    expect(body.querySelector("script")).toBeNull();
    expect(body.querySelector("img")).toBeNull();
    expect(body.querySelector("b")).toBeNull();
    expect(body.textContent).toContain("<script>alert(1)</script> img");
    expect(body.textContent).toContain("<b>img</b>");
    const marks = Array.from(body.querySelectorAll("mark")).map((el) => el.textContent);
    expect(marks.length).toBeGreaterThan(3);
    expect(marks.every((text) => text === "img")).toBe(true);
  });

  test("em inglês, a palette sai traduzida", async () => {
    setup({ locale: "en", withVps: false });
    await open();
    expect(dialog()?.getAttribute("aria-label")).toBe("Search or ask");
    expect(Array.from(document.querySelectorAll(".pal-chip")).map((el) => el.textContent)).toEqual([
      "All",
      "Sessions",
      "Bots",
      "Projects",
      "Routines",
      "Tasks",
      "Messages",
      "Files",
    ]);
    // Sem VPS no app (web sem desktop), não há aviso.
    expect(document.querySelector("[data-notice]")).toBeNull();
  });
});
