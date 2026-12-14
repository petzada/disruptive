/**
 * Client of the host launcher (deploy/launcher) over its Unix socket. Only the four operations of the contract exist.
 * The credential travels in the request body over the local socket, never in a URL, header or log.
 */
import {
  decodeLauncherResponse,
  LAUNCHER_API_VERSION,
  LAUNCHER_PATH,
  type LauncherErrorCode,
  type LauncherInstance,
  type LauncherRequest,
  type LauncherResponse,
} from "./contracts.ts";

export type LauncherCallError = LauncherErrorCode | "launcher_unreachable";

export class LauncherError extends Error {
  constructor(readonly code: LauncherCallError) {
    super(`launcher: ${code}`);
    this.name = "LauncherError";
  }
}

export interface LauncherApi {
  start(botId: string, instanceId: string, credential: string): Promise<LauncherInstance>;
  stop(botId: string): Promise<void>;
  list(): Promise<readonly LauncherInstance[]>;
  health(): Promise<{ proxy: boolean; machine: boolean }>;
}

/** Sends a request and returns the decoded response; `send` is the transport (the Unix socket in production). */
export type LauncherTransport = (body: string) => Promise<string>;

export function unixTransport(socketPath: string, timeoutMs = 120_000): LauncherTransport {
  return async (body) => {
    const res = await fetch(`http://launcher${LAUNCHER_PATH}`, {
      unix: socketPath,
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    } as RequestInit);
    return res.text();
  };
}

export class LauncherClient implements LauncherApi {
  constructor(private readonly transport: LauncherTransport) {}

  private async call(request: LauncherRequest): Promise<LauncherResponse & { ok: true }> {
    let raw: string;
    try {
      raw = await this.transport(JSON.stringify(request));
    } catch {
      throw new LauncherError("launcher_unreachable");
    }
    const response = decodeLauncherResponse(raw);
    if (!response) throw new LauncherError("launcher_unreachable");
    if (!response.ok) throw new LauncherError(response.code);
    if (response.op !== request.op) throw new LauncherError("launcher_unreachable");
    return response;
  }

  async start(botId: string, instanceId: string, credential: string): Promise<LauncherInstance> {
    const res = await this.call({ v: LAUNCHER_API_VERSION, op: "start", botId, instanceId, credential });
    if (res.op !== "start" || res.instance.botId !== botId || res.instance.instanceId !== instanceId)
      throw new LauncherError("launcher_unreachable");
    return res.instance;
  }

  async stop(botId: string): Promise<void> {
    await this.call({ v: LAUNCHER_API_VERSION, op: "stop", botId });
  }

  async list(): Promise<readonly LauncherInstance[]> {
    const res = await this.call({ v: LAUNCHER_API_VERSION, op: "list" });
    return res.op === "list" ? res.instances : [];
  }

  async health(): Promise<{ proxy: boolean; machine: boolean }> {
    const res = await this.call({ v: LAUNCHER_API_VERSION, op: "health" });
    return res.op === "health" ? { proxy: res.proxy, machine: res.machine } : { proxy: false, machine: false };
  }
}
