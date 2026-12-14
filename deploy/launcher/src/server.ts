/**
 * The launcher's Unix socket: `POST /v1/launcher` with one of the four operations of the contract
 * (packages/contracts/src/machine/launcher.ts). Anything else is refused before any effect. The socket file is
 * 0660, owned by the launcher and the group the machine entry runs with; no TCP port is opened.
 */
import { chmodSync, chownSync, rmSync } from "node:fs";

import {
  decodeLauncherRequest,
  LAUNCHER_API_VERSION,
  LAUNCHER_PATH,
  type LauncherResponse,
  MAX_LAUNCHER_REQUEST_CHARS,
} from "../../../packages/contracts/src/machine/index.ts";
import { type Launcher, LauncherFailure, type Logger } from "./launcher.ts";

const json = (body: LauncherResponse, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

const failure = (code: LauncherFailure["code"], status: number) =>
  json({ v: LAUNCHER_API_VERSION, ok: false, code }, status);

export function createHandler(launcher: Launcher, log: Logger = () => {}): (req: Request) => Promise<Response> {
  return async (req) => {
    const url = new URL(req.url);
    if (req.method !== "POST" || url.pathname !== LAUNCHER_PATH || url.search !== "")
      return failure("invalid_request", 404);
    const length = Number(req.headers.get("content-length") ?? "0");
    if (!Number.isFinite(length) || length > MAX_LAUNCHER_REQUEST_CHARS) return failure("invalid_request", 413);
    let raw: string;
    try {
      raw = await req.text();
    } catch {
      return failure("invalid_request", 400);
    }
    const request = decodeLauncherRequest(raw);
    if (!request) {
      log("warn", "launcher request refused", { code: "invalid_request" });
      return failure("invalid_request", 400);
    }
    try {
      switch (request.op) {
        case "start": {
          const instance = await launcher.start(request.botId, request.instanceId, request.credential);
          return json({ v: LAUNCHER_API_VERSION, ok: true, op: "start", instance });
        }
        case "stop":
          await launcher.stop(request.botId);
          return json({ v: LAUNCHER_API_VERSION, ok: true, op: "stop" });
        case "list":
          return json({ v: LAUNCHER_API_VERSION, ok: true, op: "list", instances: await launcher.list() });
        case "health":
          return json({ v: LAUNCHER_API_VERSION, ok: true, op: "health", ...(await launcher.health()) });
      }
    } catch (error) {
      const code = error instanceof LauncherFailure ? error.code : "docker_failed";
      log("warn", "launcher operation failed", { op: request.op, code });
      return failure(code, code === "invalid_request" ? 400 : 503);
    }
  };
}

/** Listens on the Unix socket, replacing a stale socket file, with 0660 and the given group. */
export function serveUnix(path: string, handler: (req: Request) => Promise<Response>, groupId?: number) {
  rmSync(path, { force: true });
  const server = Bun.serve({ unix: path, fetch: handler });
  chmodSync(path, 0o660);
  if (groupId !== undefined) chownSync(path, process.getuid?.() ?? 0, groupId);
  return server;
}
