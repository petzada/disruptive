/**
 * Login do Claude Code do bot pelo app (#350, `POST /bots/:id/login` e `POST /bots/:id/login/code`). O código colado
 * pelo dono só passa por aqui a caminho do container do bot: nunca vai para estado global, log nem armazenamento.
 */
import {
  type ClaudeLoginResult,
  type ConnectionState,
  decodeClaudeLoginResult,
  isClaudeAuthUrl,
} from "@disruptive/contracts";

import { connectionResult } from "./connections.ts";
import type { BotsApiRequest } from "./native.ts";

export type { ClaudeLoginResult };

type Call = <T>(request: BotsApiRequest, decode: (raw: unknown) => T) => Promise<T>;

/** A resposta só vale com a URL conferida de novo aqui (dado de terceiro). */
function decode(raw: unknown): ClaudeLoginResult {
  const result = decodeClaudeLoginResult(raw);
  if (result.state === "awaiting_code" && (result.url === undefined || !isClaudeAuthUrl(result.url)))
    throw new Error("url");
  return result;
}

export function claudeLoginApi(call: Call) {
  const path = (botId: string) => `/bots/${encodeURIComponent(botId)}/login`;
  return {
    /** O login que a CLI do bot informa (`claude auth status`), pela rota de conexões. */
    status: (botId: string) =>
      call({ method: "POST", path: "/connections/claude/check", body: { botId } }, (raw): ConnectionState => {
        const item = connectionResult(raw);
        if (item?.provider !== "claude") throw new Error("provider");
        return item.state;
      }),
    start: (botId: string) => call({ method: "POST", path: path(botId), body: {} }, decode),
    submit: (botId: string, code: string) =>
      call({ method: "POST", path: `${path(botId)}/code`, body: { code: code.trim() } }, decode),
  };
}

export type ClaudeLoginApi = ReturnType<typeof claudeLoginApi>;
