/**
 * Modo simples/Avançado e Ferramentas em tiles (spec M3-08 [3.8.3], teste obrigatório 3 na parte de `uiMode`):
 * padrão simples, persistência entre reinícios (localStorage e ajustes do ade-server), alternância por Ajustes e
 * pela palette, controles avançados ocultos e visíveis, payload igual ao salvar no modo simples e a grade de
 * tiles pelo teclado.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";

import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const { memoryStore } = await import("../src/lib/prefs/storage.ts");
const { adeUiModeRemote, createUiMode, DEFAULT_UI_MODE, loadUiMode, UI_MODE_STORAGE_KEY } = await import(
  "../src/lib/prefs/uiMode.ts"
);
const { actionItems } = await import("../src/shell/palette/actions.ts");
const { gridKeyTarget, memoryProject, toolPath, visibleTools } = await import("../src/bots/ToolsHubPage.tsx");
const { mountProvider, mountTools } = await import("./fixtures/ui-mode.tsx");
const { fakeApi, mountSettings } = await import("./fixtures/settings.tsx");
const { BOT_TESS, mountBotForm } = await import("./fixtures/bots-form.tsx");
const { mountRoutines } = await import("./fixtures/routines.tsx");
const { botProject } = await import("./fixtures/bot-projects.tsx");

type UiMode = "simple" | "advanced";

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.innerHTML = "";
});

const press = (target: EventTarget, key: string) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

const buttonByText = (root: ParentNode, text: string): HTMLButtonElement => {
  const found = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
    (item) => item.textContent?.trim() === text,
  );
  if (found === undefined) throw new Error(`missing button "${text}"`);
  return found;
};
const hasButton = (root: ParentNode, text: string) =>
  Array.from(root.querySelectorAll("button")).some((item) => item.textContent?.trim() === text);

/** O segmentado do modo dentro de `root`: o botão pressionado e os dois botões. */
const modeSwitch = (root: ParentNode) => {
  const group = root.querySelector<HTMLElement>(".ui-mode-switch fieldset");
  if (group === null) throw new Error("missing mode switch");
  const [simple, advanced] = Array.from(group.querySelectorAll<HTMLButtonElement>("button"));
  if (simple === undefined || advanced === undefined) throw new Error("missing mode buttons");
  return { group, simple, advanced, pressed: () => group.querySelector('[aria-pressed="true"]')?.textContent };
};

function fakeRemote(initial: UiMode | undefined) {
  let saved = initial;
  const writes: UiMode[] = [];
  return {
    writes,
    saved: () => saved,
    remote: {
      read: async () => saved,
      write: async (mode: UiMode) => {
        writes.push(mode);
        saved = mode;
      },
    },
  };
}

describe("preferência uiMode", () => {
  test("padrão simples; valor desconhecido também vira simples", () => {
    expect(DEFAULT_UI_MODE).toBe("simple");
    expect(loadUiMode(memoryStore())).toBe("simple");
    expect(loadUiMode(undefined)).toBe("simple");
    expect(loadUiMode(memoryStore({ [UI_MODE_STORAGE_KEY]: "expert" }))).toBe("simple");
    expect(createUiMode({ store: memoryStore() }).mode()).toBe("simple");
  });

  test("persiste no localStorage entre reinícios", () => {
    const store = memoryStore();
    const first = createUiMode({ store });
    first.setMode("advanced");
    flush();
    expect(first.mode()).toBe("advanced");
    expect(first.advanced()).toBe(true);
    expect(store.data.get(UI_MODE_STORAGE_KEY)).toBe("advanced");

    // Reinício: um controlador novo sobre o mesmo armazenamento.
    const second = createUiMode({ store });
    expect(second.mode()).toBe("advanced");
    second.toggle();
    flush();
    expect(createUiMode({ store }).mode()).toBe("simple");
  });

  test("persiste nos ajustes do ade-server e os adota ao abrir", async () => {
    const server = fakeRemote("advanced");
    const store = memoryStore();
    const ui = createUiMode({ store, remote: server.remote });
    expect(ui.mode()).toBe("simple");
    await ui.sync();
    flush();
    expect(ui.mode()).toBe("advanced");
    expect(store.data.get(UI_MODE_STORAGE_KEY)).toBe("advanced");

    ui.toggle();
    flush();
    expect(server.writes).toEqual(["simple"]);

    // Outra abertura, com o localStorage vazio: vale o que o servidor guardou.
    const restarted = createUiMode({ store: memoryStore(), remote: server.remote });
    await restarted.sync();
    flush();
    expect(restarted.mode()).toBe("simple");
  });

  test("a escolha feita nesta abertura vence uma resposta atrasada; sem servidor, fica o local", async () => {
    let answer: (mode: UiMode) => void = () => {};
    const late = createUiMode({
      store: memoryStore(),
      remote: { read: () => new Promise<UiMode>((resolve) => (answer = resolve)), write: async () => {} },
    });
    const pending = late.sync();
    late.setMode("advanced");
    answer("simple");
    await pending;
    flush();
    expect(late.mode()).toBe("advanced");

    const offline = createUiMode({
      store: memoryStore({ [UI_MODE_STORAGE_KEY]: "advanced" }),
      remote: {
        read: async () => Promise.reject(new Error("offline")),
        write: async () => Promise.reject(new Error("offline")),
      },
    });
    await offline.sync();
    offline.setMode("simple");
    await settle();
    expect(offline.mode()).toBe("simple");
  });

  test("adeUiModeRemote usa settings.get e settings.update", async () => {
    const patches: unknown[] = [];
    let uiMode: UiMode | undefined = "advanced";
    const rpc = {
      "settings.get": () => Effect.succeed({ settings: { uiMode }, defaults: {} }),
      "settings.update": (patch: { uiMode: UiMode }) => {
        patches.push(patch);
        uiMode = patch.uiMode;
        return Effect.succeed({ settings: { uiMode }, defaults: {} });
      },
    };
    const remote = adeUiModeRemote({
      run: (f) => Effect.runPromise(f(rpc as never) as Effect.Effect<never>),
    });
    expect(await remote.read()).toBe("advanced");
    await remote.write("simple");
    expect(patches).toEqual([{ uiMode: "simple" }]);
    uiMode = undefined;
    expect(await remote.read()).toBeUndefined();
  });

  test("o provider lê o servidor quando a conexão abre e o seletor alterna", async () => {
    const server = fakeRemote("advanced");
    const view = mountProvider(server.remote);
    unmount = view.unmount;
    const probe = () => view.root.querySelector("output")?.textContent;
    expect(probe()).toBe("simple");
    expect(view.root.textContent).toContain("dica do modo simples");

    view.setConnection("open");
    await waitFor(() => probe() === "advanced");
    expect(view.root.textContent).not.toContain("dica do modo simples");

    const parts = modeSwitch(view.root);
    expect(parts.group.getAttribute("aria-labelledby")).toBeTruthy();
    expect(parts.pressed()).toBe("Avançado");
    parts.simple.click();
    flush();
    expect(probe()).toBe("simple");
    expect(server.writes).toEqual(["simple"]);
    expect(view.store.data.get(UI_MODE_STORAGE_KEY)).toBe("simple");
  });
});

describe("alternância pela palette e por Ajustes", () => {
  test("a ação da palette alterna o modo e o rótulo diz o próximo", () => {
    const store = memoryStore();
    const ui = createUiMode({ store });
    const env = {
      navigate: () => {},
      openFile: () => {},
      toggleTheme: () => {},
      isDark: () => false,
      toggleUiMode: () => ui.toggle(),
      isAdvanced: () => ui.advanced(),
      activeProject: () => undefined,
      bots: () => [],
      recentThreads: () => [],
    };
    const t = (key: string) => key;
    const find = () => actionItems(env, t as never, "uiMode").find((item) => item.key === "action:ui-mode");
    expect(find()?.title).toBe("palette.action.uiModeAdvanced");
    find()?.run();
    flush();
    expect(ui.mode()).toBe("advanced");
    expect(store.data.get(UI_MODE_STORAGE_KEY)).toBe("advanced");
    expect(find()?.title).toBe("palette.action.uiModeSimple");
    expect(actionItems(env, t as never, "tools").map((item) => item.key)).toContain("action:tools");
  });

  test("Ajustes › Geral alterna e salva no localStorage e no servidor", async () => {
    const server = fakeRemote(undefined);
    const view = mountSettings({ section: "general", uiMode: "simple", uiModeRemote: server.remote });
    unmount = view.unmount;
    await settle();
    expect(view.root.textContent).toContain("Modo da interface");
    const parts = modeSwitch(view.root);
    const label = document.getElementById(parts.group.getAttribute("aria-labelledby") ?? "");
    expect(label?.textContent).toBe("Modo da interface");
    expect(parts.pressed()).toBe("Simples");
    parts.advanced.click();
    await settle();
    expect(parts.pressed()).toBe("Avançado");
    expect(view.uiMode.mode()).toBe("advanced");
    expect(view.store.data.get(UI_MODE_STORAGE_KEY)).toBe("advanced");
    expect(server.writes).toEqual(["advanced"]);
  });

  test("Ajustes › Agentes: o esforço só aparece no Avançado", async () => {
    const server = fakeApi();
    const view = mountSettings({ section: "agents", api: server.api, uiMode: "simple" });
    unmount = view.unmount;
    await waitFor(() => view.root.textContent?.includes("Modelo padrão") === true);
    expect(view.root.textContent).not.toContain("Esforço padrão");
    view.uiMode.setMode("advanced");
    await settle();
    expect(view.root.textContent).toContain("Esforço padrão");
  });
});

describe("controles avançados nas telas de bots", () => {
  const withFallback = {
    ...BOT_TESS,
    fallback: { kind: "api" as const, model: "openai/gpt-5", authorized: true },
  };

  async function saveIn(mode: UiMode) {
    const patches: unknown[] = [];
    const permissions: unknown[] = [];
    const view = mountBotForm(
      {
        mode: "edit",
        bot: withFallback,
        existingBots: [withFallback],
        connection: "connected",
        permissionApi: {
          permissions: async () => ({
            gitRead: true,
            gitWrite: true,
            allowMerge: true,
            allowDeploy: false,
            updatedAt: "2026-12-01",
          }),
          patchPermissions: async (_id, changes) => {
            permissions.push(changes);
            return { gitRead: true, gitWrite: true, allowMerge: true, allowDeploy: false, updatedAt: "2026-12-02" };
          },
        },
        onSubmitUpdate: async (_id, patch) => {
          patches.push(patch);
          return { ok: true, data: withFallback };
        },
      },
      "pt-BR",
      mode,
    );
    await settle();
    return { view, patches, permissions };
  }

  test("modo simples esconde reserva, pasta e permissões de Git; o Avançado mostra", async () => {
    const simple = await saveIn("simple");
    unmount = simple.view.unmount;
    const root = simple.view.root;
    expect(root.textContent).not.toContain("Reserva");
    expect(root.textContent).not.toContain("Pasta no volume do bot");
    expect(root.textContent).not.toContain("Permissões de Git e publicação");
    expect(root.querySelector('[id^="bot-volume-"]')).toBeNull();
    expect(root.textContent).toContain("ficam no modo Avançado");

    // O seletor no topo do formulário alterna na hora.
    modeSwitch(root).advanced.click();
    await settle();
    expect(root.textContent).toContain("Reserva");
    expect(root.textContent).toContain("Pasta no volume do bot");
    expect(root.textContent).toContain("Permissões de Git e publicação");
    expect(root.textContent).not.toContain("ficam no modo Avançado");
  });

  test("salvar no modo simples envia o mesmo payload do Avançado e preserva o que está oculto", async () => {
    const sent: Record<UiMode, { patches: unknown[]; permissions: unknown[] }> = {
      simple: { patches: [], permissions: [] },
      advanced: { patches: [], permissions: [] },
    };
    for (const mode of ["simple", "advanced"] as const) {
      const run = await saveIn(mode);
      buttonByText(run.view.root, "Salvar").click();
      await settle();
      sent[mode] = { patches: run.patches, permissions: run.permissions };
      run.view.unmount();
      document.body.innerHTML = "";
    }
    expect(sent.simple.patches).toHaveLength(1);
    expect(sent.simple.patches).toEqual(sent.advanced.patches);
    expect(sent.simple.permissions).toEqual(sent.advanced.permissions);
    expect(sent.simple.permissions).toEqual([]);
    expect((sent.simple.patches[0] as { fallback?: unknown }).fallback).toEqual(withFallback.fallback);
  });

  test("rotinas: webhook, segredo e identificadores só no Avançado", async () => {
    const routine = {
      id: "00000000-0000-4000-8000-000000000003",
      botId: "11111111-1111-4111-8111-111111111111",
      projectId: "33333333-3333-4333-8333-333333333333",
      conversationId: "44444444-4444-4444-8444-444444444444",
      name: "Rotina webhook",
      prompt: "Resuma",
      triggerKind: "webhook",
      triggerConfig: { hookId: "00000000-0000-4000-8000-000000000009" },
      preapprovals: [{ tool: "git.merge_pr", targetPattern: "org/repo" }],
      state: "active",
      version: 1,
      updatedAt: "2026-12-15T10:00:00.000Z",
    };
    const transport = async (req: { method: string; path: string }) =>
      req.method === "GET" && req.path === "/routines"
        ? { status: 200, body: { items: [routine], nextCursor: null } }
        : { status: 200, body: { items: [], nextCursor: null } };

    for (const mode of ["simple", "advanced"] as const) {
      const view = mountRoutines(transport, mode);
      await waitFor(() => view.root.querySelectorAll("tbody tr").length === 1);
      buttonByText(view.root, "Rotina webhook").click();
      await settle();
      const advanced = mode === "advanced";
      expect(hasButton(view.root, "Copiar URL do webhook")).toBe(advanced);
      expect(hasButton(view.root, "Rotacionar segredo")).toBe(advanced);
      expect(view.root.querySelector("#routine-detail code")?.textContent === "git.merge_pr").toBe(advanced);
      expect(view.root.textContent?.includes("Webhook, segredo e identificadores")).toBe(!advanced);
      // O nome legível da ação aparece nos dois modos.
      expect(view.root.querySelector("#routine-detail li")?.textContent).toContain("org/repo");
      view.unmount();
      document.body.innerHTML = "";
    }
  });
});

describe("Ferramentas em tiles", () => {
  const routine = (state: "active" | "paused") => ({ state }) as never;

  test("regras puras: tiles por modo, caminhos e teclado na grade", () => {
    expect(visibleTools(false)).toEqual([
      "tasks",
      "routines",
      "memory",
      "skills",
      "connectors",
      "whatsapp",
      "usage",
      "vault",
    ]);
    expect(visibleTools(true)).toEqual([
      "tasks",
      "routines",
      "memory",
      "skills",
      "connectors",
      "whatsapp",
      "usage",
      "vault",
      "audit",
    ]);
    expect(toolPath("tasks")).toBe("/board");
    expect(toolPath("routines")).toBe("/routines");
    expect(toolPath("usage")).toBe("/settings/usage");
    expect(toolPath("vault")).toBe("/settings/keys");
    expect(toolPath("audit")).toBe("/settings/audit");
    expect(toolPath("memory")).toBe("/bot-projects/new");
    expect(toolPath("skills")).toBe("/skills");
    expect(toolPath("connectors")).toBe("/connectors");
    expect(toolPath("whatsapp")).toBe("/whatsapp");
    const personal = botProject("p", "Pessoal", [], { personal: true });
    const alpha = botProject("a", "Alfa", []);
    const old = botProject("o", "Antigo", [], { archivedAt: "2026-12-01T00:00:00.000Z" });
    expect(memoryProject([personal, old, alpha])?.id).toBe("a");
    expect(toolPath("memory", [personal])).toBe("/bot-projects/p");
    expect(toolPath("connectors", [personal])).toBe("/bot-projects/p/connectors");

    expect(gridKeyTarget("ArrowRight", 0, 6, 3)).toBe(1);
    expect(gridKeyTarget("ArrowLeft", 0, 6, 3)).toBeUndefined();
    expect(gridKeyTarget("ArrowDown", 1, 6, 3)).toBe(4);
    expect(gridKeyTarget("ArrowUp", 4, 6, 3)).toBe(1);
    expect(gridKeyTarget("ArrowDown", 4, 6, 3)).toBeUndefined();
    expect(gridKeyTarget("Home", 4, 6, 3)).toBe(0);
    expect(gridKeyTarget("End", 0, 6, 3)).toBe(5);
    expect(gridKeyTarget("Enter", 0, 6, 3)).toBeUndefined();
  });

  test("simples sem Auditoria; Avançado com; número de rotinas ativas e projetos", async () => {
    const view = mountTools({
      routines: [routine("active"), routine("active"), routine("paused")],
      projects: [botProject("a", "Alfa", []), botProject("p", "Pessoal", [], { personal: true })],
    });
    unmount = view.unmount;
    const tiles = () => Array.from(view.root.querySelectorAll<HTMLButtonElement>(".tool-tile"));
    const names = () => tiles().map((tile) => tile.dataset.tool);
    expect(names()).toEqual(["tasks", "routines", "memory", "skills", "connectors", "whatsapp", "usage", "vault"]);
    expect(view.root.textContent).toContain("A Auditoria aparece no modo Avançado.");
    await waitFor(() => view.root.textContent?.includes("2 ativas") === true);
    expect(view.root.textContent).toContain("2 projetos");

    // Cada tile tem nome e descrição acessíveis.
    const first = tiles()[0];
    expect(document.getElementById(first?.getAttribute("aria-labelledby") ?? "")?.textContent).toBe("Tarefas");
    expect(document.getElementById(first?.getAttribute("aria-describedby") ?? "")?.textContent).toContain("quadro");

    modeSwitch(view.root).advanced.click();
    await settle();
    expect(names()).toEqual([
      "tasks",
      "routines",
      "memory",
      "skills",
      "connectors",
      "whatsapp",
      "usage",
      "vault",
      "audit",
    ]);
    expect(view.root.textContent).not.toContain("A Auditoria aparece no modo Avançado.");
  });

  test("navegável por teclado: setas, Home e End movem o foco; Enter/clique abre", async () => {
    const view = mountTools({ mode: "advanced", projects: [botProject("a", "Alfa", [])] });
    unmount = view.unmount;
    const tiles = Array.from(view.root.querySelectorAll<HTMLButtonElement>(".tool-tile"));
    expect(tiles).toHaveLength(9);
    // Todos ficam na ordem do Tab (nenhum tabindex negativo).
    expect(tiles.every((tile) => tile.tabIndex === 0)).toBe(true);
    tiles[0]?.focus();
    press(tiles[0] as HTMLButtonElement, "ArrowRight");
    expect(document.activeElement).toBe(tiles[1] ?? null);
    press(tiles[1] as HTMLButtonElement, "End");
    expect(document.activeElement).toBe(tiles[8] ?? null);
    press(tiles[8] as HTMLButtonElement, "ArrowLeft");
    expect(document.activeElement).toBe(tiles[7] ?? null);
    press(tiles[7] as HTMLButtonElement, "Home");
    expect(document.activeElement).toBe(tiles[0] ?? null);

    tiles[1]?.click();
    tiles[2]?.click();
    tiles[3]?.click();
    tiles[4]?.click();
    tiles[5]?.click();
    tiles[8]?.click();
    expect(view.visited).toEqual([
      "/routines",
      "/bot-projects/a",
      "/skills",
      "/bot-projects/a/connectors",
      "/whatsapp",
      "/settings/audit",
    ]);
  });

  test("sem VPS, o tile de Rotinas fica sem número", async () => {
    const view = mountTools({ routines: new Error("offline"), locale: "en" });
    unmount = view.unmount;
    await settle();
    expect(view.root.textContent).toContain("Routines");
    expect(view.root.textContent).not.toContain("active");
    expect(view.root.querySelector(".tool-tile-count")).toBeNull();
  });
});
