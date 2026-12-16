import { type ConnectionState, isState } from "./contracts.ts";
import { CONTROL_PATH } from "./control.ts";

export function claudeStatus(socket: string | undefined) {
  return async (botId: string): Promise<ConnectionState> => {
    if (!socket) return "unavailable";
    try {
      const res = await fetch(`http://localhost${CONTROL_PATH}`, {
        unix: socket,
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ op: "claude.status", botId }),
      } as RequestInit);
      const data = (await res.json()) as { state?: unknown };
      return res.ok && isState(data.state) ? data.state : "unavailable";
    } catch {
      return "unavailable";
    }
  };
}
