/** Local ADE server (Bun + Effect). The executable entry point is `src/main.ts`. */
export const packageName = "@disruptive/ade-server";

export { loadConfig, SERVER_HOST, SERVER_VERSION, type ServerConfig } from "./config.ts";
export { EventStore, layerPersistence, Outbox, Sqlite } from "./persistence/index.ts";
export { layerApp, type RunningServer, startServer } from "./server.ts";
export { type Terminal, type TerminalEvent, TerminalManager } from "./terminal/index.ts";
