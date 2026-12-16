import { afterEach, expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { plugin } from "bun";
import { setupDom } from "../../../packages/ui/test/setup.ts";
import { canMerge } from "../src/lib/diff/prReview.ts";

setupDom();
// O controlador e o contexto do diff precisam da mesma instância DOM de Solid que os componentes.
const solid = resolve(dirname(Bun.resolveSync("solid-js/package.json", import.meta.dir)), "dist/solid.js").replaceAll(
  "\\",
  "/",
);
const reactive = /[\\/]src[\\/](lib[\\/]diff[\\/]store|diff[\\/]context)\.ts$/;
plugin({
  name: "diff-dom",
  setup(build) {
    build.onResolve({ filter: /\.ts$/ }, ({ path, importer }) => {
      if (!importer.endsWith(".tsx")) return;
      const file = resolve(dirname(importer), path);
      if (reactive.test(file)) return { path: `${file}?diff-dom` };
    });
    build.onLoad({ filter: /\.ts\?diff-dom$/ }, async ({ path }) => ({
      contents: (await Bun.file(path.split("?")[0] ?? "").text()).replace('from "solid-js"', `from "${solid}"`),
      loader: "ts",
    }));
  },
});
const { screen, review } = await import("./fixtures/pr-review.tsx");
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
let cleanup: () => void;
function render(...args: Parameters<typeof screen>) {
  const view = screen(...args);
  cleanup = view.unmount;
  return view;
}
afterEach(() => {
  cleanup?.();
  localStorage.removeItem("disruptive.review.origin.t");
  window.location.hash = "";
});
function button(label: string, root: ParentNode = document) {
  const result = Array.from(root.querySelectorAll("button")).find((b) => b.textContent?.trim() === label);
  if (!result) throw Error(label);
  return result;
}
test("PWA mostra só o link canônico e o aviso, sem HTML externo", () => {
  const { root, calls } = render("pwa");
  expect(root.querySelector("a")?.href).toBe("https://github.com/org/repo/pull/7");
  expect(root.textContent).toContain("computador");
  expect(root.querySelector("script,img,button")).toBeNull();
  expect(calls).toHaveLength(0);
});
test("desktop abre a thread apenas após o clique e registra a abertura", async () => {
  const { calls } = render("desktop");
  expect(calls).toHaveLength(0);
  button("Abrir na ADE").click();
  await settle();
  expect(calls).toEqual([
    {
      method: "pr.openForReview",
      payload: { repo: "org/repo", prNumber: 7, branch: "fix", botId: "bot", suggestionId: "s" },
    },
    { method: "opened", payload: "s" },
  ]);
  expect(window.location.hash).toContain("/thread/t?review=1");
});
test("repositório ausente oferece clone sem executar automaticamente", async () => {
  const { calls } = render("desktop", true, true);
  button("Abrir na ADE").click();
  await waitFor(() => !!document.querySelector(".add-search-input"));
  expect(document.querySelector<HTMLInputElement>(".add-search-input")?.value).toBe("org/repo");
  expect(calls.some((c) => c.method === "project.clone")).toBe(false);
  await settle();
  document
    .querySelector(".add-search-input")
    ?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await waitFor(() => calls.some((c) => c.method === "opened"));
  expect(calls.filter((c) => c.method === "pr.openForReview")).toHaveLength(2);
  expect(calls.find((c) => c.method === "project.clone")?.payload).toMatchObject({ repo: "org/repo" });
});
test("aprovação envia a linha removida no lado esquerdo", async () => {
  const { calls, root } = render("bar");
  expect(root.querySelector("img,script")).toBeNull();
  button("Aprovar").click();
  await settle();
  expect(calls[0]).toEqual({
    method: "pr.submitReview",
    payload: { threadId: "t", event: "APPROVE", comments: [{ path: "a.ts", line: 3, side: "LEFT", body: "ajuste" }] },
  });
});
test("pedido de mudanças exige resumo e envia retorno delimitado à DM por opção", async () => {
  const { root, calls } = render("bar");
  expect(button("Pedir mudanças").disabled).toBe(true);
  const input = root.querySelector("textarea");
  if (!input) throw Error();
  input.value = "corrigir";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  root.querySelector<HTMLInputElement>("input")?.click();
  flush();
  button("Pedir mudanças").click();
  await settle();
  expect(calls[0]?.payload).toMatchObject({ event: "REQUEST_CHANGES", body: "corrigir" });
  expect(calls[1]?.method).toBe("dm");
  expect(JSON.stringify(calls[1]?.payload)).toContain("a.ts:3 ajuste");
});
test("merge bloqueado pela política e por checks com falha", async () => {
  const { calls } = render("bar", false);
  await settle();
  expect(button("Fazer merge").disabled).toBe(true);
  expect(canMerge({ ...review, checks: [{ kind: "status", status: "failed", name: "CI" }] }, true)).toBe(false);
  expect(calls).toHaveLength(0);
});
test("Esc cancela o diálogo e só confirmar envia método e SHA vistos", async () => {
  const { calls } = render("bar");
  await settle();
  const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
  button("Fazer merge").click();
  await waitFor(() => !!dialog());
  expect(dialog()?.textContent).toContain(review.pr.headSha);
  expect(dialog()?.textContent).toContain("CI");
  expect(
    Array.from(document.querySelectorAll<HTMLOptionElement>('[role="alertdialog"] option'), (option) => [
      option.value,
      option.textContent,
    ]),
  ).toEqual([
    ["squash", "Combinar em um único commit"],
    ["merge", "Criar um commit de merge"],
    ["rebase", "Reaplicar commits na base"],
  ]);
  dialog()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await waitFor(() => !dialog());
  expect(calls).toHaveLength(0);
  button("Fazer merge").click();
  await waitFor(() => !!dialog());
  button("Fazer merge", dialog() ?? document).click();
  await settle();
  expect(calls).toEqual([
    { method: "pr.merge", payload: { threadId: "t", method: "squash", expectedHeadSha: review.pr.headSha } },
  ]);
});

test("permissão revogada durante a confirmação impede o merge", async () => {
  const { calls, revoke } = render("bar");
  await settle();
  button("Fazer merge").click();
  await waitFor(() => !!document.querySelector('[role="alertdialog"]'));
  revoke();
  button("Fazer merge", document.querySelector('[role="alertdialog"]') ?? document).click();
  await settle();
  expect(calls).toHaveLength(0);
  expect(button("Fazer merge").disabled).toBe(true);
});
test("comentário avulso publica o rascunho sem aprovar", async () => {
  const { calls } = render("bar");
  button("Comentar (1 em linha)").click();
  await settle();
  expect(calls[0]?.payload).toMatchObject({
    event: "COMMENT",
    comments: [{ path: "a.ts", line: 3, side: "LEFT", body: "ajuste" }],
  });
});

test("J e K mudam o arquivo, Esc volta e os comentários publicados são texto", async () => {
  const observer = globalThis.IntersectionObserver;
  try {
    Reflect.deleteProperty(globalThis, "IntersectionObserver");
    const { root, calls } = render("diff");
    await waitFor(() => root.querySelectorAll(".dfile").length === 2);
    await waitFor(() => !!root.querySelector(".dfile .dcomment-text"));
    expect(root.querySelector(".dfile .dcomment-text")?.textContent).toBe("<img>");
    expect(root.querySelector(".dcomment img")).toBeNull();
    const press = (key: string) => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true }));
      flush();
    };
    press("j");
    press("j");
    expect(root.querySelector(".dfile.selected")?.getAttribute("aria-label")).toBe("b.ts");
    press("k");
    expect(root.querySelector(".dfile.selected")?.getAttribute("aria-label")).toBe("a.ts");
    const lines = root.querySelector(".dfile.selected .dlines");
    for (const key of ["End", "Enter"]) {
      lines?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      flush();
    }
    const comment = root.querySelector<HTMLTextAreaElement>(".composing textarea");
    if (!comment) throw Error("textarea");
    comment.value = "novo";
    comment.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    comment.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }),
    );
    flush();
    button("Comentar (1 em linha)").click();
    await settle();
    expect(calls.find((c) => c.method === "pr.submitReview")?.payload).toMatchObject({
      comments: [{ path: "a.ts", line: 1, side: "RIGHT", body: "novo" }],
    });
    press("Escape");
    expect(calls.at(-1)?.method).toBe("back");
  } finally {
    globalThis.IntersectionObserver = observer;
  }
});

test("Visto permanece ao atualizar e é invalidado após push mesmo com patch idêntico", async () => {
  const { root, push } = render("diff");
  const seen = () => root.querySelector<HTMLButtonElement>(".dfile .seen-btn");
  await waitFor(() => !!seen());
  seen()?.click();
  flush();
  expect(seen()?.getAttribute("aria-pressed")).toBe("true");
  const refresh = async () => {
    const action = root.querySelector<HTMLButtonElement>('[aria-label="Atualizar PR"]');
    if (!action) throw Error("refresh");
    action.click();
    await settle();
  };
  await refresh();
  expect(seen()?.getAttribute("aria-pressed")).toBe("true");
  push();
  await refresh();
  expect(seen()?.getAttribute("aria-pressed")).toBe("false");
});
