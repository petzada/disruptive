import { describe, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { createRoot } from "solid-js";
import { setupDom } from "../../../packages/ui/test/setup.ts";
import {
  arrayBufferToBase64Url,
  base64UrlToUint8Array,
  createPushController,
  type PushSubscriptionLike,
} from "../src/pwa/push.ts";

setupDom();

function makeMemoryIdb(initial?: { deviceId: string; token: string }) {
  let value = initial;
  return {
    getCurrent: () => value,
    indexedDB: {
      open() {
        const read = { result: value, onsuccess: () => {}, onerror: () => {} };
        const store = {
          get: () => read,
          clear: () => {
            value = undefined;
          },
        };
        const tx = { objectStore: () => store, oncomplete: () => {}, onabort: () => {} };
        const open = {
          result: {
            objectStoreNames: { contains: () => true },
            createObjectStore() {},
            transaction: () => tx,
            close() {},
          },
          onsuccess: () => {},
          onerror: () => {},
          onupgradeneeded: () => {},
        };
        queueMicrotask(() => {
          open.onsuccess();
          read.onsuccess();
          tx.oncomplete();
        });
        return open;
      },
    },
  };
}

describe("PWA Web Push (#184)", () => {
  test("permissão só é pedida após gesto do usuário e recusa não insiste", async () => {
    let permission: NotificationPermission = "default";
    let requestCalls = 0;
    let fetchCalls = 0;

    await new Promise<void>((resolve, reject) => {
      createRoot((dispose) => {
        const controller = createPushController({
          token: "device-token",
          online: () => true,
          revoked: () => {},
          hasPushManager: true,
          fetch: async () => {
            fetchCalls++;
            return Response.json({ publicKey: "AAAA" });
          },
          notification: {
            get permission() {
              return permission;
            },
            async requestPermission() {
              requestCalls++;
              permission = "denied";
              return permission;
            },
          },
          serviceWorker: {
            ready: Promise.resolve({
              pushManager: {
                getSubscription: async () => null,
                subscribe: async () => {
                  throw new Error("não deve inscrever quando recusado");
                },
              },
            }),
          },
        });

        // Na montagem, nunca pede permissão automaticamente.
        expect(requestCalls).toBe(0);
        expect(controller.state()).toBe("default");

        void (async () => {
          try {
            // Gesto do usuário: recusa.
            await controller.enable();
            expect(requestCalls).toBe(1);
            expect(controller.state()).toBe("denied");
            expect(fetchCalls).toBe(0);

            // Tentar novamente depois da recusa não insiste nem chama requestPermission.
            await controller.enable();
            expect(requestCalls).toBe(1);
            expect(controller.state()).toBe("denied");
            dispose();
            resolve();
          } catch (err) {
            dispose();
            reject(err);
          }
        })();
      });
    });
  });

  test("assinatura é enviada ao servidor vinculada ao dispositivo autenticado e pode ser desativada", async () => {
    const publicKeyBytes = new Uint8Array(65);
    publicKeyBytes[0] = 0x04;
    const publicKey = arrayBufferToBase64Url(publicKeyBytes.buffer);
    const p256dh = new Uint8Array(65).fill(7);
    const auth = new Uint8Array(16).fill(9);
    let unsubscribed = false;
    let currentSub: PushSubscriptionLike | null = null;
    const requests: Array<{ url: string; method: string; authHeader: string | null; body?: unknown }> = [];

    await new Promise<void>((resolve, reject) => {
      createRoot((dispose) => {
        const controller = createPushController({
          token: "tok-123",
          online: () => true,
          revoked: () => {},
          hasPushManager: true,
          notification: {
            permission: "default",
            async requestPermission() {
              return "granted";
            },
          },
          serviceWorker: {
            ready: Promise.resolve({
              pushManager: {
                getSubscription: async () => currentSub,
                subscribe: async (opts) => {
                  expect(opts.userVisibleOnly).toBe(true);
                  expect(opts.applicationServerKey).toEqual(base64UrlToUint8Array(publicKey));
                  currentSub = {
                    endpoint: "https://fcm.googleapis.com/fcm/send/sub-1",
                    getKey: (name) => (name === "p256dh" ? p256dh.buffer : auth.buffer),
                    unsubscribe: async () => {
                      unsubscribed = true;
                      currentSub = null;
                      return true;
                    },
                  };
                  return currentSub;
                },
              },
            }),
          },
          fetch: async (url, init) => {
            const headers = new Headers(init.headers);
            requests.push({
              url,
              method: init.method ?? "GET",
              authHeader: headers.get("Authorization"),
              body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
            });
            if (url === "/api/v1/push/key") return Response.json({ publicKey });
            if (url === "/api/v1/push/subscriptions") return Response.json({ id: "sub-id-1" }, { status: 201 });
            return new Response(null, { status: 204 });
          },
        });

        void (async () => {
          try {
            await controller.enable();
            expect(controller.state()).toBe("enabled");
            expect(requests).toEqual([
              { url: "/api/v1/push/key", method: "GET", authHeader: "Bearer tok-123", body: undefined },
              {
                url: "/api/v1/push/subscriptions",
                method: "POST",
                authHeader: "Bearer tok-123",
                body: {
                  endpoint: "https://fcm.googleapis.com/fcm/send/sub-1",
                  keys: {
                    p256dh: arrayBufferToBase64Url(p256dh.buffer),
                    auth: arrayBufferToBase64Url(auth.buffer),
                  },
                },
              },
            ]);

            await controller.disable();
            expect(controller.state()).toBe("default");
            expect(unsubscribed).toBe(true);
            expect(requests[2]).toEqual({
              url: "/api/v1/push/subscriptions/sub-id-1",
              method: "DELETE",
              authHeader: "Bearer tok-123",
              body: undefined,
            });
            dispose();
            resolve();
          } catch (err) {
            dispose();
            reject(err);
          }
        })();
      });
    });
  });

  test("service worker mostra texto genérico sem DM/credencial/botão de aprovação e revalida sessão no clique", async () => {
    const workerSource = await Bun.file(new URL("../worker.js", import.meta.url)).text();
    const origin = "https://bots.tailnet.ts.net";
    const handlers = new Map<string, (event: unknown) => void>();
    const shown: Array<{ title: string; options: Record<string, unknown> }> = [];
    const opened: string[] = [];
    let sessionStatus = 200;
    const idb = makeMemoryIdb({ deviceId: "dev-1", token: "valid-token" });

    runInNewContext(workerSource.replace("VERSION", "v1").replace('["ASSETS"]', "[]"), {
      URL,
      indexedDB: idb.indexedDB,
      fetch: async (url: string, init: RequestInit) => {
        expect(url).toBe("/api/v1/devices?limit=1");
        expect(new Headers(init.headers).get("Authorization")).toBe("Bearer valid-token");
        expect(init.cache).toBe("no-store");
        return new Response(null, { status: sessionStatus });
      },
      self: {
        location: { origin },
        navigator: { language: "pt-BR" },
        addEventListener: handlers.set.bind(handlers),
        registration: {
          showNotification: async (title: string, options: Record<string, unknown>) => {
            shown.push({ title, options });
          },
        },
        clients: {
          matchAll: async () => [],
          openWindow: async (url: string) => {
            opened.push(url);
          },
        },
      },
      caches: {
        open: async () => ({ addAll: async () => {} }),
        keys: async () => [],
        delete: async () => true,
        match: async () => undefined,
      },
    });

    // 1. Evento push de mensagem (mesmo se viesse campo extra, worker ignora e mostra texto genérico).
    let pending: Promise<void> | undefined;
    handlers.get("push")?.({
      data: {
        json: () => ({
          kind: "message",
          conversationId: "conv-1",
          botId: "bot-tess",
          eventId: "evt-1",
          text: "segredo-da-dm",
          token: "credencial-vazavel",
        }),
      },
      waitUntil: (p: Promise<void>) => {
        pending = p;
      },
    });
    await pending;

    expect(shown).toHaveLength(1);
    expect(shown[0]?.title).toBe("disruptive");
    expect(shown[0]?.options.body).toBe("Nova mensagem do bot.");
    expect(shown[0]?.options.actions).toBeUndefined();
    expect(JSON.stringify(shown[0])).not.toContain("segredo-da-dm");
    expect(JSON.stringify(shown[0])).not.toContain("credencial-vazavel");

    // 2. Clique com sessão válida abre a DM do bot.
    let closed = false;
    handlers.get("notificationclick")?.({
      notification: {
        data: shown[0]?.options.data,
        close: () => {
          closed = true;
        },
      },
      waitUntil: (p: Promise<void>) => {
        pending = p;
      },
    });
    await pending;
    expect(closed).toBe(true);
    expect(opened).toEqual([`${origin}/bots/dm/bot-tess`]);

    // 3. Push de aprovação + clique com sessão válida abre /bots/approvals, sem botão de aprovar no push.
    handlers.get("push")?.({
      data: {
        json: () => ({
          kind: "approval",
          conversationId: "conv-1",
          botId: "bot-tess",
          eventId: "evt-2",
        }),
      },
      waitUntil: (p: Promise<void>) => {
        pending = p;
      },
    });
    await pending;
    expect(shown[1]?.options.body).toBe("Nova aprovação pendente.");
    expect(shown[1]?.options.actions).toBeUndefined();

    handlers.get("notificationclick")?.({
      notification: { data: shown[1]?.options.data, close: () => {} },
      waitUntil: (p: Promise<void>) => {
        pending = p;
      },
    });
    await pending;
    expect(opened).toEqual([`${origin}/bots/dm/bot-tess`, `${origin}/bots/approvals`]);

    // 4. Sessão revogada (401): limpa token local e abre a tela de pareamento (/bots/).
    sessionStatus = 401;
    handlers.get("notificationclick")?.({
      notification: { data: shown[0]?.options.data, close: () => {} },
      waitUntil: (p: Promise<void>) => {
        pending = p;
      },
    });
    await pending;
    expect(idb.getCurrent()).toBeUndefined();
    expect(opened.at(-1)).toBe(`${origin}/bots/`);
  });
});
