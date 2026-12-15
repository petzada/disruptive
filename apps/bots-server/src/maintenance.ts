import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import type { SqlExecutor } from "./db/client.ts";

export class Maintenance {
  private paused: boolean;
  private admitting = 0;

  constructor(private readonly marker?: string) {
    this.paused = !!marker && existsSync(marker);
  }

  async admit<T>(work: () => Promise<T>): Promise<T | { ok: false; reason: "offline" }> {
    if (this.paused) return { ok: false, reason: "offline" };
    this.admitting++;
    try {
      return await work();
    } finally {
      this.admitting--;
    }
  }

  async control(command: string, sql: SqlExecutor, ready: () => Promise<boolean>) {
    if (!this.marker) throw new Error("Manutenção desativada");
    if (command === "/pause" && !this.paused) {
      writeFileSync(this.marker, "", { flag: "wx", mode: 0o600 });
      this.paused = true;
      return "paused";
    }
    if (command === "/status") return this.paused ? "paused" : "open";
    if (command === "/resume" && this.paused && (await ready())) {
      unlinkSync(this.marker);
      this.paused = false;
      return "open";
    }
    if (command === "/idle" && this.paused) {
      // Uma admissão pode estar entre a checagem da pausa e o commit do enqueue.
      if (this.admitting) return "busy";
      const rows = await sql.query("SELECT 1 FROM bot_turn WHERE state IN ('queued','running') LIMIT 1");
      return rows.length ? "busy" : "idle";
    }
    return "refused";
  }
}

export const maintenance = new Maintenance(process.env.LOG_DIR && `${process.env.LOG_DIR}/.paused`);

export function startMaintenance(sql: SqlExecutor, ready: () => Promise<boolean>) {
  if (!process.env.LOG_DIR) return;
  Bun.serve({
    unix: "/tmp/disruptive-update.sock",
    async fetch(request) {
      try {
        return new Response(await maintenance.control(new URL(request.url).pathname, sql, ready));
      } catch {
        return new Response("refused", { status: 503 });
      }
    },
  });
}
