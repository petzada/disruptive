/**
 * `disruptive-tools`: the only MCP server a bot's Claude Code or ACP agent is given (spec M4-01 §Regras de segurança
 * 9). A minimal stdio server, without dependencies: JSON-RPC 2.0, one message per line, and only `initialize`,
 * `ping`, `tools/list` and `tools/call`. It runs nothing itself: the list and every call go to the runner's bridge
 * (`bridge.ts`) over HTTP on 127.0.0.1, with the token of its CLI process, and from there to the server's gateway.
 *
 * Started by the CLI with `DISRUPTIVE_TOOLS_URL` and `DISRUPTIVE_TOOLS_TOKEN` in its environment. It writes nothing
 * but protocol lines to stdout and nothing at all to stderr: no argument or result reaches a log.
 *
 * The bridge is on loopback, so it is reached directly, never through the egress proxy the container's environment
 * names (issue #347: the proxy answered 403 and the tool list came back empty). The client is `node:http` with its
 * own agent, which never reads `HTTP_PROXY`/`HTTPS_PROXY`, whatever the environment says later. A list that cannot be
 * read is an error of `tools/list`, never an empty list: the runner sees the tools missing and fails the turn.
 */
import { Agent, request as httpRequest } from "node:http";

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

const METHOD_NOT_FOUND = -32601;
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

/** The bridge could not give the tool list. `reason` is a short code (an HTTP status, `unreachable`…), never a secret. */
export class BridgeUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`tools_unavailable: ${reason}`);
    this.name = "BridgeUnavailableError";
  }
}

export interface McpToolInfo {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/** Where the list and the calls go. */
export interface McpBackend {
  list(): Promise<readonly McpToolInfo[]>;
  call(name: string, args: unknown): Promise<{ readonly text: string; readonly isError: boolean }>;
}

type Id = string | number | null;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const reply = (id: Id, result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result });
const failure = (id: Id, code: number, message: string) =>
  JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });

/** One incoming line → the answer line, or undefined for a notification (or an answer, which this server never asks). */
export async function handleMcpLine(line: string, backend: McpBackend): Promise<string | undefined> {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return failure(null, PARSE_ERROR, "parse error");
  }
  if (!isObj(msg) || msg.jsonrpc !== "2.0") return failure(null, INVALID_REQUEST, "invalid request");
  const hasId = "id" in msg && (typeof msg.id === "string" || typeof msg.id === "number");
  if (typeof msg.method !== "string") return undefined;
  if (!hasId) return undefined; // notifications/initialized, notifications/cancelled…
  const id = msg.id as string | number;
  const params = isObj(msg.params) ? msg.params : {};
  switch (msg.method) {
    case "initialize": {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(asked)
        ? asked
        : DEFAULT_PROTOCOL_VERSION;
      return reply(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "disruptive-tools", version: "1" },
      });
    }
    case "ping":
      return reply(id, {});
    case "tools/list": {
      let tools: readonly McpToolInfo[];
      try {
        tools = await backend.list();
      } catch (error) {
        // Never an empty list in its place: the CLI would carry on without tools and the model would make some up.
        const reason = error instanceof BridgeUnavailableError ? error.reason : "failed";
        return failure(id, INTERNAL_ERROR, `tools_unavailable: ${reason}`);
      }
      return reply(id, {
        tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
      });
    }
    case "tools/call": {
      if (typeof params.name !== "string") return failure(id, INVALID_PARAMS, "invalid params");
      let out: { text: string; isError: boolean };
      try {
        out = await backend.call(params.name, params.arguments);
      } catch {
        out = { text: "Ferramenta não executada (failed).", isError: true };
      }
      return reply(id, { content: [{ type: "text", text: out.text }], isError: out.isError });
    }
    default:
      return failure(id, METHOD_NOT_FOUND, "method not found");
  }
}

/** One HTTP exchange with the bridge. */
export type BridgeRequest = (
  method: "GET" | "POST",
  url: string,
  headers: Readonly<Record<string, string>>,
  body?: string,
) => Promise<{ readonly status: number; readonly text: string }>;

/** Largest answer read from the bridge (a tool list or one result, already cut at 256 KB by the bridge). */
const MAX_BRIDGE_ANSWER = 4 * 1024 * 1024;

/**
 * `node:http` straight to the bridge, with an agent of its own: no proxy, whatever `HTTP_PROXY`, `NO_PROXY` and the
 * like say (Bun's `fetch` follows them, even when they change after start).
 */
export const directRequest: BridgeRequest = (method, url, headers, body) =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      url,
      { method, headers: { ...headers }, agent: new Agent({ keepAlive: false }), timeout: 30_000 },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > MAX_BRIDGE_ANSWER) {
            req.destroy(new Error("answer too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(body);
  });

const FAILED_CALL = { text: "Ferramenta não executada (failed).", isError: true } as const;

/** The backend that talks to the runner's bridge. */
export function httpBackend(url: string, token: string, send: BridgeRequest = directRequest): McpBackend {
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  return {
    async list() {
      let res: { status: number; text: string };
      try {
        res = await send("GET", `${url}/tools`, headers);
      } catch {
        throw new BridgeUnavailableError("unreachable");
      }
      if (res.status !== 200) throw new BridgeUnavailableError(`http_${res.status}`);
      let body: unknown;
      try {
        body = JSON.parse(res.text);
      } catch {
        throw new BridgeUnavailableError("invalid_answer");
      }
      const tools = typeof body === "object" && body !== null ? (body as { tools?: unknown }).tools : undefined;
      if (!Array.isArray(tools)) throw new BridgeUnavailableError("invalid_answer");
      return tools as McpToolInfo[];
    },
    async call(name, args) {
      let res: { status: number; text: string };
      try {
        res = await send("POST", `${url}/call`, headers, JSON.stringify({ name, arguments: args }));
      } catch {
        return FAILED_CALL;
      }
      if (res.status !== 200) return FAILED_CALL;
      let parsed: unknown;
      try {
        parsed = JSON.parse(res.text);
      } catch {
        return FAILED_CALL;
      }
      if (typeof parsed !== "object" || parsed === null) return FAILED_CALL;
      const body = parsed as { text?: unknown; isError?: unknown };
      return {
        text: typeof body.text === "string" ? body.text : FAILED_CALL.text,
        isError: body.isError !== false,
      };
    },
  };
}

/** Reads stdin line by line; each request is answered when ready (several calls may run at once). */
export async function runStdio(backend: McpBackend): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  const inFlight = new Set<Promise<void>>();
  const write = (line: string) => process.stdout.write(`${line}\n`);
  const handle = (line: string) => {
    if (!line.trim()) return;
    const done = handleMcpLine(line, backend).then((out) => {
      if (out !== undefined) write(out);
    });
    inFlight.add(done);
    void done.finally(() => inFlight.delete(done));
  };
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
      handle(buffer.slice(0, nl).replace(/\r$/, ""));
      buffer = buffer.slice(nl + 1);
    }
  }
  handle(buffer);
  await Promise.allSettled([...inFlight]);
}

if (import.meta.main) {
  const url = process.env.DISRUPTIVE_TOOLS_URL ?? "";
  const token = process.env.DISRUPTIVE_TOOLS_TOKEN ?? "";
  // Only a loopback bridge: a URL from anywhere else is refused (no tool list, every call fails).
  const ok = /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(url) && /^[0-9a-f]{64}$/.test(token);
  const backend: McpBackend = ok
    ? httpBackend(url, token)
    : {
        list: async () => {
          throw new BridgeUnavailableError("invalid_launch");
        },
        call: async () => FAILED_CALL,
      };
  await runStdio(backend);
  process.exit(0);
}
