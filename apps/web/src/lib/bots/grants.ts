/**
 * Concessões de ferramentas por bot e projeto no cliente (spec M4-01 [4.1.4], docs/contracts/bots-rpc.md §M4 · Base
 * de ferramentas): ler e substituir o conjunto de regras (`bot_tool_grant`) e as regras puras que a tela de
 * Permissões usa para os conectores MCP.
 *
 * - `mcp:<slug>` libera o conector para o bot no projeto. Precisa estar explícita: `*` e `tool:` não a substituem.
 * - `deny:mcp.<slug>.<ferramenta>` bloqueia uma ferramenta só para esse bot, mesmo com o conector liberado.
 * - O `PUT` substitui o conjunto inteiro com a versão lida (409 se outro lugar mudou antes). As outras regras do
 *   conjunto (git, e-mail, curinga) passam intactas.
 */
import {
  type BotToolGrants,
  decodeBotToolGrants,
  decodeBotToolGrantsPut,
  MAX_GRANT_RULES,
} from "@disruptive/contracts";

import type { BotsApiRequest } from "./native.ts";

export type { BotToolGrants };

type Call = <T>(request: BotsApiRequest, decode: (raw: unknown) => T) => Promise<T>;

export function grantApi(call: Call, key: () => string) {
  const path = (botId: string, projectId: string) =>
    `/bots/${encodeURIComponent(botId)}/projects/${encodeURIComponent(projectId)}/grants`;
  return {
    get: (botId: string, projectId: string) =>
      call({ method: "GET", path: path(botId, projectId) }, decodeBotToolGrants),
    put: (botId: string, projectId: string, current: Pick<BotToolGrants, "version">, rules: readonly string[]) =>
      call(
        {
          method: "PUT",
          path: path(botId, projectId),
          body: decodeBotToolGrantsPut({ version: current.version, rules: [...rules] }),
          idempotencyKey: key(),
        },
        decodeBotToolGrants,
      ),
  };
}

export type GrantApi = ReturnType<typeof grantApi>;

/** A regra que libera um conector: `mcp:<slug>`. */
export const connectorRule = (slug: string) => `mcp:${slug}`;
/** A regra que bloqueia uma ferramenta para o bot: `deny:<nome no gateway>`. */
export const toolDenyRule = (toolName: string) => `deny:${toolName}`;

export function hasConnectorGrant(rules: readonly string[], slug: string): boolean {
  return rules.includes(connectorRule(slug));
}

export function isToolDenied(rules: readonly string[], toolName: string): boolean {
  return rules.includes(toolDenyRule(toolName));
}

/** Sem repetição, em ordem estável, e sem passar do limite do servidor. */
function normalized(rules: readonly string[]): string[] {
  const out = [...new Set(rules)].sort();
  if (out.length > MAX_GRANT_RULES) throw { code: "invalid_input" };
  return out;
}

/** O conjunto com o conector ligado ou desligado. Os bloqueios por ferramenta ficam guardados. */
export function withConnectorGrant(rules: readonly string[], slug: string, granted: boolean): string[] {
  const rule = connectorRule(slug);
  return normalized(granted ? [...rules, rule] : rules.filter((item) => item !== rule));
}

/** O conjunto com a ferramenta bloqueada (ou liberada) para o bot. */
export function withToolDenied(rules: readonly string[], toolName: string, denied: boolean): string[] {
  const rule = toolDenyRule(toolName);
  return normalized(denied ? [...rules, rule] : rules.filter((item) => item !== rule));
}
