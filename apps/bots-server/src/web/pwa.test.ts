import { beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { createApp } from "../app.ts";
import type { SqlClient } from "../db/client.ts";
import { testHasher } from "../testing/hasher.ts";

const app = createApp({
  isReady: async () => true,
  auth: { client: {} as SqlClient, hasher: testHasher, webOrigin: "https://bots.example.test" },
  web: { script: "", style: "" },
});

beforeAll(async () => {
  const result = Bun.spawn(["bun", "run", "build:pwa"], {
    cwd: join(import.meta.dir, "../../../web"),
    env: { ...process.env, NODE_ENV: "production" },
    stdout: "ignore",
    stderr: "inherit",
  });
  expect(await result.exited).toBe(0);
}, 60000);

test("servidor entrega o build privado na lista, nas aprovações e na recarga de DM", async () => {
  for (const path of ["/bots/", "/bots/decisions", "/bots/approvals", "/bots/dm/abc"]) {
    const page = await app.request(path);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("content-security-policy")).toContain("wss://bots.example.test");
    expect(page.headers.get("content-security-policy")).not.toContain("unsafe");
    // `no-referrer` faz o Safari mandar `Origin: null` nos POSTs do PWA (#349).
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    expect(await page.text()).toContain('rel="manifest" href="/bots/manifest.webmanifest"');
  }
  const manifest = await app.request("/bots/manifest.webmanifest");
  expect(manifest.headers.get("content-type")).toContain("application/manifest+json");
  expect(await manifest.json()).toMatchObject({ scope: "/bots/", start_url: "/bots/", display: "standalone" });
  for (const path of ["icon-192.png", "icon-512.png"]) {
    const response = await app.request(`/bots/${path}`);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  const worker = await app.request("/bots/sw.js");
  expect(worker.headers.get("cache-control")).toBe("no-store");
  const assets = (await worker.text()).match(/\/bots\/assets\/[\w.-]+/g) ?? [];
  expect(assets.length).toBeGreaterThan(1);
  for (const asset of assets) {
    expect(asset).toMatch(/-[\w-]{8}\.(js|css|woff2)$/);
    const file = await app.request(asset);
    expect(file.status).toBe(200);
    expect(file.headers.get("cache-control")).toContain("immutable");
    if (asset.endsWith(".js")) expect(await file.text()).not.toMatch(/ade_connection|bots_api|__TAURI/);
  }
  expect((await app.request("/bots/assets/app.js")).status).toBe(404);
  expect((await app.request("/api/v1/session")).headers.get("cache-control")).toBe("no-store");
  expect((await createApp({ isReady: async () => true }).request("/bots/")).status).toBe(404);
});
