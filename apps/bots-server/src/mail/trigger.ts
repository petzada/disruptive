/**
 * Forma e checagem do gatilho de rotina `email` (contrato `bots-rpc.md` §M4 · E-mail; issue #287), separadas do poller
 * para `routines/store.ts` conferir a rotina ao gravar sem depender do agendador.
 */
import { normalizeMailRecipient } from "../../../../packages/contracts/src/bots/mail.ts";
import type { SqlExecutor } from "../db/client.ts";
import { mailAccessFor } from "./store.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: pasta e filtros são uma linha só.
const CONTROL = /[\u0000-\u001f\u007f]/;

export interface MailFilter {
  from?: string[];
  subject?: string;
  text?: string;
}

export interface MailTriggerConfig {
  accountId: string;
  folder: string;
  filter: MailFilter;
}

/** `triggerConfig` do gatilho `email`: `{accountId, folder?, filter?: {from?, subject?, text?}}`, ou `null`. */
export function parseMailTriggerConfig(config: Readonly<Record<string, unknown>>): MailTriggerConfig | null {
  if (!Object.keys(config).every((k) => ["accountId", "folder", "filter"].includes(k))) return null;
  if (typeof config.accountId !== "string" || !UUID.test(config.accountId)) return null;
  const folder = config.folder ?? "INBOX";
  if (typeof folder !== "string" || folder.trim().length === 0 || folder.length > 255 || CONTROL.test(folder))
    return null;
  const raw = config.filter ?? {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const filter = raw as Record<string, unknown>;
  if (!Object.keys(filter).every((k) => ["from", "subject", "text"].includes(k))) return null;
  const out: MailFilter = {};
  if (filter.from !== undefined) {
    if (!Array.isArray(filter.from) || filter.from.length > 20) return null;
    const rules: string[] = [];
    for (const item of filter.from) {
      const rule = typeof item === "string" ? normalizeMailRecipient(item) : null;
      if (!rule || rule !== item) return null;
      rules.push(rule);
    }
    if (rules.length) out.from = rules;
  }
  for (const key of ["subject", "text"] as const) {
    const value = filter[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length > 256 || CONTROL.test(value)) return null;
    if (value.trim()) out[key] = value.trim();
  }
  return { accountId: config.accountId.toLowerCase(), folder, filter: out };
}

/**
 * Confere o gatilho ao gravar a rotina: forma válida, conta do projeto ativa e `ok`, e `canRead` do bot da rotina
 * nela (contrato: 503 `unavailable` senão).
 */
export async function checkMailTrigger(
  tx: SqlExecutor,
  scope: { workspaceId: string; projectId: string; botId: string | undefined },
  config: Readonly<Record<string, unknown>>,
): Promise<"ok" | "invalid" | "unavailable"> {
  const parsed = parseMailTriggerConfig(config);
  if (!parsed) return "invalid";
  if (!scope.botId) return "unavailable";
  const access = await mailAccessFor(tx, {
    workspaceId: scope.workspaceId,
    accountId: parsed.accountId,
    botId: scope.botId,
    projectId: scope.projectId,
  });
  return access?.state === "ok" && access.canRead ? "ok" : "unavailable";
}
