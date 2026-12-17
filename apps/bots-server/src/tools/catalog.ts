/**
 * Catálogo declarativo de ferramentas do gateway do servidor (spec M2-07; issue #174).
 *
 * Regras invariantes:
 * - Toda ferramenta conhecida é declarada explicitamente em código com sua classe (`ToolClass`) e escopo.
 * - Ferramentas desconhecidas ou fora do formato permitido são negadas pelo gateway.
 * - Comandos genéricos de host (shell, exec, docker, ssh, instaladores, desktop/VNC…) são sempre bloqueados
 *   no servidor mesmo que o runner já tenha barreira própria: o servidor nunca confia no runner.
 * - Merge, deploy e internet são classes distintas e ficam desligadas/negadas por política fixa (M2-07; internet
 *   emprestada por tarefa chega apenas no M4).
 */

import { parseSuggestion } from "../ade-suggestions/suggestions.ts";
import {
  validBrowserEmptyArgs,
  validBrowserOpenArgs,
  validBrowserRefArgs,
  validBrowserTypeArgs,
} from "../browser/tools.ts";
import { sendTarget, validEmailReadArgs, validEmailSearchArgs, validEmailSendArgs } from "../mail/args.ts";
import { validSkillReadArgs } from "../skills/tool.ts";
import { validVaultListArgs } from "../vault/list.ts";
import { validWhatsAppListArgs, validWhatsAppReadArgs, validWhatsAppSendArgs } from "../whatsapp/args.ts";

/** Classe de risco e autorização de cada ferramenta no catálogo. */
export type ToolClass =
  | "read"
  | "scoped_write"
  | "spend"
  | "external_send"
  | "sensitive"
  | "merge"
  | "deploy"
  | "internet";

/** Nomes de ferramenta aceitos no protocolo (`packages/contracts/src/machine/protocol.ts`). */
export const TOOL_NAME_RE = /^[a-z][a-z0-9_.-]{0,63}$/;

/**
 * Comandos genéricos de host, nunca admitidos como ferramenta (espelha a barreira do runner em
 * `apps/runner/src/policy.ts`, conferida de novo no servidor).
 */
const HOST_COMMAND_RE =
  /^(?:bash|sh|zsh|fish|shell|exec|execute|eval|run|run_command|run_code|command|cmd|terminal|pty|tty|spawn|process|system|sudo|su|host|install|uninstall|update|upgrade|apt|npm|pip|vnc|desktop|screen_share|ssh|scp|docker|kubectl|machine)(?:$|[._-])/;

/** Palavras que marcam merge/deploy mesmo se um catálogo customizado tentar declarar outro nome. */
const ALWAYS_MERGE_RE = /(^|[^a-z])(merge)([^a-z]|$)/i;
const ALWAYS_DEPLOY_RE = /(^|[^a-z])(deploy|redeploy|rollback|revert_deploy|promote)([^a-z]|$)/i;
const OPENS_PR_NAME_RE = /(^|[._])(create|open)_(a_)?(pull|merge)_request$|(^|[._])open_pr$/i;

export const DEFAULT_MAX_ARGS_CHARS = 64 * 1024;

export interface ToolDependency {
  readonly name: string;
  readonly scope: string;
  readonly toolClass?: ToolClass;
}

export interface ToolCatalogEntry {
  readonly name: string;
  readonly toolClass: ToolClass;
  readonly scope: string;
  /** Dependência adicional de escopo (portado de `ToolDefinition.needs`). */
  readonly needs?: ToolDependency;
  /** Validação estrutural dos argumentos (sem executar efeitos). */
  readonly validateArgs?: (args: Readonly<Record<string, unknown>>) => boolean;
  /** Limite máximo de tamanho JSON dos argumentos. Padrão `DEFAULT_MAX_ARGS_CHARS`. */
  readonly maxArgsChars?: number;
  /** Extrai o destino lógico para checagem de escopo em envios externos (ex.: e-mail, WhatsApp). */
  readonly extractTarget?: (args: Readonly<Record<string, unknown>>) => string | null;
}

export interface ToolCatalog {
  readonly tools: ReadonlyMap<string, ToolCatalogEntry>;
}

export function isValidToolName(name: string): boolean {
  return TOOL_NAME_RE.test(name);
}

export function isHostCommand(name: string): boolean {
  return HOST_COMMAND_RE.test(name.toLowerCase());
}

/** Abertura de PR/MR não é merge: o merge é outra ação e fica sempre desligado. */
export function isOpenPullRequestName(name: string): boolean {
  return OPENS_PR_NAME_RE.test(name);
}

/** Classificação defensiva por nome: impede rebaixamento acidental de merge/deploy para leitura. */
export function effectiveToolClass(entry: Pick<ToolCatalogEntry, "name" | "toolClass" | "scope">): ToolClass {
  if (entry.toolClass === "merge" || entry.toolClass === "deploy" || entry.toolClass === "internet") {
    return entry.toolClass;
  }
  if (!isOpenPullRequestName(entry.name)) {
    if (ALWAYS_MERGE_RE.test(entry.name) || ALWAYS_MERGE_RE.test(entry.scope)) return "merge";
    if (ALWAYS_DEPLOY_RE.test(entry.name) || ALWAYS_DEPLOY_RE.test(entry.scope)) return "deploy";
  }
  return entry.toolClass;
}

export function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function stringTarget(field: string): (args: Readonly<Record<string, unknown>>) => string | null {
  return (args) => {
    const raw = args[field];
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim().toLowerCase();
    return trimmed.length > 0 ? trimmed : null;
  };
}

/** Constrói um catálogo validado. Nomes inválidos, duplicados ou comandos de host falham na inicialização. */
export function createToolCatalog(entries: readonly ToolCatalogEntry[]): ToolCatalog {
  const tools = new Map<string, ToolCatalogEntry>();
  for (const entry of entries) {
    if (!isValidToolName(entry.name)) {
      throw new Error(`nome de ferramenta inválido no catálogo: ${JSON.stringify(entry.name)}`);
    }
    if (isHostCommand(entry.name)) {
      throw new Error(`comando de host não pode entrar no catálogo: ${entry.name}`);
    }
    if (tools.has(entry.name)) {
      throw new Error(`ferramenta duplicada no catálogo: ${entry.name}`);
    }
    tools.set(entry.name, entry);
  }
  return { tools };
}

/** Catálogo padrão do servidor de bots (cobre todas as classes definidas na spec M2-07). */
export const DEFAULT_TOOL_CATALOG: ToolCatalog = createToolCatalog([
  // Leitura no escopo do projeto/bot
  { name: "memory.search", toolClass: "read", scope: "memory:read" },
  { name: "files.read", toolClass: "read", scope: "files:read" },
  { name: "git.status", toolClass: "read", scope: "git:read" },
  { name: "issues.list", toolClass: "read", scope: "issues:read" },
  // Skills do bot (M4-08, #305): só as ligadas ao bot do turno; o conteúdo nunca concede permissão.
  { name: "skill.read", toolClass: "read", scope: "skills:read", validateArgs: validSkillReadArgs, maxArgsChars: 1024 },
  // Vault (#358): só nome, tipo e finalidade das chaves concedidas ao bot no projeto do turno; nunca o valor.
  { name: "vault.list", toolClass: "read", scope: "vault:list", validateArgs: validVaultListArgs, maxArgsChars: 64 },
  // E-mail (M4-02, #287): só nas contas em que o bot tem `canRead` no projeto do turno (`BotToolPolicy.mailAccounts`).
  {
    name: "email.search",
    toolClass: "read",
    scope: "email:read",
    validateArgs: validEmailSearchArgs,
    maxArgsChars: 2048,
  },
  { name: "email.read", toolClass: "read", scope: "email:read", validateArgs: validEmailReadArgs, maxArgsChars: 1024 },
  // WhatsApp (M4-03, #291): o nível do bot na conversa decide a leitura; conversa `blocked` nem aparece na lista.
  {
    name: "whatsapp.list_chats",
    toolClass: "read",
    scope: "whatsapp:read",
    validateArgs: validWhatsAppListArgs,
    maxArgsChars: 1024,
  },
  {
    name: "whatsapp.read",
    toolClass: "read",
    scope: "whatsapp:read",
    validateArgs: validWhatsAppReadArgs,
    maxArgsChars: 1024,
    extractTarget: stringTarget("chatId"),
  },

  // Escrita no escopo do projeto/bot
  {
    name: "ade.suggest_open",
    toolClass: "scoped_write",
    scope: "ade:suggest",
    validateArgs: (args) => !!parseSuggestion(args),
  },
  { name: "memory.write", toolClass: "scoped_write", scope: "memory:write" },
  { name: "files.write", toolClass: "scoped_write", scope: "files:write" },
  { name: "git.branch_push", toolClass: "scoped_write", scope: "git:write" },
  { name: "git.open_pr", toolClass: "scoped_write", scope: "git:write" },
  { name: "issues.update", toolClass: "scoped_write", scope: "issues:write" },

  // Gastos (sempre exigem decisão)
  { name: "billing.charge", toolClass: "spend", scope: "spend:execute" },
  { name: "provider.purchase", toolClass: "spend", scope: "spend:execute" },

  // Envios externos (fora do escopo permitido exigem decisão)
  // E-mail (#287): todos os destinatários precisam casar com o escopo da conta; sem cópia, cópia oculta nem anexo.
  {
    name: "email.send",
    toolClass: "external_send",
    scope: "email:send",
    validateArgs: validEmailSendArgs,
    maxArgsChars: 80 * 1024,
    extractTarget: sendTarget,
  },
  {
    name: "whatsapp.send",
    toolClass: "external_send",
    scope: "whatsapp:send",
    validateArgs: validWhatsAppSendArgs,
    maxArgsChars: 20 * 1024,
    extractTarget: stringTarget("chatId"),
  },

  // Ações sensíveis (sempre exigem decisão)
  { name: "memory.propose", toolClass: "sensitive", scope: "memory:propose" },
  { name: "draft.create", toolClass: "sensitive", scope: "drafts:create" },
  { name: "routine.propose", toolClass: "sensitive", scope: "routines:propose" },
  { name: "secret.use", toolClass: "sensitive", scope: "vault:use" },
  { name: "git.delete_branch", toolClass: "sensitive", scope: "git:write" },
  { name: "permission.request", toolClass: "sensitive", scope: "permissions:request" },

  // Merge e deploy (sempre desligados no M2)
  { name: "git.merge_pr", toolClass: "merge", scope: "git:merge" },
  { name: "deploy.trigger", toolClass: "deploy", scope: "deploy:execute" },

  // Browser do bot (M4-05, #295): o servidor autoriza e o runner executa (`executeLocally`). Com o dono no controle,
  // responde `browser_taken`. Enviar formulário, publicar ou pagar só por `browser.submit`, sempre com decisão.
  {
    name: "browser.open",
    toolClass: "read",
    scope: "browser:use",
    validateArgs: validBrowserOpenArgs,
    maxArgsChars: 4096,
  },
  {
    name: "browser.read",
    toolClass: "read",
    scope: "browser:use",
    validateArgs: validBrowserEmptyArgs,
    maxArgsChars: 64,
  },
  {
    name: "browser.screenshot",
    toolClass: "read",
    scope: "browser:use",
    validateArgs: validBrowserEmptyArgs,
    maxArgsChars: 64,
  },
  {
    name: "browser.close",
    toolClass: "read",
    scope: "browser:use",
    validateArgs: validBrowserEmptyArgs,
    maxArgsChars: 64,
  },
  {
    name: "browser.click",
    toolClass: "scoped_write",
    scope: "browser:use",
    validateArgs: validBrowserRefArgs,
    maxArgsChars: 256,
  },
  {
    name: "browser.type",
    toolClass: "scoped_write",
    scope: "browser:use",
    validateArgs: validBrowserTypeArgs,
    maxArgsChars: 16 * 1024,
  },
  {
    name: "browser.back",
    toolClass: "scoped_write",
    scope: "browser:use",
    validateArgs: validBrowserEmptyArgs,
    maxArgsChars: 64,
  },
  {
    name: "browser.submit",
    toolClass: "sensitive",
    scope: "browser:use",
    validateArgs: validBrowserRefArgs,
    maxArgsChars: 256,
  },

  // Internet (sempre negada no M2; internet emprestada por tarefa chega no M4)
  { name: "web.fetch", toolClass: "internet", scope: "internet:browse" },
  { name: "web.search", toolClass: "internet", scope: "internet:browse" },
]);
