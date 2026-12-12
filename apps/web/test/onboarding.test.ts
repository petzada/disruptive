import { afterEach, describe, expect, test } from "bun:test";

import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { fakeServer, mountFirstRun, onboardingStore, project } = await import("./fixtures/onboarding.tsx");
const { providers } = await import("./fixtures/settings.tsx");
const state = await import("../src/lib/onboarding/state.ts");
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  localStorage.clear();
});

const bodyText = () => document.body.textContent ?? "";
const buttons = (text: string) =>
  Array.from(document.querySelectorAll<HTMLElement>("button, a")).filter(
    (element) => element.textContent?.trim() === text || element.textContent?.includes(text),
  );
/** The button whose text is exactly `text`, else the first that contains it. */
const button = (text: string) => {
  const all = buttons(text);
  const found = all.find((element) => element.textContent?.trim() === text) ?? all[0];
  if (found === undefined) throw new Error(`missing button "${text}"`);
  return found;
};
const currentStep = () => document.querySelector('[aria-current="step"] h2')?.textContent ?? "";
const row = (name: string) =>
  Array.from(document.querySelectorAll<HTMLElement>(".arow")).find(
    (element) => element.querySelector("b")?.textContent === name,
  );

describe("pure logic", () => {
  test("steps, routes and marks", () => {
    expect(state.onboardingSteps).toEqual(["welcome", "tools", "project"]);
    expect(state.nextStep("welcome")).toBe("tools");
    expect(state.nextStep("project")).toBeUndefined();
    expect(state.onboardingPath()).toBe("/welcome");
    expect(state.onboardingPath("tools")).toBe("/welcome/tools");
    expect(state.isOnboardingPath("/welcome")).toBe(true);
    expect(state.isOnboardingPath("/welcome/tools")).toBe(true);
    expect(state.isOnboardingPath("/welcomed")).toBe(false);
    expect(state.stepOfPath("/welcome/project")).toBe("project");
    expect(state.stepOfPath("/welcome/nope")).toBeUndefined();

    const none = new Set<"welcome" | "tools" | "project">();
    expect(state.stepMark("welcome", "tools", none, none)).toBe("done");
    expect(state.stepMark("tools", "tools", none, none)).toBe("now");
    expect(state.stepMark("project", "tools", none, none)).toBe("later");
    expect(state.stepMark("welcome", "tools", none, new Set(["welcome"]))).toBe("skip");
    expect(state.stepMark("project", "welcome", new Set(["project"]), none)).toBe("done");
  });

  test("opens by itself only when never finished and without projects", () => {
    const base = { settingsLoaded: true, completedAt: null, projectsLoaded: true, projectCount: 0 } as const;
    expect(state.shouldAutoOpen(base)).toBe(true);
    expect(state.shouldAutoOpen({ ...base, completedAt: "2026-12-12T10:00:00.000Z" })).toBe(false);
    expect(state.shouldAutoOpen({ ...base, projectCount: 1 })).toBe(false);
    expect(state.shouldAutoOpen({ ...base, settingsLoaded: false })).toBe(false);
    expect(state.shouldAutoOpen({ ...base, projectsLoaded: false })).toBe(false);
  });

  test("tool states and the strip", () => {
    expect(state.claudeToolState(undefined, false, false)).toBe("checking");
    expect(state.claudeToolState(undefined, false, true)).toBe("failed");
    expect(state.claudeToolState(providers().claude, false, false)).toBe("ok");
    expect(state.claudeToolState(providers({ loggedIn: false }).claude, false, false)).toBe("signedOut");
    expect(state.claudeToolState(providers({ installed: false, loggedIn: false }).claude, false, false)).toBe(
      "missing",
    );
    expect(state.claudeToolState(providers({ outdated: true }).claude, false, false)).toBe("outdated");
    expect(state.gitState({ ...providers(), git: { installed: false } }, false, false)).toBe("missing");
    expect(state.githubState({ source: null }, false, false)).toBe("signedOut");
    expect(state.githubState({ source: "keyring" }, false, false)).toBe("signedOut");
    expect(state.githubState({ source: "gh", login: "octo" }, false, false)).toBe("ok");

    const items = state.readyItems({ git: "ok", claude: "signedOut", github: "ok" });
    expect(items.map((item) => item.id)).toEqual(["git", "claude", "github", "vps"]);
    expect(items.filter((item) => item.done).length).toBe(2);
    expect(state.stripVisible(items, false)).toBe(true);
    expect(state.stripVisible(items, true)).toBe(false);
    // VPS is "em breve": it never holds the strip once the rest is green.
    expect(state.stripVisible(state.readyItems({ git: "ok", claude: "ok", github: "ok" }), false)).toBe(false);
  });

  test("Entrar types the executable that was found when its path has no spaces", () => {
    expect(state.loginCommand("claude", "C:\\Users\\ana\\.local\\bin\\claude.exe")).toBe(
      "C:\\Users\\ana\\.local\\bin\\claude.exe auth login",
    );
    expect(state.loginCommand("claude", "C:\\Users\\Ana Lima\\.local\\bin\\claude.exe")).toBe("claude auth login");
    expect(state.loginCommand("claude")).toBe("claude auth login");
    expect(state.loginCommand("github", "C:\\x\\claude.exe")).toBe("gh auth login");
  });
});

describe("first run store", () => {
  test("opens by itself, stays open after a project is added, and finishing saves and closes it", async () => {
    const server = fakeServer();
    const store = onboardingStore(server);
    cleanup = store.dispose;
    expect(store.onboarding.open()).toBe(false);
    await store.settings.load();
    flush();
    expect(store.onboarding.open()).toBe(true);

    store.setProjects([project("loja")]);
    flush();
    expect(store.onboarding.open()).toBe(true);

    expect(await store.onboarding.complete()).toBe(true);
    flush();
    expect(server.updates).toEqual([{ onboardingCompletedAt: "2026-12-12T10:00:00.000Z" }]);
    expect(store.onboarding.open()).toBe(false);
  });

  test("once finished it does not come back on the next start; its route still opens it", async () => {
    const server = fakeServer();
    const first = onboardingStore(server);
    await first.settings.load();
    await first.onboarding.complete();
    first.dispose();

    const next = onboardingStore(server);
    cleanup = next.dispose;
    await next.settings.load();
    flush();
    expect(server.current().settings.onboardingCompletedAt).toBe("2026-12-12T10:00:00.000Z");
    expect(next.onboarding.open()).toBe(false);

    next.setPathname("/welcome/tools");
    flush();
    expect(next.onboarding.open()).toBe(true);
    expect(next.onboarding.initialStep()).toBe("tools");
  });

  test("with projects already there it never opens by itself; without a server, never", async () => {
    const server = fakeServer();
    const store = onboardingStore(server);
    store.setProjects([project("loja")]);
    await store.settings.load();
    flush();
    expect(store.onboarding.open()).toBe(false);
    store.dispose();

    const offline = onboardingStore(undefined);
    cleanup = offline.dispose;
    await offline.settings.load();
    flush();
    expect(offline.onboarding.open()).toBe(false);
    expect(offline.onboarding.showStrip()).toBe(false);
  });

  test("the strip counts git, Claude and GitHub and hides once they are green", async () => {
    const server = fakeServer({ providers: providers({ loggedIn: false }), github: { source: null } });
    const store = onboardingStore(server);
    cleanup = store.dispose;
    expect(store.onboarding.showStrip()).toBe(false);
    await Promise.all([store.settings.loadProviders(false), store.settings.loadGitHub()]);
    flush();
    expect(store.onboarding.ready().filter((item) => item.done).length).toBe(1);
    expect(store.onboarding.showStrip()).toBe(true);

    server.setProviders(providers());
    await store.onboarding.recheck();
    flush();
    expect(server.calls.providers.at(-1)).toBe(true);
    expect(store.onboarding.showStrip()).toBe(true);
    await store.settings.connectGitHub("ghp_test0000000000000000000000000000");
    flush();
    expect(store.onboarding.showStrip()).toBe(false);
  });
});

describe("first run screen", () => {
  test("moves between the steps with Continuar, Pular and Mudar, focusing each step", async () => {
    const server = fakeServer();
    const view = mountFirstRun(server);
    cleanup = view.unmount;
    await settle();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(currentStep()).toContain("Boas-vindas");
    expect(bodyText()).toContain("Passo 1 de 3");

    button("Continuar").click();
    await settle();
    expect(currentStep()).toContain("Ferramentas");
    await waitFor(() => document.activeElement?.textContent?.includes("Ferramentas") === true);

    // Back to step 1 from its "Mudar", then skip it.
    button("Mudar").click();
    await settle();
    expect(currentStep()).toContain("Boas-vindas");
    button("Pular").click();
    await settle();
    expect(currentStep()).toContain("Ferramentas");
    expect(document.querySelector(".check.skip")?.textContent).toContain("pulado");

    // Esc does not close it.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    expect(view.finished).toEqual([]);
    expect(currentStep()).toContain("Ferramentas");
  });

  test("language and theme of step 1 apply right away", async () => {
    const view = mountFirstRun(fakeServer());
    cleanup = view.unmount;
    await settle();
    button("Escuro").click();
    flush();
    expect(view.prefs.theme()).toBe("dark");
  });

  test("Claude Code not installed: says how to install and finds it with Verificar de novo", async () => {
    const server = fakeServer({ providers: providers({ installed: false, loggedIn: false }) });
    const view = mountFirstRun(server, { pathname: "/welcome/tools" });
    cleanup = view.unmount;
    await waitFor(() => row("Claude Code")?.textContent?.includes("não instalado") === true);
    expect(row("Claude Code")?.textContent).toContain("Instalar");
    expect(row("Claude Code")?.textContent).toContain("Não encontrei o Claude Code");
    expect(bodyText()).toContain("Continuar assim mesmo");

    server.setProviders(providers());
    button("Verificar de novo").click();
    await waitFor(() => row("Claude Code")?.textContent?.includes("pronto") === true);
    expect(server.calls.providers).toContain(true);
    expect(row("Claude Code")?.textContent).not.toContain("Instalar");
    expect(bodyText()).not.toContain("Continuar assim mesmo");
  });

  test("Claude Code signed out offers Entrar; outdated offers Atualizar; ok shows the version", async () => {
    const signedOut = mountFirstRun(fakeServer({ providers: providers({ loggedIn: false }) }), {
      pathname: "/welcome/tools",
    });
    await waitFor(() => row("Claude Code")?.textContent?.includes("não entrou") === true);
    expect(row("Claude Code")?.querySelector("button")?.textContent).toContain("Entrar");
    signedOut.unmount();

    const outdated = mountFirstRun(fakeServer({ providers: providers({ outdated: true, version: "1.0.0" }) }), {
      pathname: "/welcome/tools",
    });
    await waitFor(() => row("Claude Code")?.textContent?.includes("desatualizado") === true);
    expect(row("Claude Code")?.textContent).toContain("Atualizar");
    expect(row("Claude Code")?.textContent).toContain("1.0.0");
    outdated.unmount();

    const ok = mountFirstRun(fakeServer(), { pathname: "/welcome/tools" });
    cleanup = ok.unmount;
    await waitFor(() => row("Claude Code")?.textContent?.includes("pronto") === true);
    expect(row("Claude Code")?.textContent).toContain("v2.1.0");
    expect(row("Git")?.textContent).toContain("pronto");
    expect(row("GitHub")?.textContent).toContain("octo");
  });

  test("GitHub: a pasted token goes to github.setToken and is not kept in the field", async () => {
    const server = fakeServer({ github: { source: null } });
    const view = mountFirstRun(server, { pathname: "/welcome/tools" });
    cleanup = view.unmount;
    await waitFor(() => row("GitHub")?.textContent?.includes("Colar token") === true);
    button("Colar token").click();
    flush();
    const input = document.querySelector<HTMLInputElement>('input[type="password"]');
    if (input === null) throw new Error("missing token input");
    input.value = "ghp_test0000000000000000000000000000";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    input.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await waitFor(() => row("GitHub")?.textContent?.includes("pronto") === true);
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(bodyText()).not.toContain("ghp_test");
  });

  test("step 3 lists the detected repositories; opening one adds it and finishes, saved on the server", async () => {
    const server = fakeServer({
      detected: [
        { name: "loja-checkout", path: "C:\\code\\loja-checkout" },
        { name: "docs", path: "C:\\code\\docs" },
      ],
    });
    const view = mountFirstRun(server, { pathname: "/welcome/project" });
    cleanup = view.unmount;
    await waitFor(() => bodyText().includes("Abrir loja-checkout"));
    const radios = document.querySelectorAll<HTMLInputElement>('input[type="radio"]');
    expect(radios.length).toBe(2);
    radios[1]?.click();
    flush();
    button("Abrir docs").click();
    await waitFor(() => view.finished.length === 1);
    expect(server.calls.addFolder).toEqual(["C:\\code\\docs"]);
    expect(view.finished[0]?.path).toBe("C:\\code\\docs");
    expect(server.updates).toEqual([{ onboardingCompletedAt: "2026-12-12T10:00:00.000Z" }]);
  });

  test("step 3 without repositories asks for a folder path", async () => {
    const server = fakeServer();
    const view = mountFirstRun(server, { pathname: "/welcome/project" });
    cleanup = view.unmount;
    await waitFor(() => bodyText().includes("Não achei repositórios"));
    const input = document.querySelector<HTMLInputElement>(".ob-token input");
    if (input === null) throw new Error("missing path input");
    input.value = "C:\\dev\\app";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    input.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await waitFor(() => view.finished.length === 1);
    expect(server.calls.addFolder).toEqual(["C:\\dev\\app"]);
  });

  test("Pular por agora finishes at once and saves the date", async () => {
    const server = fakeServer();
    const view = mountFirstRun(server);
    cleanup = view.unmount;
    await settle();
    button("Pular por agora").click();
    await waitFor(() => view.finished.length === 1);
    expect(view.finished).toEqual([undefined]);
    expect(server.updates).toEqual([{ onboardingCompletedAt: "2026-12-12T10:00:00.000Z" }]);
  });
});
