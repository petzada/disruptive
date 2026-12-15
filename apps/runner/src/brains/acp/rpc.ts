/**
 * The JSON-RPC 2.0 side of the Agent Client Protocol (ACP): newline-delimited messages on the agent's stdin and
 * stdout. Written here, minimal: requests with ids, notifications, and the agent's own requests to the client, which
 * the driver answers (it refuses every permission and every file or terminal access).
 *
 * Nothing read from the agent is followed as an instruction: a line that is not a well-formed message is dropped, an
 * answer to an id never asked is ignored, and an error message is kept only for the driver to classify.
 */

export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

/** The peer closed (the process ended) with this request still open. */
export class RpcClosed extends Error {
  constructor() {
    super("rpc closed");
    this.name = "RpcClosed";
  }
}

export interface RpcHandlers {
  /** A request from the agent. Return the result, or throw `RpcError`. */
  readonly onRequest: (method: string, params: unknown) => unknown;
  readonly onNotification: (method: string, params: unknown) => void;
}

type Id = number | string;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export class JsonRpcPeer {
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<Id, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(
    private readonly write: (line: string) => boolean,
    private readonly handlers: RpcHandlers,
  ) {}

  request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) return Promise.reject(new RpcClosed());
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      if (!this.send({ jsonrpc: "2.0", id, method, params })) {
        this.pending.delete(id);
        reject(new RpcClosed());
      }
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.closed) this.send({ jsonrpc: "2.0", method, params });
  }

  /** One line of the agent's stdout. */
  receive(line: string): void {
    if (this.closed) return;
    const text = line.trim();
    if (!text.startsWith("{")) return;
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!isObj(msg) || msg.jsonrpc !== "2.0") return;
    const id = msg.id;
    const hasId = typeof id === "number" || typeof id === "string";
    if (typeof msg.method === "string") {
      if (hasId) this.answer(id, msg.method, msg.params);
      else this.safe(() => this.handlers.onNotification(msg.method as string, msg.params));
      return;
    }
    if (!hasId) return;
    const waiting = this.pending.get(id);
    if (!waiting) return;
    this.pending.delete(id);
    if (isObj(msg.error)) {
      const code = typeof msg.error.code === "number" ? msg.error.code : -32603;
      const message = typeof msg.error.message === "string" ? msg.error.message.slice(0, 2_000) : "";
      waiting.reject(new RpcError(code, message, msg.error.data));
    } else waiting.resolve(msg.result);
  }

  /** The process ended: every open request fails. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiting of this.pending.values()) waiting.reject(new RpcClosed());
    this.pending.clear();
  }

  private answer(id: Id, method: string, params: unknown): void {
    let result: unknown;
    try {
      result = this.handlers.onRequest(method, params);
    } catch (error) {
      const e = error instanceof RpcError ? error : new RpcError(-32603, "internal error");
      this.send({ jsonrpc: "2.0", id, error: { code: e.code, message: e.message } });
      return;
    }
    this.send({ jsonrpc: "2.0", id, result: result ?? null });
  }

  private send(msg: Record<string, unknown>): boolean {
    return this.write(`${JSON.stringify(msg)}\n`);
  }

  private safe(fn: () => void): void {
    try {
      fn();
    } catch {
      // a handler's failure never breaks the stream
    }
  }
}
