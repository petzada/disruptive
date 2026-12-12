import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const { createUpdater } = await import("../src/lib/updater/index.ts");
const { REQUIRED_ATTRIBUTION } = await import("../src/settings/about/attribution.ts");
const fixtures = await import("./fixtures/about.tsx");

type Updater = ReturnType<typeof createUpdater>;
type UpdatePort = Parameters<typeof createUpdater>[0];

const ATTRIBUTION = "Based on agentes.chat by AGENTESCHAT, LLC";

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
});

function mountAbout(updater: Updater, options: Parameters<typeof fixtures.mountAbout>[1] = {}) {
  const mounted = fixtures.mountAbout(updater, options);
  unmount = mounted.unmount;
  return mounted;
}

const bodyText = () => document.body.textContent ?? "";
const button = (text: string) => {
  const found = Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.includes(text));
  if (found === undefined) throw new Error(`missing button "${text}"`);
  return found;
};
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

const port = (enabled: boolean, check: () => Promise<null> = async () => null): NonNullable<UpdatePort> => ({
  enabled: async () => enabled,
  check,
});

describe("Ajustes › Sobre", () => {
  test("shows the versions, the license, the source code and the attribution exactly once", async () => {
    mountAbout(createUpdater(undefined));
    await settle();
    const text = bodyText();
    expect(text).toContain("Versão 0.4.2");
    expect(text).toContain("Servidor local");
    expect(text).toContain("Versão 0.4.3");
    expect(text).toContain("AGPL-3.0-only");
    expect(count(text, ATTRIBUTION)).toBe(1);
    const source = Array.from(document.querySelectorAll("a")).find((a) =>
      a.textContent?.includes("Abrir o repositório"),
    );
    expect(source?.getAttribute("href")).toBe("https://github.com/petzada/disruptive");
    expect(source?.getAttribute("rel")).toContain("noopener");
  });

  test("the attribution is the same in English (never translated)", async () => {
    mountAbout(createUpdater(undefined), { locale: "en" });
    await settle();
    expect(count(bodyText(), ATTRIBUTION)).toBe(1);
    expect(bodyText()).toContain("In the browser, updates come through the desktop app.");
  });

  test("in the browser: the update comes with the desktop app, with no button", async () => {
    mountAbout(createUpdater(undefined));
    await settle();
    expect(bodyText()).toContain("No navegador, a atualização vem pelo app desktop.");
    expect(() => button("Procurar atualizações")).toThrow();
  });

  test("without the updater key: 'Procurar atualizações' says it is unavailable in this build, without breaking", async () => {
    mountAbout(createUpdater(port(false)));
    await settle();
    button("Procurar atualizações").click();
    await waitFor(() => bodyText().includes("Atualização automática indisponível nesta build."));
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(count(bodyText(), ATTRIBUTION)).toBe(1);
  });

  test("up to date, then the check error with a retry", async () => {
    let fail = false;
    const updater = createUpdater(
      port(true, async () => {
        if (fail) throw new Error("network down");
        return null;
      }),
    );
    mountAbout(updater);
    await settle();
    button("Procurar atualizações").click();
    await waitFor(() => bodyText().includes("Você está na versão mais recente."));
    fail = true;
    button("Procurar atualizações").click();
    await waitFor(() => bodyText().includes("Não deu para procurar atualizações."));
    expect(bodyText()).toContain("Detalhe: network down");
    fail = false;
    button("Tentar de novo").click();
    await waitFor(() => bodyText().includes("Você está na versão mais recente."));
  });

  test("an update: progress while downloading, the notes as text, then 'Reiniciar e atualizar'", async () => {
    let finish: () => void = () => undefined;
    let installs = 0;
    const updater = createUpdater({
      enabled: async () => true,
      check: async () => ({
        version: "0.5.0",
        currentVersion: "0.4.2",
        body: "<b>Novidade</b>",
        async download(onEvent) {
          onEvent?.({ event: "Started", data: { contentLength: 200 } });
          onEvent?.({ event: "Progress", data: { chunkLength: 50 } });
          await new Promise<void>((resolve) => (finish = resolve));
          onEvent?.({ event: "Progress", data: { chunkLength: 150 } });
          onEvent?.({ event: "Finished" });
        },
        async install() {
          installs++;
        },
        async close() {},
      }),
    });
    mountAbout(updater);
    await settle();
    button("Procurar atualizações").click();
    await waitFor(() => bodyText().includes("Baixando a versão 0.5.0: 25%"));
    const bar = document.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute("aria-valuenow")).toBe("25");
    // External text: shown as text, never as HTML.
    expect(bodyText()).toContain("<b>Novidade</b>");
    expect(document.querySelector(".about-notes b + p b")).toBeNull();
    finish();
    await waitFor(() => bodyText().includes("A versão 0.5.0 está pronta para instalar."));
    expect(document.querySelector('[role="progressbar"]')).toBeNull();
    button("Reiniciar e atualizar").click();
    await waitFor(() => installs === 1);
  });

  test("offers the license and the notices to read inside the app", async () => {
    mountAbout(createUpdater(undefined));
    await settle();
    expect(button("Ver licença")).toBeDefined();
    expect(button("Ver avisos")).toBeDefined();
  });
});

describe("license texts", () => {
  const click = (selector: string) => {
    const element = document.querySelector<HTMLButtonElement>(selector);
    if (element === null) throw new Error(`missing ${selector}`);
    element.click();
  };

  test("the third-party notices open inside the app as plain text, and Esc closes only them", async () => {
    const asked: string[] = [];
    unmount = fixtures.mountLegalDocs(async (doc) => {
      asked.push(doc);
      return "# Avisos de terceiros\n<script>x</script>";
    }).unmount;
    click(".open-notices");
    await waitFor(() => document.querySelector(".about-doc pre") !== null);
    expect(asked).toEqual(["notices"]);
    expect(document.querySelector(".about-doc pre")?.textContent).toBe("# Avisos de terceiros\n<script>x</script>");
    expect(document.querySelector(".about-doc script")).toBeNull();
    // Esc closes only the text: the key does not reach Ajustes (which also closes on Esc).
    let reached = false;
    const listener = (event: KeyboardEvent) => {
      if (event.key === "Escape") reached = true;
    };
    window.addEventListener("keydown", listener);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    window.removeEventListener("keydown", listener);
    await waitFor(() => document.querySelector(".about-doc") === null);
    expect(reached).toBe(false);
  });

  test("a license text that fails to load says so", async () => {
    unmount = fixtures.mountLegalDocs(async () => Promise.reject(new Error("missing"))).unmount;
    click(".open-license");
    await waitFor(() => bodyText().includes("Não consegui abrir o texto."));
  });
});

describe("update notice in the shell", () => {
  const mountNotice = (updater: Updater, running: () => number) => {
    unmount = fixtures.mountNotice(updater, running).unmount;
  };

  test("without a provider it uses the app's controller (here, the browser: nothing to show)", async () => {
    unmount = fixtures.mountNoticeWithoutProvider().unmount;
    await settle();
    expect(bodyText()).toBe("");
  });

  test("stays hidden without the key or with nothing to install", async () => {
    const updater = createUpdater(port(false));
    mountNotice(updater, () => 0);
    await updater.check();
    await settle();
    expect(bodyText()).toBe("");
  });

  test("offers 'Atualizar e reiniciar' and waits for the running turns", async () => {
    let installs = 0;
    const updater = createUpdater({
      enabled: async () => true,
      check: async () => ({
        version: "0.5.0",
        currentVersion: "0.4.2",
        async download() {},
        async install() {
          installs++;
        },
        async close() {},
      }),
    });
    mountNotice(updater, () => 1);
    await updater.check();
    await settle();
    expect(bodyText()).toContain("A versão 0.5.0 do disruptive está pronta.");
    expect(count(bodyText(), ATTRIBUTION)).toBe(0);
    button("Reiniciar e atualizar").click();
    await waitFor(() => bodyText().includes("instala quando 1 turno terminar"));
    expect(installs).toBe(0);
    updater.setRunningTurns(0);
    await waitFor(() => installs === 1);
    updater.stop();
  });
});

describe("required attribution", () => {
  const root = join(import.meta.dir, "..", "..", "..");
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : [path];
    });

  test("lives in one place of the code, and only Ajustes › Sobre uses it", () => {
    expect(REQUIRED_ATTRIBUTION).toBe(ATTRIBUTION);
    const scanned = [...files(join(root, "apps", "web", "src")), ...files(join(root, "packages", "i18n"))].filter(
      (path) => !path.includes("node_modules"),
    );
    const holders = scanned
      .filter((path) => readFileSync(path, "utf8").includes(ATTRIBUTION))
      .map((path) => relative(root, path).replaceAll("\\", "/"));
    expect(holders).toEqual(["apps/web/src/settings/about/attribution.ts"]);
    const users = scanned
      .filter((path) => readFileSync(path, "utf8").includes("REQUIRED_ATTRIBUTION"))
      .map((path) => relative(root, path).replaceAll("\\", "/"))
      .sort();
    expect(users).toEqual(["apps/web/src/settings/AboutSection.tsx", "apps/web/src/settings/about/attribution.ts"]);
  });
});
