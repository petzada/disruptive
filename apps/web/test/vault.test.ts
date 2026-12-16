import { expect, test } from "bun:test";
import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const { BOT_TESS } = await import("./fixtures/bots-form.tsx");
const { checkout, mountVault, mountRequest } = await import("./fixtures/vault.tsx");
const { createVault } = await import("../src/lib/bots/vault.ts");
const marker = "sentinel-179-only";
const access = { botIds: [], projectIds: [], allBots: false, ade: false };
const secret = { id: "key", type: "api_key", version: 3, name: "example", access };
const listing = (items: unknown[]) => ({ status: 200, body: { items, nextCursor: null } });
function type(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
}
const get = (selector: string) =>
  document.querySelector<HTMLInputElement>(selector) ??
  (() => {
    throw Error(selector);
  })();
function submit() {
  get(".vault-form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}
test("pedido na DM, escopo mínimo, erro, teclado, clique duplo e sentinela", async () => {
  let creates = 0,
    resolves = 0;
  let scope: unknown;
  const vault = createVault(async (req) => {
    if (req.method === "GET") return listing([]);
    if (req.path === "/secrets") {
      creates++;
      const data = req.body as { access: unknown; value: string };
      scope = data.access;
      if (data.value !== marker) throw Error("value");
      if (creates === 1) throw Error(marker);
      return { status: 201, body: { ...secret, access: scope, value: marker } };
    }
    if (req.path === "/key-requests/request/resolve" && !JSON.stringify(req).includes(marker)) resolves++;
    if (resolves === 1) throw Error(marker);
    return { status: 204, body: null };
  });
  const db = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  let opened = false;
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: {
      open() {
        opened = true;
        throw Error("unexpected database access");
      },
    },
  });
  const emitted: string[] = [];
  const capture = (event: Event) => {
    if (event instanceof CustomEvent) emitted.push(JSON.stringify(event.detail));
  };
  const original = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function (event) {
    capture(event);
    return original.call(this, event);
  };
  const view = mountRequest(vault, "pt-BR");
  try {
    await waitFor(() => !!view.root.querySelector("[type=password]"));
    const name = get(".vault-form input:not([type])");
    const password = get("[type=password]");
    type(name, "example");
    type(password, marker);
    submit();
    submit();
    expect(password.value).toBe("");
    await settle();
    expect(creates).toBe(1);
    expect(scope).toEqual({ ...access, botIds: [view.botId], projectIds: ["project-a"] });
    expect(name.value).toBe("example");
    expect(view.root.textContent).toContain("Não foi possível salvar");
    type(password, marker);
    password.dispatchEvent(
      new KeyboardEvent("keydown", { ctrlKey: true, key: "Enter", bubbles: true, cancelable: true }),
    );
    await settle();
    expect(password.value).toBe("");
    expect(view.root.textContent).toContain("Chave salva");
    submit();
    await settle();
    expect(creates).toBe(2);
    expect(resolves).toBe(2);
    expect(view.root.textContent).toContain("Chave fornecida");
    expect(
      JSON.stringify([
        view.chat.state,
        view.frame,
        emitted,
        history.state,
        location.href,
        localStorage,
        sessionStorage,
        view.root.innerHTML,
      ]),
    ).not.toContain(marker);
    expect(opened).toBe(false);
    expect(view.chat.state.cards[0]?.state).toBe("resolved");
  } finally {
    EventTarget.prototype.dispatchEvent = original;
    if (db) Object.defineProperty(globalThis, "indexedDB", db);
    else Reflect.deleteProperty(globalThis, "indexedDB");
    view.unmount();
  }
});
test("existing grants are preserved and expanding requires explicit confirmation", async () => {
  let sent: unknown;
  const view = mountRequest(
    createVault(async (req) => {
      if (req.method === "GET") return listing([{ ...secret, access: { ...access, botIds: ["old"] } }]);
      if (req.path.startsWith("/connections/"))
        return { status: 200, body: { provider: req.path.split("/")[2], state: "ok" } };
      sent = req.body;
      return { status: 204, body: null };
    }),
    "en",
  );
  try {
    await waitFor(() => !!view.root.querySelector("[data-confirm]"));
    expect(view.root.textContent).toContain("I confirm the wider access");
    submit();
    expect(sent).toBeUndefined();
    get("[data-confirm]").click();
    flush();
    const boxes = view.root.querySelectorAll<HTMLInputElement>("[type=checkbox]");
    boxes[2]?.click();
    flush();
    submit();
    expect(sent).toBeUndefined();
    get("[data-confirm]").click();
    flush();
    submit();
    await settle();
    expect(sent).toEqual({
      secretId: "key",
      version: 3,
      access: { ...access, botIds: ["old", view.botId], projectIds: ["project-a"], allBots: true },
    });
    expect(view.root.textContent).toContain("Key provided");
  } finally {
    view.unmount();
  }
});
test("listagem só com metadados e confirmação de troca, revogação e remoção", async () => {
  const writes: string[] = [];
  const vault = createVault(async (req) => {
    if (req.method === "GET") return listing([{ ...secret, value: marker, access: { ...access, ade: true } }]);
    writes.push(req.method);
    if (req.method === "PATCH" && writes.length === 2) expect(req.body).toEqual({ version: 3, access });
    return { status: 200, body: secret };
  });
  expect(JSON.stringify(await vault.list())).not.toContain(marker);
  const view = mountVault(vault);
  try {
    await waitFor(() => !!view.root.querySelector("tbody button"));
    expect(view.root.innerHTML).not.toContain(marker);
    expect(view.root.textContent).toContain("ADE");
    for (const action of ["Trocar", "Revogar acessos", "Remover"]) {
      const count = writes.length;
      get(`[aria-label="${action} example"]`).click();
      flush();
      expect(writes.length).toBe(count);
      if (action === "Trocar") type(get("[type=password]"), marker);
      submit();
      await settle();
    }
    expect(writes).toEqual(["PATCH", "PATCH", "DELETE"]);
    expect(view.root.innerHTML).not.toContain(marker);
  } finally {
    view.unmount();
  }
});

test("Cloudflare master usa o nome reservado e a listagem percorre o cursor", async () => {
  let saved: unknown;
  const view = mountVault(
    createVault(async (req) => {
      if (req.path === "/secrets" && req.method === "GET")
        return { status: 200, body: { items: [], nextCursor: "more" } };
      if (req.path === "/secrets?after=more") return listing([secret]);
      const { name, type, access } = req.body as typeof secret;
      saved = { name, type, access };
      return { status: 201, body: { ...secret, name, type, access } };
    }),
  );
  try {
    await waitFor(() => !!view.root.querySelector("tbody button"));
    get(".vault-bar button").click();
    flush();
    const kind = get("select");
    kind.value = "cloudflare_master";
    kind.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
    type(get("[type=password]"), marker);
    submit();
    await settle();
    expect(saved).toEqual({ name: "cloudflare_master", type: "api_key", access });
    expect(view.root.textContent).toContain("Token master do Cloudflare");
  } finally {
    view.unmount();
  }
});

test("cofre seleciona bots e projetos pelo nome e só aceita Ctrl+Enter após confirmar o escopo atual", async () => {
  let saved: unknown;
  const view = mountVault(
    createVault(async (req) => {
      if (req.method === "GET") return listing([]);
      saved = (req.body as { access: unknown }).access;
      return { status: 201, body: { ...secret, access: saved } };
    }),
  );
  try {
    await waitFor(() => !!view.root.querySelector(".vault-bar button"));
    get(".vault-bar button").click();
    flush();
    // Bots e projetos chegam de cargas assíncronas separadas; sob carga a segunda pode atrasar.
    await waitFor(() => view.root.querySelectorAll("input[type=checkbox]").length >= 6);
    const choices = Array.from(view.root.querySelectorAll<HTMLInputElement>("input[type=checkbox]"));
    expect(choices.map((box) => box.closest("label")?.textContent?.trim())).toEqual([
      BOT_TESS.name,
      "Deploy",
      // Projetos de bots reais da VPS (GET /projects), com "Pessoal" por último.
      checkout.name,
      "Pessoal",
      "Todos os bots",
      "ADE",
    ]);
    expect(choices.every((box) => !box.checked && box.tabIndex === 0)).toBe(true);
    expect(view.root.querySelectorAll(".vault-form input:not([type])")).toHaveLength(1);
    type(get(".vault-form input:not([type])"), secret.name);
    type(get("[type=password]"), marker);
    function activate(box: HTMLInputElement) {
      box.focus();
      expect(document.activeElement).toBe(box);
      box.click();
      flush();
    }
    function shortcut() {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { ctrlKey: true, key: "Enter", bubbles: true, cancelable: true }),
      );
    }
    const [bot, , project, , , ade] = choices;
    if (!bot || !project || !ade) throw Error("missing choices");
    activate(bot);
    shortcut();
    expect(saved).toBeUndefined();
    activate(get("[data-confirm]"));
    activate(project);
    expect(get("[data-confirm]").checked).toBe(false);
    activate(ade);
    shortcut();
    expect(saved).toBeUndefined();
    activate(get("[data-confirm]"));
    shortcut();
    // Sob carga no CI o salvamento assíncrono pode levar mais que um tique.
    await waitFor(
      () => saved !== undefined && !!view.root.querySelector(".vault-table")?.textContent?.includes(checkout.name),
    );
    expect(saved).toEqual({ ...access, botIds: [BOT_TESS.id], projectIds: [checkout.id], ade: true });
    const table = get(".vault-table");
    expect(table.textContent).toContain(BOT_TESS.name);
    expect(table.textContent).toContain(checkout.name);
    expect(table.textContent).not.toContain(checkout.id);
  } finally {
    view.unmount();
  }
});
