import {
  type ClaudeLoginResult,
  type ClaudeLoginState,
  type ConnectionState,
  claudeLoginResult,
  isState,
} from "./contracts.ts";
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

/**
 * Login do Claude do bot (#350) pelo socket de controle da entrada de máquina. `code` presente: entrega o código ao
 * `claude auth login` que espera no container; ausente: inicia o login e devolve a URL. Nunca registra o código.
 */
export function claudeLogin(socket: string | undefined) {
  return async (botId: string, code?: string): Promise<ClaudeLoginResult> => {
    if (!socket) return { state: "unavailable" };
    try {
      const res = await fetch(`http://localhost${CONTROL_PATH}`, {
        unix: socket,
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(14_000),
        body: JSON.stringify(
          code === undefined ? { op: "claude.login.start", botId } : { op: "claude.login.code", botId, code },
        ),
      } as RequestInit);
      if (!res.ok) return { state: "unavailable" };
      const data = (await res.json()) as { state?: unknown; url?: unknown };
      if (!isLoginState(data.state)) return { state: "unavailable" };
      return claudeLoginResult(data.state, typeof data.url === "string" ? data.url : undefined);
    } catch {
      return { state: "unavailable" };
    }
  };
}

export type ClaudeLoginClient = ReturnType<typeof claudeLogin>;

const isLoginState = (value: unknown): value is ClaudeLoginState =>
  value === "awaiting_code" || value === "ok" || value === "failed" || value === "unavailable";
