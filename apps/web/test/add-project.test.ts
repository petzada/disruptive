import { describe, expect, test } from "bun:test";

import { Cancelled, DestinationExists, GitHubAuthMissing, NotAFolder } from "@disruptive/contracts";

import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { detected, fakeApi, mountClone, mountDetect, mountOpenFolder, project, repo } = await import(
  "./fixtures/add-project.tsx"
);
const { cloneFolderName, filterRepos, isRepoShorthand, joinPath, readRepoQuery } = await import(
  "../src/lib/projects/add.ts"
);
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");

const dialog = () => document.querySelector<HTMLElement>(".add-dialog");
const search = () => {
  const found = document.querySelector<HTMLInputElement>(".add-search-input");
  if (found === null) throw new Error("missing search");
  return found;
};
const options = () => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
const press = (target: Element, key: string) => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  flush();
};
const typeInto = (input: HTMLInputElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
};
const buttonWith = (text: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((item) =>
    item.textContent?.includes(text),
  );
  if (found === undefined) throw new Error(`missing button "${text}"`);
  return found;
};
/** A promise the test settles. */
const deferred = <A>() => {
  let resolve: (value: A) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<A>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
};

describe("add-project helpers", () => {
  test("readRepoQuery tells a URL, an owner and a filter apart", () => {
    expect(readRepoQuery(" https://github.com/a/b ")).toEqual({ kind: "url", repo: "https://github.com/a/b" });
    expect(readRepoQuery("git@gitlab.com:g/r.git")).toEqual({ kind: "url", repo: "git@gitlab.com:g/r.git" });
    expect(readRepoQuery("vercel/")).toEqual({ kind: "owner", owner: "vercel", filter: "" });
    expect(readRepoQuery("vercel/ne")).toEqual({ kind: "owner", owner: "vercel", filter: "ne" });
    expect(readRepoQuery("site")).toEqual({ kind: "filter", filter: "site" });
    expect(isRepoShorthand("petzada/disruptive")).toBe(true);
    expect(isRepoShorthand("petzada/")).toBe(false);
  });

  test("filters, names and paths", () => {
    const repos = [repo("petzada/disruptive"), repo("marct-tecnologia/site")];
    expect(filterRepos(repos, "SITE").map((item) => item.fullName)).toEqual(["marct-tecnologia/site"]);
    expect(cloneFolderName("https://github.com/a/app.git/")).toBe("app");
    expect(cloneFolderName("git@host:g/tool.git")).toBe("tool");
    expect(joinPath("C:\\dev\\", "app")).toBe("C:\\dev\\app");
    expect(joinPath("/home/m/dev", "app")).toBe("/home/m/dev/app");
  });
});

describe("CloneDialog", () => {
  test("lists the repositories, filters as you type and clones the active one with progress", async () => {
    const pending = deferred<ReturnType<typeof project>>();
    const fake = fakeApi({ clone: () => pending.promise });
    const view = mountClone(fake.api);
    await waitFor(() => options().length === 2);
    expect(dialog()?.textContent).toContain("Clonar do GitHub");
    await waitFor(() => dialog()?.textContent?.includes("O clone vai para C:\\dev\\disruptive") === true);

    typeInto(search(), "site");
    expect(options().map((option) => option.dataset.repo)).toEqual(["marct-tecnologia/site"]);
    press(search(), "Enter");
    expect(fake.callsOf("clone")).toEqual([["marct-tecnologia/site", "C:\\dev"]]);

    // Progress of another repo is ignored; ours moves the bar.
    fake.emit({ repo: "other/repo", phase: "receiving", percent: 90 });
    fake.emit({ repo: "marct-tecnologia/site", phase: "receiving", percent: 42 });
    flush();
    const bar = document.querySelector<HTMLElement>('[role="progressbar"]');
    expect(bar?.getAttribute("aria-valuenow")).toBe("42");
    expect(dialog()?.textContent).toContain("Recebendo objetos");
    expect(dialog()?.textContent).toContain("Clonando marct-tecnologia/site");

    pending.resolve(project("site"));
    await waitFor(() => view.open() === false);
    expect(view.cloned.map((item) => item.name)).toEqual(["site"]);
    view.unmount();
  });

  test("dono/ lists that owner; a pasted URL or owner/name is offered first", async () => {
    const fake = fakeApi({
      listRepos: async (owner) => (owner === "vercel" ? [repo("vercel/next.js")] : [repo("petzada/disruptive")]),
    });
    const view = mountClone(fake.api);
    await waitFor(() => options().length === 1);
    typeInto(search(), "vercel/");
    await waitFor(() => options()[0]?.dataset.repo === "vercel/next.js");
    expect(fake.callsOf("listRepos")).toEqual([[undefined], ["vercel"]]);

    typeInto(search(), "file:///C:/repos/local.git");
    expect(options()[0]?.textContent).toContain("Clonar file:///C:/repos/local.git");
    press(search(), "Enter");
    await waitFor(() => fake.callsOf("clone").length === 1);
    expect(fake.callsOf("clone")[0]).toEqual(["file:///C:/repos/local.git", "C:\\dev"]);
    view.unmount();
  });

  test("without a GitHub token: the card links to Ajustes", async () => {
    const fake = fakeApi({ listRepos: async () => Promise.reject(new GitHubAuthMissing()) });
    const view = mountClone(fake.api);
    await waitFor(() => dialog()?.textContent?.includes("Conecte o GitHub") === true);
    buttonWith("Abrir Ajustes › GitHub").click();
    flush();
    expect(view.connected()).toBe(1);
    expect(view.open()).toBe(false);
    view.unmount();
  });

  test("'Cancelar clone' asks the server; Cancelled goes back to the list", async () => {
    const pending = deferred<ReturnType<typeof project>>();
    const fake = fakeApi({
      clone: () => pending.promise,
      cancelClone: async () => {
        pending.reject(new Cancelled());
        return true;
      },
    });
    const view = mountClone(fake.api);
    await waitFor(() => options().length === 2);
    press(search(), "Enter");
    await waitFor(() => document.querySelector('[role="progressbar"]') !== null);
    buttonWith("Cancelar clone").click();
    await waitFor(() => options().length === 2);
    expect(fake.callsOf("cancelClone")).toEqual([["petzada/disruptive"]]);
    expect(view.open()).toBe(true);
    view.unmount();
  });

  test("a failed clone shows why, and 'Voltar' returns to the list", async () => {
    const fake = fakeApi({ clone: async () => Promise.reject(new DestinationExists({ path: "C:\\dev\\disruptive" })) });
    const view = mountClone(fake.api);
    await waitFor(() => options().length === 2);
    await settle(10);
    press(search(), "Enter");
    await waitFor(() => dialog()?.textContent?.includes("O clone não terminou") === true);
    expect(dialog()?.textContent).toContain("Já existe uma pasta com arquivos em C:\\dev\\disruptive");
    buttonWith("Voltar").click();
    await waitFor(() => options().length === 2);
    view.unmount();
  });
});

describe("DetectDialog", () => {
  const checkboxes = () => Array.from(document.querySelectorAll<HTMLInputElement>('.add-check input[type="checkbox"]'));

  test("lists every repository checked; adds the checked ones and keeps the ones that failed", async () => {
    const fake = fakeApi({
      detect: async () => [detected("alpha"), detected("beta"), detected("gamma")],
      addFolder: async (path) => {
        if (path.endsWith("gamma")) throw new NotAFolder();
        return project(path.split("\\").at(-1) ?? path);
      },
    });
    const view = mountDetect(fake.api);
    await waitFor(() => checkboxes().length === 3);
    expect(checkboxes().every((box) => box.checked)).toBe(true);
    expect(dialog()?.textContent).toContain("Marcados: 3 de 3");
    expect(dialog()?.textContent).toContain("Procuro repositórios git em C:\\dev");

    checkboxes()[1]?.click();
    flush();
    expect(dialog()?.textContent).toContain("Marcados: 2 de 3");
    buttonWith("Adicionar 2 projetos").click();
    await waitFor(() => view.added.length === 1 && document.querySelector(".add-check.failed") !== null);
    expect(fake.callsOf("addFolder").map((args) => args[0])).toEqual([
      "C:\\Users\\m\\Documents\\alpha",
      "C:\\Users\\m\\Documents\\gamma",
    ]);
    expect(dialog()?.textContent).toContain("Não entrou: Esse caminho não é uma pasta.");
    expect(view.open()).toBe(true);
    expect(view.done.map((list) => list.map((item) => item.name))).toEqual([["alpha"]]);
    view.unmount();
  });

  test("when every repository went in, the dialog closes and reports them", async () => {
    const fake = fakeApi({ detect: async () => [detected("alpha"), detected("beta")] });
    const view = mountDetect(fake.api);
    await waitFor(() => checkboxes().length === 2);
    buttonWith("Adicionar 2 projetos").click();
    await waitFor(() => view.open() === false);
    expect(view.done.map((list) => list.map((item) => item.name))).toEqual([["alpha", "beta"]]);
    view.unmount();
  });

  test("nothing new: says so", async () => {
    const view = mountDetect(fakeApi().api);
    await waitFor(() => dialog()?.textContent?.includes("Nenhum repositório novo") === true);
    view.unmount();
  });
});

describe("Abrir pasta and dropping folders", () => {
  test("the path dialog asks for a path, shows the error and closes once added (with the no-git notice)", async () => {
    const fake = fakeApi({
      addFolder: async (path) => {
        if (path === "C:\\nope") throw new NotAFolder();
        // A folder without git has no default branch.
        const { defaultBranch: _branch, ...noGit } = project("notes", { path });
        return noGit;
      },
    });
    const view = mountOpenFolder(fake.api);
    view.controller().openFolder();
    await waitFor(() => dialog() !== null);
    buttonWith("Adicionar projeto").click();
    await waitFor(() => dialog()?.textContent?.includes("Informe o caminho da pasta.") === true);

    const input = document.querySelector<HTMLInputElement>(".add-path input");
    if (input === null) throw new Error("missing path");
    typeInto(input, "C:\\nope");
    buttonWith("Adicionar projeto").click();
    await waitFor(() => dialog()?.textContent?.includes("Esse caminho não é uma pasta.") === true);

    typeInto(input, "C:\\notes");
    buttonWith("Adicionar projeto").click();
    await waitFor(() => view.added.length === 1);
    await waitFor(() => view.root.textContent?.includes("Sem git: as threads rodam direto nesta pasta.") === true);
    view.unmount();
  });

  test("dropped folders are added; what is not a folder is listed", async () => {
    const fake = fakeApi({
      addFolder: async (path) => {
        if (path.endsWith(".txt")) throw new NotAFolder();
        return project(path.split("\\").at(-1) ?? path);
      },
    });
    const view = mountOpenFolder(fake.api);
    view.dragOver();
    flush();
    expect(view.controller().dragging()).toBe(true);
    view.drop(["C:\\dev\\one", "C:\\dev\\two"]);
    await waitFor(() => view.root.textContent?.includes("2 projetos entraram na lista.") === true);
    view.drop(["C:\\dev\\three", "C:\\Users\\m\\notas.txt"]);
    await waitFor(() => view.root.textContent?.includes("notas.txt não é uma pasta e ficou de fora.") === true);
    expect(view.added.map((item) => item.name)).toEqual(["one", "two", "three"]);
    view.unmount();
  });
});
