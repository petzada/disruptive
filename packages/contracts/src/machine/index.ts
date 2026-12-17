/** Machine channel between the bots-server and the runner (docs/contracts/bots-rpc.md §Canal de máquina). */
export * from "../claude-login.ts";
export { ConnectionState, claudeLogin, isState } from "../connections.ts";
export * from "./launcher.ts";
export * from "./protocol.ts";
