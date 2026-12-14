// Imagem de teste do bots-server: só o que o compose promete ao servidor real (#157).
// Lê DATABASE_URL_FILE, responde GET /healthz (200 ou 503 com {ready}) e grava uma linha JSON em LOG_DIR a cada início.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { SQL } from "bun";

const urlFile = process.env.DATABASE_URL_FILE;
if (!urlFile) throw new Error("DATABASE_URL_FILE ausente");
const databaseUrl = (await Bun.file(urlFile).text()).trim();
const sql = new SQL(databaseUrl);

const logDir = process.env.LOG_DIR ?? "/var/log/disruptive";
appendFileSync(
  join(logDir, "server.log"),
  `${JSON.stringify({ level: "info", msg: "start", at: new Date().toISOString() })}\n`,
);

async function ready(): Promise<boolean> {
  try {
    const rows = await sql`select 1 as ok`;
    return rows.length === 1;
  } catch {
    return false;
  }
}

Bun.serve({
  hostname: process.env.HOST ?? "0.0.0.0",
  port: Number(process.env.PORT ?? 3000),
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/healthz") {
      const ok = await ready();
      return Response.json({ ready: ok }, { status: ok ? 200 : 503, headers: { "cache-control": "no-store" } });
    }
    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  },
});
