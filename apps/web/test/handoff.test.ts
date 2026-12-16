import { afterEach, expect, test } from "bun:test";
import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const { fixture, botId, projectId, handoffId } = await import("./fixtures/handoff.tsx");
const { mountChat } = await import("./fixtures/dm.tsx");
let view: ReturnType<typeof fixture>;
afterEach(async () => {
  view.unmount();
  await settle();
});
function get<T extends HTMLElement = HTMLInputElement>(selector: string) {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(selector);
  return element;
}
function key(target: HTMLElement, key: string, ctrlKey = false) {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ctrlKey }));
  flush();
}
function type(input: HTMLTextAreaElement | HTMLInputElement, text: string) {
  input.value = text;
  input.setSelectionRange(text.length, text.length);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
}
const ready = () => waitFor(() => document.querySelectorAll(".dialog option").length === 2);
const submit = () => key(get(".dialog textarea"), "Enter", true);

test("@bot abre sem enviar o rascunho, prende o foco e Esc fecha", async () => {
  view = fixture();
  const input = get<HTMLTextAreaElement>(".composer-input");
  input.focus();
  type(input, "rascunho @bot");
  key(input, "Enter");
  await ready();
  expect(input.value).toBe("rascunho ");
  await waitFor(() => get(".dialog").contains(document.activeElement));
  const last = get(".dialog .btn-pri");
  get(".dialog input[type=radio]").click();
  flush();
  last.focus();
  key(last, "Tab");
  expect(document.activeElement).toBe(get(".dialog select"));
  key(get(".dialog select"), "Escape");
  await waitFor(() => !document.querySelector(".dialog"));
  expect(view.pushes).toHaveLength(0);
});

test("exige escolha explícita, filtra segredos e repete o mesmo pedido após falha da VPS", async () => {
  view = fixture(true);
  view.show();
  await ready();
  expect(get(".dialog option").textContent).toContain("Loja");
  expect(get(".dialog").querySelectorAll("code")).toHaveLength(1);
  submit();
  expect(view.pushes).toHaveLength(0);
  get(".dialog input[type=radio]").click();
  flush();
  const objective = get<HTMLTextAreaElement>(".dialog textarea");
  type(objective, " ");
  submit();
  expect(view.pushes).toHaveLength(0);
  type(objective, "Revisar");
  get(".dialog input[aria-label]").click();
  flush();
  submit();
  await waitFor(() => Boolean(document.querySelector(".dialog [role=alert]")));
  expect(objective.value).toBe("Revisar");
  submit();
  await waitFor(() => view.records.length === 1);
  expect(view.pushes).toEqual([{ allowDirty: true }]);
  const posts = view.requests.filter((r) => r.path === "/handoffs");
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
  expect(posts[0]?.body).toMatchObject({
    botId,
    projectId,
    clientMessageId: posts[0]?.idempotencyKey,
    summary: { objective: "Revisar" },
    repo: "org/loja",
    branch: "dsr/teste",
    commitSha: "a".repeat(40),
    files: [{ path: "src/a.ts", kind: "snippet", excerpt: "teste", sha256: "a".repeat(64) }],
  });
  expect(view.records).toEqual([[handoffId, "QA", "Loja"]]);
});
test("commit só com mensagem confirmada", async () => {
  view = fixture();
  view.show();
  await ready();
  document.querySelectorAll<HTMLInputElement>(".dialog input[type=radio]")[1]?.click();
  flush();
  submit();
  expect(view.pushes).toHaveLength(0);
  type(get(".dialog .text input"), "Ajustar total");
  submit();
  await waitFor(() => view.records.length === 1);
  expect(view.pushes).toEqual([{ commitMessage: "Ajustar total" }]);
});
test("marcador abre o projeto e a DM mostra o cartão com trechos como texto", async () => {
  view = fixture();
  expect(view.root.textContent).toContain("Caso passado para QA");
  const hash = window.location.hash;
  get(".marker-link").click();
  await waitFor(() => window.location.hash.includes(projectId));
  expect(window.location.hash).toContain(botId);
  window.location.hash = hash;
  const chat = view.inbox.open(botId, projectId);
  await waitFor(() => chat.state.status === "ready");
  expect(view.requests.find((r) => r.path.endsWith("/dm"))?.body).toEqual({ projectId });
  const dm = mountChat(chat);
  try {
    const card = dm.root.querySelector("article.card");
    for (const value of ["org/loja", "dsr/teste", "Corrigir", "Análise", "Testar", "src/a.ts", "<script>"])
      expect(card?.textContent).toContain(value);
    expect(card?.querySelector("script")).toBeNull();
  } finally {
    dm.unmount();
  }
});

test("sem push, impede caminho local e repete só o marcador se a gravação local falhar", async () => {
  view = fixture(false, true);
  view.show();
  await ready();
  get(".dialog input[type=checkbox]").click();
  flush();
  const objective = get<HTMLTextAreaElement>(".dialog textarea");
  type(objective, "Ver C:\\Users\\dev\\repo");
  submit();
  expect(view.requests.some((r) => r.path === "/handoffs")).toBe(false);
  type(objective, "Ver src/a.ts");
  submit();
  await waitFor(() => view.records.length === 1);
  submit();
  await waitFor(() => view.records.length === 2);
  expect(view.pushes).toHaveLength(0);
  const posts = view.requests.filter((r) => r.path === "/handoffs");
  expect(posts).toHaveLength(1);
  expect(posts[0]?.body).not.toHaveProperty("branch");
  expect(posts[0]?.body).not.toHaveProperty("commitSha");
  expect(posts[0]?.body).toMatchObject({ files: [{ path: "src/a.ts", kind: "repo_ref" }] });
});
