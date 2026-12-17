import { existsSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import type { AuthEnv } from "../auth/routes.ts";

const types: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  woff2: "font/woff2",
  png: "image/png",
  webmanifest: "application/manifest+json",
  html: "text/html; charset=utf-8",
};

export function createPwaRoutes(origin: string) {
  const routes = new Hono<AuthEnv>();
  const bundled = join(import.meta.dir, "web/pwa");
  const root = existsSync(bundled) ? bundled : join(import.meta.dir, "../../../web/build/pwa");
  const policy = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self'",
    "worker-src 'self'",
    "manifest-src 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'none'",
    `connect-src 'self' wss://${new URL(origin).host}`,
  ].join("; ");
  routes.get("/bots", (c) => c.redirect("/bots/"));
  routes.get("/bots/*", async (c, next) => {
    const path = c.req.path.slice("/bots/".length);
    const page = /^(?:approvals|decisions|dm\/[\w-]+)?$/.test(path);
    const immutable = /^assets\/[\w.-]+-[\w-]{8}\.(?:js|css|woff2)$/.test(path);
    if (!page && !immutable && !["manifest.webmanifest", "icon-192.png", "icon-512.png", "sw.js"].includes(path))
      return next();
    const name = page ? "index.html" : path;
    const file = Bun.file(join(root, name));
    if (!(await file.exists())) return next();
    return new Response(file, {
      headers: {
        "Content-Type": types[name.split(".").pop() ?? ""] ?? "application/octet-stream",
        "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-store",
        "Content-Security-Policy": policy,
        // Com `no-referrer` o Safari manda `Origin: null` nos POSTs do PWA e o servidor recusa (#349).
        "Referrer-Policy": "same-origin",
        "Cross-Origin-Resource-Policy": "same-origin",
        "X-Frame-Options": "DENY",
      },
    });
  });
  return routes;
}
