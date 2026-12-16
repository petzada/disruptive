import { expect, test } from "bun:test";
import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { mount, sample } = await import("../src/dev/history.tsx");
const { fakeNative } = await import("./fixtures/devices.tsx");
const { mountSettings } = await import("./fixtures/settings.tsx");
const { createBotsController } = await import("../src/lib/bots/store.ts");
const { period } = await import("../src/settings/history.ts");
const { flush, settle } = await import("../../../packages/ui/test/fixtures/mount.tsx");

test("gallery renders both themes, including independent chain failure", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const dispose = mount(root);
  try {
    flush();
    await settle();
    for (const theme of ["light", "dark"]) {
      for (const report of ["audit", "usage"]) {
        const get = (state: string) =>
          root.querySelector(`[data-theme=${theme}][data-report=${report}][data-state=${state}]`);
        expect(get("loading")?.textContent).toContain("Carregando");
        expect(get("empty")?.textContent).toContain("Nenhum registro");
        expect(get("unavailable")?.textContent).toContain("Histórico indisponível");
        expect(get("ready")?.querySelector("tbody")).toBeTruthy();
        if (report === "audit") {
          expect(get("invalid")?.querySelector("[role=alert]")?.textContent).toContain("Cadeia inválida");
          expect(get("invalid")?.textContent).toContain("registro 2");
          expect(get("ready")?.textContent).toContain("Cadeia íntegra");
        }
      }
    }
  } finally {
    dispose();
    root.remove();
  }
});
test("local calendar boundaries include today across new year", () => {
  expect(period(7, new Date(2026, 0, 1, 16))).toEqual({
    from: new Date(2025, 11, 26).toISOString(),
    to: new Date(2026, 0, 2).toISOString(),
  });
});

for (const locale of ["pt-BR", "en"] as const) {
  for (const section of ["audit", "usage"] as const) {
    test(`${section} filters, cursor and keyboard in ${locale}`, async () => {
      const paths: string[] = [];
      const bots = createBotsController({
        ...fakeNative({ paired: true }).native,
        api: async (req) => {
          expect(req.method).toBe("GET");
          paths.push(req.path);
          return sample("ready")(req);
        },
      });
      await bots.start();
      const view = mountSettings({ section, locale, bots });
      const root = view.root;
      const form = root.querySelector("form");
      function set(name: string, value: string) {
        const field = root.querySelector<HTMLInputElement | HTMLSelectElement>(`[name=${name}]`);
        if (!field) throw Error(name);
        field.focus();
        expect(document.activeElement).toBe(field);
        field.value = value;
        field.dispatchEvent(new Event(field.tagName === "INPUT" ? "input" : "change", { bubbles: true }));
        flush();
      }
      try {
        await settle();
        if (section === "usage") {
          set("days", "7");
          set("botId", "00000000-0000-4000-8000-000000000001");
        } else {
          set("actorId", "bot:1");
          set("action", "secret.read");
          set("result", "blocked");
        }
        form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        await settle();
        const first = paths.at(-1);
        const more = root.querySelector<HTMLButtonElement>(".history > button");
        expect(more?.textContent).toContain(locale === "en" ? "Load more" : "Carregar mais");
        more?.click();
        await settle();
        expect(paths.at(-1)).toBe(`${first}&after=page_2`);
        if (section === "usage") {
          expect(first).toContain("&botId=00000000-0000-4000-8000-000000000001");
          expect(first).toContain(`&from=${period(7).from}`);
          const totals = root.querySelectorAll(".history > .history-costs strong");
          expect(totals).toHaveLength(2);
          expect(totals[0]?.textContent).toContain(locale === "en" ? "0.00" : "0,00");
          expect(totals[1]?.textContent).toContain(locale === "en" ? "12.345678" : "12,345678");
          expect(root.querySelectorAll("table:last-of-type tbody tr")).toHaveLength(3);
          expect(root.querySelector("table:last-of-type tbody tr:last-child")?.textContent).toContain(
            locale === "en" ? "Unknown cost" : "Custo desconhecido",
          );
        } else {
          expect(first).toContain("&actorId=bot:1&action=secret.read&result=blocked");
          const actions = root.querySelectorAll<HTMLButtonElement>("tbody button");
          expect(actions).toHaveLength(2);
          const action = actions.item(1);
          action?.focus();
          action?.click();
          await settle();
          expect(root.querySelector("aside")?.textContent).toContain("evt-1");
          expect(document.activeElement).toBe(root.querySelector("aside button"));
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
          await settle();
          expect(root.querySelector("aside")).toBeNull();
          expect(document.activeElement).toBe(action);
          expect(view.backs()).toBe(0);
          expect(root.querySelector<HTMLInputElement>("[name=actorId]")?.value).toBe("bot:1");
          expect(root.querySelector<HTMLInputElement>("[name=action]")?.value).toBe("secret.read");
          expect(root.querySelector<HTMLSelectElement>("[name=result]")?.value).toBe("blocked");
          expect(root.querySelectorAll("tbody button")).toHaveLength(2);
        }
      } finally {
        view.unmount();
        bots.dispose();
      }
    });
  }
}
