import { describe, expect, test } from "bun:test";

import { GitHubAuthMissing, type GitHubIssue, NoRemote } from "@disruptive/contracts";

import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { mountIssueComposer, mountPicker, summary } = await import("./fixtures/issues.tsx");
const { issueParam, newThreadPath } = await import("../src/issues/route.ts");
const { threadCreateInput } = await import("../src/issues/issueDraft.tsx");
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");

const dialog = () => document.querySelector<HTMLElement>(".issue-picker");
const input = () => {
  const found = document.querySelector<HTMLInputElement>(".issue-search-input");
  if (found === null) throw new Error("missing search");
  return found;
};
const options = () => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
const press = (target: Element, key: string) => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  flush();
};
const type = (value: string) => {
  input().value = value;
  input().dispatchEvent(new Event("input", { bubbles: true }));
  flush();
};
const buttonWith = (text: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((item) =>
    item.textContent?.includes(text),
  );
  if (found === undefined) throw new Error(`missing button "${text}"`);
  return found;
};

describe("IssuePicker", () => {
  test("lists the open issues; arrows move, Enter picks the active one and closes", async () => {
    const picker = mountPicker(async () => ({ issues: [summary(3, { comments: 2 }), summary(1)] }));
    await waitFor(() => options().length === 2);
    expect(dialog()?.textContent).toContain("Issues abertas de disruptive");
    expect(options()[0]?.textContent).toContain("Issue 3");
    expect(options()[0]?.textContent).toContain("#3 · marcio · 2 comentários");
    expect(options()[0]?.getAttribute("aria-selected")).toBe("true");
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[0]?.id ?? "");

    press(input(), "ArrowDown");
    expect(options()[1]?.getAttribute("aria-selected")).toBe("true");
    press(input(), "ArrowDown");
    expect(options()[1]?.getAttribute("aria-selected")).toBe("true");
    press(input(), "ArrowUp");
    press(input(), "ArrowDown");
    press(input(), "Enter");
    expect(picker.picked.map((issue) => issue.number)).toEqual([1]);
    expect(picker.open()).toBe(false);
    picker.unmount();
  });

  test("the search waits for a pause, drops stale answers, and says when nothing matches", async () => {
    const picker = mountPicker(async (query) => ({ issues: query === "" ? [summary(1)] : [] }));
    await waitFor(() => options().length === 1);
    type("cu");
    type("cupom");
    await waitFor(() => picker.calls.length === 2);
    await settle(20);
    expect(picker.calls).toEqual([
      { query: "", page: 1 },
      { query: "cupom", page: 1 },
    ]);
    expect(dialog()?.textContent).toContain("Nenhuma issue aberta para “cupom”.");
    picker.unmount();
  });

  test("'Carregar mais' asks for the next page and appends it", async () => {
    const picker = mountPicker(async (_query, page) =>
      page === 1 ? { issues: [summary(9)], nextPage: 2 } : { issues: [summary(8)] },
    );
    await waitFor(() => options().length === 1);
    buttonWith("Carregar mais").click();
    await waitFor(() => options().length === 2);
    expect(picker.calls.at(-1)).toEqual({ query: "", page: 2 });
    expect(document.body.textContent).not.toContain("Carregar mais");
    picker.unmount();
  });

  test("empty, no token ('Conecte o GitHub' opens Ajustes), no GitHub remote, other error with retry", async () => {
    const empty = mountPicker(async () => ({ issues: [] }));
    await waitFor(() => dialog()?.textContent?.includes("Nenhuma issue aberta neste repositório.") === true);
    empty.unmount();

    const noAuth = mountPicker(async () => Promise.reject(new GitHubAuthMissing()));
    await waitFor(() => dialog()?.textContent?.includes("Conecte o GitHub") === true);
    buttonWith("Abrir Ajustes").click();
    flush();
    expect(noAuth.connected()).toBe(1);
    expect(noAuth.open()).toBe(false);
    noAuth.unmount();

    const noRemote = mountPicker(async () => Promise.reject(new NoRemote()));
    await waitFor(() => dialog()?.textContent?.includes("Projeto sem GitHub") === true);
    noRemote.unmount();

    let fail = true;
    const broken = mountPicker(async () => {
      if (fail) throw new Error("boom");
      return { issues: [summary(2)] };
    });
    await waitFor(() => dialog()?.textContent?.includes("Não consegui listar as issues.") === true);
    fail = false;
    buttonWith("Tentar de novo").click();
    await waitFor(() => options().length === 1);
    broken.unmount();
  });

  test("titles are text, never markup", async () => {
    const picker = mountPicker(async () => ({ issues: [summary(5, { title: "<img src=x onerror=alert(1)>" })] }));
    await waitFor(() => options().length === 1);
    expect(options()[0]?.querySelector("img")).toBeNull();
    expect(options()[0]?.textContent).toContain("<img src=x onerror=alert(1)>");
    picker.unmount();
  });
});

describe("issue → new thread", () => {
  const issue: GitHubIssue = {
    number: 54,
    title: "Issue vira thread",
    url: "https://github.com/petzada/disruptive/issues/54",
    body: "corpo",
    labels: [],
    author: "marcio",
    state: "open",
    comments: [],
    message: "Implemente esta issue. Siga o CLAUDE.md do repositório.\n\n## Issue\ncorpo",
  };

  test("the composer starts with the message, editable; sending creates the thread with issueNumber/issueTitle", async () => {
    const asked: Array<[string, number]> = [];
    const view = mountIssueComposer(async (projectId, number) => {
      asked.push([projectId, number]);
      return issue;
    });
    const box = () => view.root.querySelector<HTMLTextAreaElement>("textarea");
    await waitFor(() => box()?.value === issue.message);
    expect(asked).toEqual([["p1", 54]]);
    const textarea = box() as HTMLTextAreaElement;
    textarea.value = `${issue.message}\nUse a API nova.`;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    press(textarea, "Enter");
    await waitFor(() => view.created.length === 1);
    expect(view.created[0]).toEqual({
      projectId: "p1",
      text: `${issue.message}\nUse a API nova.`,
      issueNumber: 54,
      issueTitle: "Issue vira thread",
    });
    view.unmount();
  });

  test("routes and payload helpers", () => {
    expect(newThreadPath("p 1")).toBe("/new/p%201");
    expect(newThreadPath("p1", 54)).toBe("/new/p1?issue=54");
    expect(issueParam("54")).toBe(54);
    expect(issueParam(["7"])).toBe(7);
    expect(issueParam("0")).toBeUndefined();
    expect(issueParam("5x")).toBeUndefined();
    expect(issueParam(undefined)).toBeUndefined();
    expect(threadCreateInput("p1", "oi", undefined)).toEqual({ projectId: "p1", text: "oi" });
  });
});
