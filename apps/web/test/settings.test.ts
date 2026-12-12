import { afterEach, describe, expect, test } from "bun:test";

import { GitHubError, InvalidSetting } from "@disruptive/contracts";

import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { fakeApi, fakeVault, mountSettings, providers } = await import("./fixtures/settings.tsx");
const { claudeState } = await import("../src/settings/AgentsSection.tsx");
const { SHORTCUT_GROUPS } = await import("../src/settings/ShortcutsSection.tsx");
const { isSettingsSection, settingsPath } = await import("../src/settings/sections.ts");
const { keyHint, loadKeyHint, saveKeyHint, clearKeyHint } = await import("../src/lib/prefs/keyHints.ts");
const { loadNotificationPreference, saveNotificationPreference, shouldNotify } = await import(
  "../src/lib/prefs/notifications.ts"
);
const { memoryStore } = await import("../src/lib/prefs/storage.ts");
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");

const TEST_KEY = "sk-ant-test-0000000000000000wxyz";
const TEST_TOKEN = "ghp_testtoken0000000000000000000000";

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  localStorage.clear();
});

const byText = (selector: string, text: string) =>
  Array.from(document.querySelectorAll<HTMLElement>(selector)).find((element) => element.textContent?.includes(text));
const button = (text: string) => {
  const found = byText("button", text);
  if (found === undefined) throw new Error(`missing button "${text}"`);
  return found;
};
const typeInto = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
};
const submit = (input: HTMLElement) => {
  const form = input.closest("form");
  if (form === null) throw new Error("missing form");
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
};
const bodyText = () => document.body.textContent ?? "";
const bodyHtml = () => document.body.innerHTML;

describe("pure helpers", () => {
  test("routes of the sections", () => {
    expect(settingsPath()).toBe("/settings/general");
    expect(settingsPath("github")).toBe("/settings/github");
    expect(isSettingsSection("keys")).toBe(true);
    expect(isSettingsSection("vault")).toBe(false);
    expect(isSettingsSection(undefined)).toBe(false);
  });

  test("key hint keeps only the last 4 characters, never short secrets", () => {
    expect(keyHint(TEST_KEY)).toBe("wxyz");
    expect(keyHint("short")).toBe("");
    const store = memoryStore();
    saveKeyHint(store, "a", keyHint(TEST_KEY));
    expect(loadKeyHint(store, "a")).toBe("wxyz");
    clearKeyHint(store, "a");
    expect(loadKeyHint(store, "a")).toBeUndefined();
  });

  test("notifications preference", () => {
    const store = memoryStore();
    expect(loadNotificationPreference(store)).toBe("unfocused");
    saveNotificationPreference(store, "never");
    expect(loadNotificationPreference(store)).toBe("never");
    expect(shouldNotify("always", true)).toBe(true);
    expect(shouldNotify("unfocused", true)).toBe(false);
    expect(shouldNotify("unfocused", false)).toBe(true);
    expect(shouldNotify("never", false)).toBe(false);
  });

  test("Claude Code state", () => {
    expect(claudeState(undefined, true, false)).toBe("checking");
    expect(claudeState(undefined, false, true)).toBe("failed");
    expect(claudeState(providers().claude, false, false)).toBe("ok");
    expect(claudeState(providers({ loggedIn: false }).claude, false, false)).toBe("signedOut");
    expect(claudeState(providers({ installed: false, loggedIn: false }).claude, false, false)).toBe("missing");
    expect(claudeState(providers({ outdated: true }).claude, false, false)).toBe("outdated");
  });

  test("shortcuts list of screen 13", () => {
    expect(SHORTCUT_GROUPS.map((group) => group.id)).toEqual([
      "general",
      "tabs",
      "conversation",
      "approvals",
      "review",
    ]);
    expect(SHORTCUT_GROUPS.flatMap((group) => group.items).length).toBe(21);
  });
});

describe("Ajustes screen", () => {
  test("menu marks the section and navigates; Esc goes back", async () => {
    const { api } = fakeApi();
    const view = mountSettings({ section: "general", api });
    unmount = view.unmount;
    await settle();
    const current = document.querySelector('[aria-current="page"]');
    expect(current?.textContent).toContain("Geral");
    byText(".set-nav a", "GitHub")?.click();
    expect(view.navigated).toEqual(["github"]);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(view.backs()).toBe(1);
  });

  test("Geral: saves a folder on Enter and shows the server's InvalidSetting on the field", async () => {
    const server = fakeApi();
    const view = mountSettings({ section: "general", api: server.api });
    unmount = view.unmount;
    await waitFor(() => document.querySelector(".set-path input") !== null);
    const input = document.querySelector<HTMLInputElement>(".set-path input");
    if (input === null) throw new Error("missing path input");
    // Shows the server default as placeholder when nothing is set.
    expect(input.placeholder).toContain(".disruptive");

    typeInto(input, "D:\\worktrees");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(server.calls.update).toEqual([{ worktreesDir: "D:\\worktrees" }]);
    expect(server.current().settings.worktreesDir).toBe("D:\\worktrees");

    server.control.failNext = new InvalidSetting({ key: "worktreesDir" });
    typeInto(input, "relativo");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    await waitFor(() => bodyText().includes("Use um caminho completo"));
    expect(server.current().settings.worktreesDir).toBe("D:\\worktrees");
  });

  test("Geral: theme and notifications are local preferences", async () => {
    const view = mountSettings({ section: "general", api: fakeApi().api });
    unmount = view.unmount;
    await settle();
    button("Escuro").click();
    flush();
    expect(view.prefs.theme()).toBe("dark");
    expect(button("Escuro").getAttribute("aria-pressed")).toBe("true");
    button("Nunca").click();
    flush();
    expect(view.prefs.notifications()).toBe("never");
  });

  test("Geral without the server explains it and keeps the local preferences", async () => {
    const view = mountSettings({ section: "general" });
    unmount = view.unmount;
    await settle();
    expect(bodyText()).toContain("Sem conexão com o servidor do app");
    expect(byText("button", "Escuro")).toBeDefined();
  });

  test("Agentes: Claude Code card, recheck and agent defaults", async () => {
    const server = fakeApi();
    const view = mountSettings({ section: "agents", api: server.api });
    unmount = view.unmount;
    await waitFor(() => bodyText().includes("conectado"));
    expect(bodyText()).toContain("v2.1.0");
    button("Verificar de novo").click();
    await settle();
    expect(server.calls.providers).toEqual([false, true]);

    button("Pular permissões").click();
    await settle();
    const connectors = document.querySelector<HTMLElement>('[aria-label="Conectores do claude.ai"]');
    if (connectors === null) throw new Error("missing connectors switch");
    connectors.click();
    await settle();
    expect(server.calls.update).toEqual([{ defaultPermissionMode: "bypass" }, { claudeAiConnectors: true }]);
    expect(server.current().settings.claudeAiConnectors).toBe(true);
  });

  test("Chaves: the key goes to the vault once and only its last 4 show", async () => {
    const { vault, saved } = fakeVault();
    const view = mountSettings({ section: "keys", api: fakeApi().api, vault });
    unmount = view.unmount;
    await waitFor(() => document.querySelector('input[type="password"]') !== null);
    expect(bodyText()).toContain("No M2, as chaves passam para o Vault da VPS");
    const input = document.querySelector<HTMLInputElement>('input[type="password"]');
    if (input === null) throw new Error("missing key input");
    typeInto(input, TEST_KEY);
    submit(input);
    await waitFor(() => bodyText().includes("Chave salva"));
    expect(saved.get("anthropic-api-key")).toBe(TEST_KEY);
    expect(bodyHtml()).not.toContain(TEST_KEY);
    expect(bodyHtml()).not.toContain(TEST_KEY.slice(0, -4));
    expect(bodyText()).toContain("•••• wxyz");
    expect(document.querySelector('input[type="password"]')).toBeNull();

    button("Apagar").click();
    await waitFor(() => document.querySelector('input[type="password"]') !== null);
    expect(saved.has("anthropic-api-key")).toBe(false);
    expect(bodyText()).not.toContain("wxyz");
  });

  test("Chaves outside the desktop app says where to store it", async () => {
    const view = mountSettings({ section: "keys", api: fakeApi().api });
    unmount = view.unmount;
    await settle();
    expect(bodyText()).toContain("O cofre só existe no app desktop");
    expect(document.querySelector('input[type="password"]')).toBeNull();
  });

  test("GitHub: connect, token never shown, refused token, disconnect", async () => {
    const server = fakeApi();
    const view = mountSettings({ section: "github", api: server.api });
    unmount = view.unmount;
    await waitFor(() => document.querySelector('input[type="password"]') !== null);
    expect(bodyText()).toContain("Não conectado");
    const input = () => {
      const found = document.querySelector<HTMLInputElement>('input[type="password"]');
      if (found === null) throw new Error("missing token input");
      return found;
    };

    // Refused (401): nothing saved, the field is cleared and says why.
    server.control.refuseToken = new GitHubError({ status: 401, message: "Bad credentials" });
    typeInto(input(), TEST_TOKEN);
    submit(input());
    await waitFor(() => bodyText().includes("O GitHub recusou esse token"));
    expect(input().value).toBe("");
    expect(bodyHtml()).not.toContain(TEST_TOKEN);

    server.control.refuseToken = undefined;
    typeInto(input(), TEST_TOKEN);
    submit(input());
    await waitFor(() => bodyText().includes("Conectado como octo"));
    expect(server.calls.setToken).toEqual([TEST_TOKEN, TEST_TOKEN]);
    expect(bodyHtml()).not.toContain(TEST_TOKEN);
    expect(bodyText()).toContain("Escopos: repo");
    expect(document.querySelector('input[type="password"]')).toBeNull();

    button("Desconectar").click();
    await waitFor(() => bodyText().includes("Não conectado"));
    expect(server.calls.clearToken).toBe(1);
  });

  test("GitHub with a token from GH_TOKEN explains it and offers no form", async () => {
    const view = mountSettings({
      section: "github",
      api: fakeApi({ source: "env", login: "octo" }).api,
    });
    unmount = view.unmount;
    await waitFor(() => bodyText().includes("Conectado como octo"));
    expect(bodyText()).toContain("variável de ambiente");
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(byText("button", "Desconectar")).toBeUndefined();
  });

  test("Atalhos: read-only list filtered by action or key", async () => {
    const view = mountSettings({ section: "shortcuts" });
    unmount = view.unmount;
    await settle();
    expect(document.querySelectorAll("tr.row").length).toBe(21);
    const search = document.querySelector<HTMLInputElement>('input[type="search"]');
    if (search === null) throw new Error("missing search");
    typeInto(search, "aprovacoes");
    expect(document.querySelectorAll("tr.row").length).toBe(1);
    typeInto(search, "ctrl shift");
    expect(document.querySelectorAll("tr.row").length).toBe(3);
    typeInto(search, "nada disso");
    expect(bodyText()).toContain("Nenhum atalho");
  });
});
