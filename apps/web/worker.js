// O build substitui os marcadores. Só URLs exatas do próprio build entram no cache.
const prefix = "disruptive-bots-";
const current = `${prefix}VERSION`;
const assets = ["ASSETS"];
const pushStrings = /*PUSH_STRINGS*/ {
  "pt-BR": {
    title: "disruptive",
    messageBody: "Nova mensagem do bot.",
    approvalBody: "Nova aprovação pendente.",
  },
  en: {
    title: "disruptive",
    messageBody: "New message from bot.",
    approvalBody: "New pending approval.",
  },
};

function pickPushStrings() {
  const lang = self.navigator?.language || "pt-BR";
  return lang.toLowerCase().startsWith("en") ? pushStrings.en : pushStrings["pt-BR"];
}

function readDeviceToken() {
  return new Promise((resolve) => {
    if (typeof indexedDB === "undefined") {
      resolve(undefined);
      return;
    }
    const open = indexedDB.open("disruptive-bots", 1);
    open.onupgradeneeded = () => {
      if (!open.result.objectStoreNames.contains("device")) open.result.createObjectStore("device");
    };
    open.onerror = () => resolve(undefined);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction("device", "readonly");
        const req = tx.objectStore("device").get("current");
        let token;
        req.onsuccess = () => {
          token = req.result && typeof req.result.token === "string" ? req.result.token : undefined;
        };
        tx.oncomplete = () => {
          db.close();
          resolve(token);
        };
        tx.onabort = () => {
          db.close();
          resolve(undefined);
        };
      } catch {
        db.close();
        resolve(undefined);
      }
    };
  });
}

function clearDeviceToken() {
  return new Promise((resolve) => {
    if (typeof indexedDB === "undefined") {
      resolve();
      return;
    }
    const open = indexedDB.open("disruptive-bots", 1);
    open.onerror = () => resolve();
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction("device", "readwrite");
        tx.objectStore("device").clear();
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onabort = () => {
          db.close();
          resolve();
        };
      } catch {
        db.close();
        resolve();
      }
    };
  });
}

async function revalidateSession() {
  const token = await readDeviceToken();
  if (!token) return false;
  try {
    const response = await fetch("/api/v1/devices?limit=1", {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      redirect: "error",
      credentials: "omit",
      mode: "same-origin",
    });
    if (response.status === 401) {
      await clearDeviceToken();
      return false;
    }
    return response.ok;
  } catch {
    return false;
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(current)
      .then((cache) => cache.addAll(assets))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith(prefix) && name !== current) await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (
    request.method !== "GET" ||
    request.headers.has("Authorization") ||
    url.origin !== self.location.origin ||
    url.search ||
    !assets.includes(url.pathname)
  )
    return;
  event.respondWith(caches.match(request, { cacheName: current }).then((hit) => hit ?? fetch(request)));
});

self.addEventListener("push", (event) => {
  let raw = {};
  try {
    raw = event.data ? event.data.json() : {};
  } catch {
    raw = {};
  }
  const kind = raw && raw.kind === "approval" ? "approval" : "message";
  const eventId = raw && typeof raw.eventId === "string" ? raw.eventId : undefined;
  const conversationId = raw && typeof raw.conversationId === "string" ? raw.conversationId : undefined;
  const botId = raw && typeof raw.botId === "string" && /^[\w-]+$/.test(raw.botId) ? raw.botId : undefined;
  const strings = pickPushStrings();
  const body = kind === "approval" ? strings.approvalBody : strings.messageBody;
  // Texto sempre genérico: sem conteúdo da DM, sem credencial e sem botão de aprovação.
  const options = {
    body,
    icon: "/bots/icon-192.png",
    badge: "/bots/icon-192.png",
    tag: eventId || kind,
    data: { kind, conversationId, botId, eventId },
  };
  event.waitUntil(self.registration.showNotification(strings.title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification?.data || {};
  event.waitUntil(
    (async () => {
      const valid = await revalidateSession();
      let targetPath = "/bots/";
      if (valid) {
        if (data.kind === "approval") {
          targetPath = "/bots/approvals";
        } else if (typeof data.botId === "string" && /^[\w-]+$/.test(data.botId)) {
          targetPath = `/bots/dm/${data.botId}`;
        }
      }
      const targetUrl = new URL(targetPath, self.location.origin).href;
      const existing = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of existing) {
        if (new URL(client.url).origin === self.location.origin) {
          if (typeof client.navigate === "function") await client.navigate(targetUrl);
          if (typeof client.focus === "function") await client.focus();
          return;
        }
      }
      await self.clients.openWindow(targetUrl);
    })(),
  );
});
