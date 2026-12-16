import { expect, test } from "bun:test";
import type { ConnectionState } from "@disruptive/contracts";
import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { mountFirstRun, fakeServer } = await import("./fixtures/onboarding.tsx");
const { mountSettings, fakeApi } = await import("./fixtures/settings.tsx");
const { fakeNative } = await import("./fixtures/devices.tsx");
const { mountRequest } = await import("./fixtures/vault.tsx");
const { createVault } = await import("../src/lib/bots/vault.ts");
const { createBotsController } = await import("../src/lib/bots/store.ts");
const { remote, createConnections } = await import("../src/settings/connections.ts");
const { flush, waitFor, settle } = await import("../../../packages/ui/test/fixtures/mount.tsx");

for (const locale of ["pt-BR", "en"] as const) {
  test(`each verifier, rotation, revocation, reopen and keyboard in ${locale}`, async () => {
    const fake = fakeNative({ paired: true });
    let state: ConnectionState = "absent";
    let calls = 0;
    const requests: string[] = [];
    const bots = createBotsController({
      ...fake.native,
      api: async (request) => {
        requests.push(JSON.stringify(request));
        calls++;
        return { status: 200, body: { items: remote.map((provider) => ({ provider, state })) } };
      },
    });
    await bots.start();
    const mount = () =>
      mountSettings({ section: "connections", locale, bots, api: { ...fakeApi().api, check: async () => state } });
    const labels =
      locale === "en"
        ? ["Not connected", "Connected", "Invalid credential", "Insufficient permissions", "Check unavailable"]
        : ["Não conectado", "Conectado", "Credencial inválida", "Permissões insuficientes", "Verificação indisponível"];
    const states = ["absent", "ok", "invalid", "missing_scope", "unavailable"] as const;
    let view = mount();
    try {
      const statuses = () =>
        Array.from(view.root.querySelectorAll(".set-row [role=status]"), (el) => el.textContent?.trim());
      for (const [index, value] of states.entries()) {
        state = value;
        if (index) fake.pushEvent({ type: "connection.changed", data: { provider: "github", state: "ok" } });
        await waitFor(() => statuses().length === 7 && statuses().every((s) => s === labels[index]));
        expect(view.root.querySelectorAll(".connection-steps")).toHaveLength(4);
        for (const list of view.root.querySelectorAll(".connection-steps")) expect(list.children).toHaveLength(3);
        expect(view.root.querySelector("input,textarea,[contenteditable]")).toBeNull();
      }
      expect(view.root.textContent).toContain("gh secret set");
      expect(view.root.textContent).toContain("repo, workflow");
      expect(view.root.textContent).toContain("read:org");
      const action = view.root.querySelector<HTMLButtonElement>(".set-row button");
      action?.focus();
      expect(document.activeElement).toBe(action);
      expect(action?.tabIndex).toBe(0);
      action?.click();
      expect(view.navigated).toEqual(["github"]);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(view.backs()).toBe(1);
      view.unmount();
      expect(fake.listeners()).toBe(2);
      const before = calls;
      state = "ok";
      view = mount();
      await waitFor(() => calls > before && statuses()[0] === labels[1]);
      state = "absent";
      fake.pushEvent({ type: "device.revoked" });
      await waitFor(() => statuses()[0] === labels[0]);
      expect(requests.every((req) => req === JSON.stringify({ method: "GET", path: "/connections" }))).toBe(true);
    } finally {
      view.unmount();
      bots.dispose();
    }
  });
}
test("a late success cannot hide revocation or a VPS failure", async () => {
  let release = () => {};
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  let first = true;
  const checks = createConnections(
    async () => {
      if (!first) return "invalid";
      await delayed;
      return "ok";
    },
    async () => {
      if (!first) throw Error("offline");
      await delayed;
      return { status: 200, body: { items: [{ provider: "github", state: "ok" }] } };
    },
  );
  const pending = checks.refresh();
  first = false;
  await checks.refresh();
  release();
  await pending;
  flush();
  expect(checks.state.pc.github).toBe("invalid");
  expect(checks.state.vps.github).toBe("unavailable");
});
test("the key request suggests only missing credentials for its own bot", async () => {
  const bodies: unknown[] = [];
  const view = mountRequest(
    createVault(async (request) => {
      if (request.path === "/secrets") return { status: 200, body: { items: [], nextCursor: null } };
      bodies.push(request.body);
      const provider = request.path.split("/")[2];
      return { status: 200, body: { provider, state: provider === "cloudflare" ? "absent" : "ok" } };
    }),
    "en",
  );
  try {
    await settle();
    await waitFor(() => view.root.textContent?.includes("Cloudflare is missing") === true);
    expect(view.root.textContent).not.toContain("GitHub is missing");
    expect(bodies).toEqual(Array(3).fill({ botId: view.botId }));
  } finally {
    view.unmount();
  }
});

test("first run limits setup to Claude and pairing and resumes with completed Claude", async () => {
  const server = fakeServer();
  const fake = fakeNative();
  const bots = createBotsController(fake.native);
  await bots.start();
  let view = mountFirstRun(server, { bots });
  try {
    await waitFor(() => view.onboarding.ready()[0]?.done === true);
    expect(view.root.querySelectorAll(".arow")).toHaveLength(2);
    expect(view.root.textContent).not.toContain("GitHub");
    const skip = view.root.querySelector<HTMLButtonElement>(".first-top button");
    skip?.focus();
    expect(document.activeElement).toBe(skip);
    skip?.click();
    await waitFor(() => view.finished.length === 1);
    view.unmount();
    view = mountFirstRun(server, { pathname: "/welcome/tools", bots });
    await waitFor(() => view.onboarding.ready()[0]?.done === true);
    expect(view.onboarding.ready()[1]?.done).toBe(false);
    const pair = view.root.querySelector<HTMLButtonElement>("[aria-expanded=false]");
    pair?.click();
    await settle();
    expect(view.root.querySelector("form")).not.toBeNull();
    expect(view.root.querySelector("input[type=password]")).toBeNull();
    expect(view.root.textContent).not.toMatch(/auth key|oauth|gh secret set/i);
  } finally {
    view.unmount();
    bots.dispose();
  }
});

test("selected container and PC have independent Claude sign-ins", async () => {
  const checks = createConnections(
    async () => "ok",
    async (req) => {
      if (req.method === "GET") return { status: 200, body: { items: [{ provider: "claude", state: "ok" }] } };
      expect(req.path).toBe("/connections/claude/check");
      return {
        status: 200,
        body: { provider: "claude", state: (req.body as { botId: string }).botId === "a" ? "invalid" : "absent" },
      };
    },
  );
  await checks.refresh("a");
  flush();
  expect(checks.state.vps.claude).toBe("invalid");
  await checks.refresh("b");
  flush();
  expect(checks.state.vps.claude).toBe("absent");
  expect(checks.state.pc.claude).toBe("ok");
});
