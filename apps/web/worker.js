// O build substitui os dois marcadores. Só URLs exatas do próprio build entram no cache.
const prefix = "disruptive-bots-";
const current = `${prefix}VERSION`;
const assets = ["ASSETS"];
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
