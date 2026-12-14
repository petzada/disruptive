/** Sobe o proxy de saída dos bots. Logs em JSON por linha, sem host, caminho nem endereço de ninguém. */
import { loadConfig } from "./config.ts";
import { startEgressProxy } from "./proxy.ts";

function log(level: "info" | "warn" | "error", message: string, data: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ at: new Date().toISOString(), level, message, ...data });
  if (level === "info") console.log(line);
  else console.error(line);
}

try {
  const config = loadConfig(process.env);
  const proxy = await startEgressProxy({
    host: config.host,
    port: config.port,
    allowedPorts: config.allowedPorts,
    maxConnections: config.maxConnections,
    onEvent: (event) => log("warn", "egress", event),
  });
  log("info", "proxy de saída ouvindo", { port: proxy.port, allowedPorts: [...config.allowedPorts] });
  const stop = () => {
    void proxy.close().then(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
} catch (error) {
  log("error", "proxy de saída não subiu", { error: error instanceof Error ? error.message : "desconhecido" });
  process.exit(1);
}
