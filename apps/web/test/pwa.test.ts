import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { setupDom } from "../../../packages/ui/test/setup.ts";
import { device, pair, pairingCode, takePairingLink } from "../src/pwa/device.ts";
import { registerWorker } from "../src/pwa/worker.ts";

setupDom();
const { mountPwa } = await import("./fixtures/pwa.tsx");
const { BOT_TESS, BOT_DEPLOY } = await import("./fixtures/bots-form.tsx");
const { settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const { privateFetch } = await import("../src/pwa/transport.ts");

test("registro, instalação e atualização só usam recursos versionados", async () => {
  let registered: unknown;
  await registerWorker({
    register: async (url, options) => {
      registered = { url, options };
      return {} as ServiceWorkerRegistration;
    },
  });
  expect(registered).toEqual({ url: "/bots/sw.js", options: { scope: "/bots/", updateViaCache: "none" } });
  const worker = await Bun.file(new URL("../worker.js", import.meta.url)).text();
  const caches = new Map<string, string[]>();
  const handlers = new Map<string, (event: unknown) => void>();
  const origin = "https://bots.example.test";
  const asset = "/bots/assets/main-abcdef12.js";
  for (const version of ["a", "b"]) {
    runInNewContext(worker.replace("VERSION", version).replace('["ASSETS"]', JSON.stringify([asset])), {
      URL,
      self: {
        location: { origin },
        addEventListener: handlers.set.bind(handlers),
        skipWaiting() {},
        clients: { claim() {} },
      },
      caches: {
        open: async (name: string) => ({ addAll: (urls: string[]) => caches.set(name, urls) }),
        keys: () => caches.keys(),
        delete: (name: string) => caches.delete(name),
        match: async () => true,
      },
    });
    for (const type of ["install", "activate"]) {
      let pending: Promise<void> | undefined;
      handlers.get(type)?.({
        waitUntil: (task: Promise<void>) => {
          pending = task;
        },
      });
      await pending;
    }
    expect([...caches]).toEqual([[`disruptive-bots-${version}`, [asset]]]);
  }
  const intercepted = (path: string, init?: RequestInit) => {
    let answered = false;
    handlers.get("fetch")?.({
      request: new Request(new URL(path, origin), init),
      respondWith: () => {
        answered = true;
      },
    });
    return answered;
  };
  expect(intercepted(asset)).toBe(true);
  for (const path of [
    "/api/v1/bots",
    "/bots/dm/abc",
    "/api/v1/conversations/abc/messages",
    `${asset}?private`,
    `https://example.test${asset}`,
  ])
    expect(intercepted(path)).toBe(false);
  expect(intercepted(asset, { headers: { Authorization: "Bearer test" } })).toBe(false);
  expect(intercepted(asset, { method: "POST" })).toBe(false);
});

test("QR só da origem confirmada e bloqueio offline antes do fetch", async () => {
  const origin = "https://bots.example.test";
  const qr = JSON.stringify({ origin, code: "12345678", version: 1 });
  expect(pairingCode(qr, origin)).toBe("12345678");
  expect(pairingCode(qr, "https://example.test")).toBeNull();
  // #351: o QR agora é o link do PWA; colado no campo, vale só para a mesma origem.
  expect(pairingCode(`${origin}/bots/#pair=12345678`, origin)).toBe("12345678");
  expect(pairingCode(`${origin}/bots/#pair=12345678`, "https://example.test")).toBeNull();
  const request = privateFetch(
    () => false,
    () => {},
  );
  for (const path of ["/approvals/id/decision", "/conversations/id/messages"]) {
    await expect(request(path, { method: "POST" })).rejects.toThrow("offline");
  }
});

// happy-dom não implementa IndexedDB. Emula a ordem de abertura, leitura e commit de uma transação.
function storage() {
  let value: unknown;
  return {
    open() {
      const read = { result: value, onsuccess: () => {} };
      const store = {
        get: () => read,
        put: (next: unknown) => {
          value = next;
        },
        clear: () => {
          value = undefined;
        },
      };
      const tx = { objectStore: () => store, oncomplete: () => {} };
      const open = { result: { transaction: () => tx, close() {} }, onsuccess: () => {} };
      queueMicrotask(() => {
        open.onsuccess();
        read.onsuccess();
        tx.oncomplete();
      });
      return open;
    },
  };
}

test("link direto e recarga autenticam antes da DM certa e revogação apaga dados locais", async () => {
  const old = location.pathname;
  const globals = globalThis as Record<string, unknown>;
  const paths: string[] = [];
  const deleted: string[] = [];
  const frames: string[] = [];
  let terminate = () => {};
  class Socket {
    onopen = () => {};
    onmessage = (_event: { data: string }) => {};
    onclose = (_event: { code: number; reason: string }) => {};
    constructor(readonly url: string) {
      paths.push(url);
      terminate = () => this.onclose({ code: 4401, reason: "revoked" });
      queueMicrotask(() => this.onopen());
    }
    send(data: string) {
      frames.push(data);
      this.onmessage({ data: JSON.stringify({ v: 1, type: "resync.required", data: { throughSeq: 0 } }) });
    }
    close() {}
  }
  const headers: RequestInit[] = [];
  const claims: RequestInit[] = [];
  const replacements = {
    indexedDB: storage(),
    WebSocket: Socket,
    caches: { keys: () => ["disruptive-bots-1", "other"], delete: (name: string) => deleted.push(name) },
    fetch: async (url: string, init: RequestInit) => {
      const path = new URL(url, location.origin).pathname;
      paths.push(path);
      if (path.endsWith("/devices")) {
        claims.push(init);
        return Response.json({ deviceId: "device", token: "token" });
      }
      headers.push(init);
      if (path.endsWith("/tickets")) return Response.json({ ticket: "ticket", expiresAt: "later" });
      if (path.endsWith("/bots")) return Response.json({ items: [BOT_DEPLOY, BOT_TESS], nextCursor: null });
      if (path.endsWith("/dm")) return Response.json({ conversationId: BOT_DEPLOY.id, projectId: BOT_TESS.id });
      return Response.json({ items: [], nextCursor: null });
    },
  };
  const restore = Object.keys(replacements).map((key) => [key, Object.getOwnPropertyDescriptor(globals, key)] as const);
  let mounted: ReturnType<typeof mountPwa> | undefined;
  try {
    for (const [key, value] of Object.entries(replacements))
      Object.defineProperty(globals, key, { configurable: true, value, writable: true });
    history.replaceState(null, "", `/bots/dm/${BOT_TESS.id}`);
    for (let i = 0; i < 2; i++) {
      mounted?.unmount();
      paths.length = 0;
      mounted = mountPwa();
      if (i === 0) {
        await settle();
        const code = mounted.root.querySelector<HTMLInputElement>('input[name="code"]');
        const label = mounted.root.querySelector<HTMLInputElement>('input[name="label"]');
        if (!code || !label) throw new Error("Formulário ausente");
        code.value = "1234 5678";
        label.value = "Tablet";
        mounted.root.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        await waitFor(() => paths.length > 0);
        expect(paths.shift()).toBe("/api/v1/devices");
      }
      await waitFor(() => paths.some((path) => path.endsWith("/messages")));
      expect(paths).toEqual([
        "/api/v1/events/tickets",
        `wss://${location.host}/api/v1/events`,
        "/api/v1/bots",
        "/api/v1/approvals",
        "/api/v1/decisions",
        `/api/v1/bots/${BOT_TESS.id}/dm`,
        "/api/v1/routine-proposals",
        `/api/v1/conversations/${BOT_DEPLOY.id}/suggestions`,
        `/api/v1/conversations/${BOT_DEPLOY.id}/messages`,
      ]);
      expect(mounted.root.querySelector("main h1")?.textContent).toBe(BOT_TESS.name);
      if (i === 0) {
        window.dispatchEvent(new Event("offline"));
        await settle();
        const input = mounted.root.querySelector("textarea");
        if (!input) throw new Error("DM sem campo de mensagem");
        input.value = "rascunho";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await settle();
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await settle();
        expect(mounted.root.querySelector<HTMLButtonElement>(".composer button")?.disabled).toBe(true);
        expect(paths.filter((path) => path.endsWith("/messages"))).toHaveLength(1);
        mounted.root.querySelector<HTMLButtonElement>("nav button")?.click();
        await settle();
        expect(location.pathname).toBe("/bots/decisions");
        expect(mounted.root.querySelector('main [role="tablist"]')).not.toBeNull();
        expect(mounted.root.querySelector("main .notice.warn")).not.toBeNull();
        history.replaceState(null, "", `/bots/dm/${BOT_TESS.id}`);
      }
    }
    expect(frames.map((frame) => JSON.parse(frame))).toEqual(Array(2).fill({ type: "auth", ticket: "ticket" }));
    for (const init of headers) {
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer token");
      expect(init.cache).toBe("no-store");
      // Sem isso o Safari manda `Origin: null` e o servidor recusa (#349).
      expect(init.referrerPolicy).toBe("same-origin");
    }
    terminate();
    await settle();
    expect(await device()).toBeUndefined();
    expect(deleted).toEqual(["disruptive-bots-1"]);
    expect(mounted?.root.querySelector("form")).toBeTruthy();
    expect(mounted?.root.textContent).not.toContain(BOT_TESS.name);
    mounted?.unmount();
    mounted = undefined;
    await pair("1234 5678", "Tablet");
    expect(claims.at(-1)?.referrerPolicy).toBe("same-origin");
    expect(claims.at(-1)?.credentials).toBe("omit");
    globals.fetch = async () => new Response(null, { status: 401 });
    mounted = mountPwa();
    await waitFor(() => deleted.length === 2);
    expect(await device()).toBeUndefined();
    expect(mounted.root.querySelector("form")).toBeTruthy();
  } finally {
    mounted?.unmount();
    history.replaceState(null, "", old);
    for (const [key, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globals, key, descriptor);
      else delete globals[key];
    }
  }
});

test("link do QR (#351): o código sai da barra de endereço e preenche o pareamento", async () => {
  const old = `${location.pathname}${location.search}${location.hash}`;
  const globals = globalThis as Record<string, unknown>;
  const restore = Object.getOwnPropertyDescriptor(globals, "indexedDB");
  let mounted: ReturnType<typeof mountPwa> | undefined;
  try {
    history.replaceState(null, "", "/bots/#pair=00123456");
    expect(takePairingLink()).toBe("00123456");
    expect(location.hash).toBe("");
    expect(location.pathname).toBe("/bots/");
    history.replaceState(null, "", "/bots/#pair=abc");
    expect(takePairingLink()).toBeUndefined();
    expect(location.hash).toBe("");
    history.replaceState(null, "", "/bots/#outra-coisa");
    expect(takePairingLink()).toBeUndefined();
    expect(location.hash).toBe("#outra-coisa");

    Object.defineProperty(globals, "indexedDB", { configurable: true, value: storage(), writable: true });
    history.replaceState(null, "", "/bots/#pair=87654321");
    mounted = mountPwa();
    await settle();
    expect(location.hash).toBe("");
    expect(mounted.root.querySelector<HTMLInputElement>('input[name="code"]')?.value).toBe("87654321");
    const text = mounted.root.textContent ?? "";
    expect(text).toContain("Código lido do QR");
    expect(text).toContain("Adicionar à tela de início");
  } finally {
    mounted?.unmount();
    if (restore) Object.defineProperty(globals, "indexedDB", restore);
    else delete globals.indexedDB;
    history.replaceState(null, "", old);
  }
});
