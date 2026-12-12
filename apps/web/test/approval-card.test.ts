import { describe, expect, test } from "bun:test";

import type { Approval } from "@disruptive/contracts";

import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { mountCard, mountPermissionMenu } = await import("./fixtures/approvals.tsx");
const { permissionStep } = await import("../src/lib/thread/approvals.ts");
const { flush, settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");

const approval = (over: Partial<Approval> = {}): Approval => ({
  id: "ap1",
  threadId: "t1",
  kind: "command",
  summary: "bun test",
  detail: "Rodar os testes do checkout",
  status: "pending",
  ...over,
});

const buttons = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLButtonElement>("button"));
const button = (root: HTMLElement, text: string): HTMLButtonElement => {
  const found = buttons(root).find((item) => item.textContent?.includes(text) === true);
  if (found === undefined) throw new Error(`missing button "${text}"`);
  return found;
};
const card = (root: HTMLElement): HTMLElement => {
  const found = root.querySelector<HTMLElement>("[data-approval-id]");
  if (found === null) throw new Error("missing card");
  return found;
};
const press = (target: Element, key: string, init: KeyboardEventInit = {}) => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  flush();
};

describe("ApprovalCard", () => {
  test("pending: says what is asked; Aprovar, Negar and 'Sempre permitir bun test neste projeto'", async () => {
    const mounted = mountCard(approval());
    const el = card(mounted.root);
    expect(el.dataset.approvalState).toBe("pending");
    const titleId = el.getAttribute("aria-labelledby") ?? "";
    expect(document.getElementById(titleId)?.textContent).toBe("Claude Code quer rodar um comando");
    expect(el.querySelector(".cmd")?.textContent).toBe("bun test");
    expect(button(mounted.root, "Aprovar").querySelector(".kbd, kbd")).not.toBeNull();
    button(mounted.root, "Aprovar").click();
    await settle();
    button(mounted.root, "Negar").click();
    await settle();
    const remember = button(mounted.root, "Sempre permitir");
    expect(remember.textContent).toBe("Sempre permitir bun test neste projeto");
    remember.click();
    await settle();
    expect(mounted.decisions).toEqual([
      { approvalId: "ap1", decision: { decision: "approve" } },
      { approvalId: "ap1", decision: { decision: "deny" } },
      { approvalId: "ap1", decision: { decision: "approve", remember: true } },
    ]);
    mounted.unmount();
  });

  test("keyboard: Ctrl+Enter approves and Ctrl+Backspace denies from inside the card", async () => {
    const mounted = mountCard(approval());
    card(mounted.root).focus();
    press(card(mounted.root), "Enter", { ctrlKey: true });
    await settle();
    press(button(mounted.root, "Negar"), "Backspace", { ctrlKey: true });
    await settle();
    expect(mounted.decisions.map((item) => item.decision.decision)).toEqual(["approve", "deny"]);
    mounted.unmount();
  });

  test("while it goes, Aprovar spins and the others wait; a failure shows inside and the card waits again", async () => {
    const mounted = mountCard(approval());
    mounted.holdNext();
    mounted.failNext({ key: "errors.unknown", vars: {} });
    button(mounted.root, "Aprovar").click();
    flush();
    expect(button(mounted.root, "Aprovar").getAttribute("aria-busy")).toBe("true");
    expect(button(mounted.root, "Negar").disabled).toBe(true);
    // A second press is ignored while the first goes.
    press(card(mounted.root), "Enter", { ctrlKey: true });
    mounted.release();
    await settle();
    expect(mounted.decisions).toHaveLength(1);
    expect(mounted.root.querySelector('[role="alert"]')?.textContent).toContain("Não consegui entregar a resposta");
    expect(button(mounted.root, "Negar").disabled).toBe(false);
    mounted.unmount();
  });

  test("no 'Sempre permitir' when the provider forbids it", () => {
    const mounted = mountCard(approval({ canRemember: false }));
    expect(buttons(mounted.root).some((item) => item.textContent?.includes("Sempre permitir"))).toBe(false);
    mounted.unmount();
  });

  test("resolved and expired: gray, the result in place of the buttons, same card", () => {
    const mounted = mountCard(approval());
    mounted.setApproval(approval({ status: "approved", decidedAt: "2026-12-01T14:32:00.000Z" }));
    flush();
    expect(card(mounted.root).classList.contains("resolved")).toBe(true);
    expect(buttons(mounted.root)).toHaveLength(0);
    expect(card(mounted.root).querySelector(".approval-result")?.textContent).toContain("Aprovado por você às");
    mounted.setApproval(approval({ status: "denied", decidedAt: "2026-12-01T14:32:00.000Z" }));
    flush();
    expect(card(mounted.root).querySelector(".approval-result")?.textContent).toContain("Negado por você às");
    mounted.setApproval(approval());
    mounted.setLive(false);
    flush();
    expect(card(mounted.root).dataset.approvalState).toBe("expired");
    expect(card(mounted.root).querySelector(".approval-result")?.textContent).toContain("Este pedido expirou");
    expect(buttons(mounted.root)).toHaveLength(0);
    mounted.unmount();
  });

  test("offline: the buttons are disabled and say why", () => {
    const mounted = mountCard(approval(), { offline: true });
    expect(button(mounted.root, "Aprovar").disabled).toBe(true);
    expect(button(mounted.root, "Negar").disabled).toBe(true);
    expect(mounted.root.textContent).toContain("Sem conexão com o servidor do app");
    mounted.unmount();
  });

  test("a question: pick the options (or type one) and Responder sends the answers", async () => {
    const question = approval({
      id: "q1",
      kind: "question",
      summary: "AskUserQuestion",
      detail: "",
      questions: [
        {
          question: "Base do imposto?",
          header: "Imposto",
          multiSelect: false,
          options: [
            { label: "Sem frete", description: "Itens menos cupom" },
            { label: "Com frete", description: "" },
          ],
        },
        {
          question: "Estados?",
          header: "Testes",
          multiSelect: true,
          options: [
            { label: "SP", description: "" },
            { label: "RJ", description: "" },
          ],
        },
      ],
    });
    const mounted = mountCard(question);
    expect(card(mounted.root).querySelectorAll("fieldset")).toHaveLength(2);
    expect(button(mounted.root, "Responder").disabled).toBe(true);
    expect(buttons(mounted.root).some((item) => item.textContent?.includes("Sempre permitir"))).toBe(false);
    const inputs = Array.from(
      card(mounted.root).querySelectorAll<HTMLInputElement>("input[type=radio], input[type=checkbox]"),
    );
    expect(inputs.map((input) => input.type)).toEqual(["radio", "radio", "checkbox", "checkbox"]);
    inputs[0]?.click();
    inputs[2]?.click();
    inputs[3]?.click();
    flush();
    const other = card(mounted.root).querySelectorAll<HTMLInputElement>("input.text-control")[1];
    if (other === undefined) throw new Error("missing other answer");
    other.value = "MG";
    other.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    expect(button(mounted.root, "Responder").disabled).toBe(false);
    button(mounted.root, "Responder").click();
    await settle();
    expect(mounted.decisions).toEqual([
      {
        approvalId: "q1",
        decision: { decision: "approve", answers: { "Base do imposto?": "Sem frete", "Estados?": "SP, RJ, MG" } },
      },
    ]);
    mounted.setApproval({ ...question, status: "approved", answers: { "Base do imposto?": "Sem frete" } });
    flush();
    expect(card(mounted.root).querySelector(".ap-q-answer")?.textContent).toBe("Sem frete");
    expect(card(mounted.root).querySelectorAll(".ap-q-answer")[1]?.textContent).toBe("sem resposta");
    mounted.unmount();
  });
});

describe("PermissionMenu", () => {
  test("off the project default the + has an amber dot and its hint says which mode is on", () => {
    const off = mountPermissionMenu("bypass", "auto");
    const trigger = off.root.querySelector<HTMLButtonElement>("button.plus");
    expect(trigger?.classList.contains("dot")).toBe(true);
    expect(trigger?.getAttribute("title")).toBe("Permissão fora do padrão do projeto: Pular permissões");
    expect(trigger?.getAttribute("aria-haspopup")).toBe("true");
    off.unmount();
    const on = mountPermissionMenu("auto", "auto");
    expect(on.root.querySelector("button.plus")?.classList.contains("dot")).toBe(false);
    on.unmount();
  });

  test("picking bypass asks first; Automático applies right away; the same mode does nothing", () => {
    expect(permissionStep("auto", "bypass")).toBe("confirm");
    expect(permissionStep("bypass", "auto")).toBe("apply");
    expect(permissionStep("auto", "auto")).toBe("none");
  });

  const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
  const openMenu = async (root: HTMLElement) => {
    const trigger = root.querySelector<HTMLButtonElement>("button.plus");
    if (trigger === null) throw new Error("missing +");
    trigger.focus();
    press(trigger, "Enter");
    await waitFor(() => document.querySelector('[role="menu"]') !== null);
  };
  const item = (text: string): HTMLElement => {
    const found = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')).find(
      (el) => el.textContent?.includes(text) === true,
    );
    if (found === undefined) throw new Error(`missing item ${text}`);
    return found;
  };
  const choose = async (text: string) => {
    const el = item(text);
    el.focus();
    press(el, "Enter");
    el.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true, cancelable: true }));
    flush();
    await settle(20);
  };
  const dialogButton = (text: string) => {
    const found = Array.from(dialog()?.querySelectorAll("button") ?? []).find((el) => el.textContent === text);
    if (found === undefined) throw new Error(`missing dialog button ${text}`);
    return found;
  };

  test("the menu marks the mode and the project default", async () => {
    const mounted = mountPermissionMenu("auto", "auto");
    await openMenu(mounted.root);
    expect(item("Automático").textContent).toContain("padrão");
    expect(item("Automático").getAttribute("aria-checked")).toBe("true");
    expect(item("Pular permissões").getAttribute("aria-checked")).toBe("false");
    expect(item("Pular permissões").classList.contains("warn-item")).toBe(true);
    press(item("Automático"), "Escape");
    await waitFor(() => document.querySelector('[role="menu"]') === null);
    mounted.unmount();
  });

  test("turning bypass on asks first: Cancelar keeps Automático, the confirmation sets bypass; back needs no question", async () => {
    const mounted = mountPermissionMenu("auto", "auto");
    await openMenu(mounted.root);
    await choose("Pular permissões");
    await waitFor(() => dialog() !== null);
    expect(dialog()?.textContent).toContain("Pular as permissões nesta thread?");
    expect(dialog()?.textContent).toContain("sem perguntar antes");
    expect(Array.from(dialog()?.querySelectorAll("button") ?? []).map((el) => el.textContent)).toEqual([
      "Cancelar",
      "Pular permissões",
    ]);
    expect(mounted.changes).toEqual([]);
    dialogButton("Cancelar").click();
    await waitFor(() => dialog() === null);
    expect(mounted.changes).toEqual([]);

    await openMenu(mounted.root);
    await choose("Pular permissões");
    await waitFor(() => dialog() !== null);
    dialogButton("Pular permissões").click();
    await waitFor(() => mounted.changes.length === 1 && dialog() === null);
    expect(mounted.changes).toEqual(["bypass"]);
    expect(mounted.root.querySelector("button.plus")?.classList.contains("dot")).toBe(true);

    await openMenu(mounted.root);
    await choose("Automático");
    await waitFor(() => mounted.changes.length === 2);
    expect(mounted.changes).toEqual(["bypass", "auto"]);
    expect(dialog()).toBeNull();
    mounted.unmount();
  });
});
