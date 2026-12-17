/**
 * Gateway central de autorização de ferramentas no servidor (spec M2-07; issue #174).
 *
 * Portado e reduzido de `agentes.chat` (`packages/engine/src/tools/gateway.ts`), sem ganchos do Composio,
 * telemetria nem marcas.
 *
 * Garantias:
 * - Toda chamada `tool.request` vinda de qualquer cérebro (CLI, API ou ACP) passa por aqui.
 * - O `botId` vem exclusivamente da conexão autenticada no canal de máquina (nunca dos argumentos).
 * - Ferramentas desconhecidas, comandos de host, argumentos inválidos, escopo divergente (`bot_turn`,
 *   `bot_session`, `bot_project`), negativas explícitas, merge e deploy sem concessão e internet são negados no servidor.
 * - Gastos, envios externos fora do escopo permitido e ações sensíveis ficam retidos sem executar
 *   (`status: "pending"` -> `ToolDecider` retorna `undefined`, deixando o `callId` pendente no `MachineChannel`).
 *   A persistência de aprovações (#175, migração 0007) se acopla pelo gancho `approvalHook.onPending(tx, pending)`.
 * - Toda decisão é gravada na cadeia de auditoria (`appendAudit(tx, ...)`) sem argumentos nem conteúdo.
 *   Se a auditoria falhar, a chamada falha fechada (`denied`, `audit_failed`) e nada executa.
 */

import { createHash } from "node:crypto";
import { parseSuggestion } from "../ade-suggestions/suggestions.ts";
import {
  type AuditAppendInput,
  type AuditRecord,
  appendAudit,
  auditCanonicalJson,
  lockAuditChain,
} from "../audit/chain.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import type { RealtimeHub } from "../events/hub.ts";
import { getGitPermissions } from "../git/permissions-store.ts";
import type { ToolDecider, ToolDeciderResult } from "../machine/channel.ts";
import { MAX_SESSION_TOOLS, MAX_SESSION_TOOLS_JSON_CHARS, type ToolSpec } from "../machine/contracts.ts";
import type { MachineLogger } from "../machine/supervisor.ts";
import { coveringRule, fixedTarget } from "../routines/preapprovals.ts";
import { resolveLevels } from "../whatsapp/scopes.ts";
import { type InvalidArgsDetail, invalidArgsResult } from "./arg-errors.ts";
import {
  DEFAULT_MAX_ARGS_CHARS,
  DEFAULT_TOOL_CATALOG,
  effectiveToolClass,
  isHostCommand,
  isPlainJsonObject,
  isValidToolName,
  type ToolCatalog,
  type ToolCatalogEntry,
  type ToolClass,
} from "./catalog.ts";
import {
  BUILTIN_EXECUTORS,
  type ExecutorContext,
  ExecutorDenied,
  type ExecutorOutput,
  type ExecutorRegistry,
  linkedPrRun,
} from "./executors.ts";
import {
  type ApprovalRequiredReason,
  type BotToolPolicy,
  type CallOrigin,
  EMPTY_BOT_POLICY,
  evaluateToolPolicy,
  mergeOrigins,
  originFromMessage,
  type PolicyDenyReason,
} from "./policy.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_PURPOSES = new Set(["github_master", "cloudflare_master", "environment", "oauth"] as const);

export type SecretUsePurpose = "github_master" | "cloudflare_master" | "environment" | "oauth";

export type ScopeDenyReason =
  | "invalid_scope"
  | "unknown_run"
  | "run_bot_mismatch"
  | "turn_inactive"
  | "session_mismatch"
  | "bot_not_in_project";

export type GatewayDenyReason =
  | "invalid_name"
  | "host_command"
  | "repo_not_in_project"
  | "unknown_tool"
  | "invalid_args"
  | "args_too_large"
  | "audit_failed"
  | ScopeDenyReason
  | PolicyDenyReason;

export interface ToolGatewayRequest {
  /** Inferido exclusivamente da conexão autenticada no canal de máquina, nunca dos argumentos. */
  readonly botId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly callId: string;
  readonly name: string;
  readonly args: unknown;
  /**
   * Origem adicional no contexto da chamada (ex.: entrada externa de web, e-mail ou WhatsApp).
   * Combinada de forma conservadora com a origem da mensagem do turno no banco; nunca lida de `args`.
   */
  readonly origin?: CallOrigin;
}

export interface VerifiedRunScope {
  readonly workspaceId: string;
  readonly botId: string;
  readonly projectId: string;
  readonly conversationId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly origin: CallOrigin;
}

/**
 * Chamada retida aguardando decisão do dono.
 * Ponto de extensão da issue #175 (migração 0007): carrega os identificadores de escopo e o resumo
 * criptográfico (`argsHash`) dos parâmetros sem expor conteúdo sensível na auditoria.
 */
export interface PendingToolCall {
  readonly id: string;
  readonly workspaceId: string;
  readonly botId: string;
  readonly projectId: string;
  readonly conversationId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly callId: string;
  readonly tool: string;
  readonly toolClass: ToolClass;
  /** SHA-256 (hex minúsculo) da serialização canônica dos parâmetros. */
  readonly argsHash: string;
  /** Destino seguro para o cartão de aprovação (quando extraível sem expor segredos). */
  readonly target?: string;
  /** Custo conhecido para o cartão de aprovação (quando aplicável, sem valores secretos). */
  readonly cost?: string;
  readonly reason: ApprovalRequiredReason;
  readonly origin: CallOrigin;
  readonly createdAt: string;
  readonly state: "pending";
}

/**
 * Gancho para a persistência de aprovações (#175).
 * Executado dentro da mesma transação em que a auditoria de retenção é gravada: se falhar, a transação
 * inteira é revertida e o gateway nega a chamada.
 */
export interface ApprovalDecisionHook {
  onPending(tx: SqlExecutor, pending: PendingToolCall): Promise<void>;
}

/** Pedido de chave retido pelo gateway para `secret.use` (spec M2-08, issue #224). Nunca guarda valores. */
export interface PendingKeyRequest {
  readonly id: string;
  readonly workspaceId: string;
  readonly botId: string;
  readonly projectId: string;
  readonly conversationId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly callId: string;
  readonly purpose: SecretUsePurpose;
  readonly secretName?: string;
  readonly requestedSecretId?: string;
  readonly createdAt: string;
  readonly state: "pending";
}

/**
 * Gancho para pedidos de chave (`secret.use`, issue #224).
 * Quando presente, `secret.use` sem concessão cria um pedido de chave em vez de uma aprovação genérica.
 */
export interface KeyRequestHook {
  /** Confere se o bot já tem concessão ativa; se tiver, devolve metadados seguros (sem valor em claro). */
  checkGrant?(
    tx: SqlExecutor,
    input: {
      readonly scope: VerifiedRunScope;
      readonly purpose: SecretUsePurpose;
      readonly secretId?: string;
      readonly secretName?: string;
    },
  ): Promise<Record<string, unknown> | null>;
  /** Persiste o pedido de chave e emite `key-request.changed` na mesma transação da auditoria. */
  onPending(tx: SqlExecutor, pending: PendingKeyRequest): Promise<void>;
}

/**
 * Ferramenta de um catálogo dinâmico por projeto (conectores MCP, [4.1.3]): a entrada do catálogo e o que o modelo
 * vê (descrição e esquema vindos de fora, já delimitados como dado).
 */
export interface DynamicTool {
  readonly entry: ToolCatalogEntry;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/** Catálogo dinâmico consultado pelo projeto do turno verificado, nunca pelos argumentos. */
export interface DynamicToolSource {
  /** Prefixo dos nomes (`mcp.`); nomes fora dele nunca são procurados aqui. */
  readonly prefix: string;
  find(sql: SqlExecutor, scope: VerifiedRunScope, name: string): Promise<DynamicTool | undefined>;
  list(sql: SqlExecutor, scope: VerifiedRunScope): Promise<readonly DynamicTool[]>;
}

export type ToolPolicyResolver = (scope: VerifiedRunScope) => Promise<BotToolPolicy> | BotToolPolicy;

export type ToolExecutor = (call: {
  readonly scope: VerifiedRunScope;
  readonly tool: ToolCatalogEntry;
  readonly callId: string;
  readonly args: Readonly<Record<string, unknown>>;
}) => Promise<unknown> | unknown;

export type GatewayDecision =
  | {
      readonly status: "allowed";
      readonly outcome: "allowed";
      readonly toolClass: ToolClass;
      readonly result?: unknown;
      /** Resultado com conteúdo externo: o cérebro recebe como dado (`tool.result.untrusted`). */
      readonly untrusted?: true;
      readonly source?: string;
      /** Autorizada para o runner executar (`tool.result.executeLocally`). */
      readonly executeLocally?: true;
      readonly audit: AuditRecord;
    }
  | {
      readonly status: "pending";
      readonly toolClass: ToolClass;
      readonly pending: PendingToolCall;
      readonly audit: AuditRecord;
    }
  | {
      readonly status: "denied";
      readonly outcome: "denied";
      readonly reason: GatewayDenyReason;
      readonly toolClass?: ToolClass;
      readonly audit?: AuditRecord;
      /**
       * Só com `invalid_args` (#362): resposta ao modelo com o campo que falhou e o aviso de que não foi recusa do
       * dono (`arg-errors.ts`). Texto do servidor, sem valor recebido.
       */
      readonly result?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly status: "failed";
      readonly outcome: "failed";
      readonly toolClass: ToolClass;
      readonly audit: AuditRecord;
    };

export interface ToolGatewayOptions {
  readonly sql: SqlClient;
  readonly catalog?: ToolCatalog;
  readonly hub?: Pick<RealtimeHub, "notify">;
  /** Resolve as permissões efetivas do bot no escopo verificado. Padrão: nenhuma permissão concedida. */
  readonly resolvePolicy?: ToolPolicyResolver;
  /** Gancho de persistência de aprovações (#175). */
  readonly approvalHook?: ApprovalDecisionHook;
  /** Gancho de pedidos de chave para `secret.use` (#224). */
  readonly keyRequestHook?: KeyRequestHook;
  /**
   * Registro de executores por nome e prefixo (`executors.ts`). Padrão: os executores do próprio servidor sem
   * credencial (propostas, quadro e sugestões). Só ferramentas com executor entram em `session.start.tools`.
   */
  readonly executors?: ExecutorRegistry;
  /** Catálogos dinâmicos por projeto (`mcp.*`), depois do catálogo fixo. */
  readonly dynamicTools?: readonly DynamicToolSource[];
  /**
   * Executor genérico de reserva, chamado apenas depois que política, escopo e auditoria foram aprovados, para
   * ferramentas sem executor no registro (compatibilidade com os testes do M2/M3).
   */
  readonly executeTool?: ToolExecutor;
  /** Substituição da gravação de auditoria (para testes de falha de auditoria). */
  readonly recordAudit?: (tx: SqlExecutor, input: AuditAppendInput) => Promise<AuditRecord>;
  readonly log?: MachineLogger;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export type GatewayRevalidationResult =
  | {
      readonly ok: true;
      readonly scope: VerifiedRunScope;
      readonly tool: ToolCatalogEntry;
      readonly toolClass: ToolClass;
      readonly args: Readonly<Record<string, unknown>>;
      readonly argsHash: string;
    }
  | {
      readonly ok: false;
      readonly reason: GatewayDenyReason;
      readonly toolClass?: ToolClass;
    };

export interface ToolGateway {
  /** Avalia uma chamada de ferramenta ponta a ponta (catálogo, escopo, política, auditoria e retenção). */
  evaluate(request: ToolGatewayRequest): Promise<GatewayDecision>;
  /**
   * Revalida escopo, catálogo, argumentos e política para uma chamada previamente aprovada (#175),
   * sem executar efeitos nem gravar auditoria (a auditoria do desfecho é feita pelo serviço de aprovações).
   */
  revalidate(request: ToolGatewayRequest, executor?: SqlExecutor): Promise<GatewayRevalidationResult>;
  /**
   * Adapta o gateway para `ToolDecider` do `MachineChannel`:
   * - `allowed` / `denied` / `failed` -> retorna `{ outcome, result? }` (o canal envia `tool.result`);
   * - `pending` -> retorna `undefined` (nada é respondido nem executado enquanto faltar decisão).
   */
  asToolDecider(): ToolDecider;
  /**
   * As ferramentas que o cérebro do turno pode pedir (`session.start.tools`): as do catálogo com executor no registro
   * que a política do bot no projeto do turno não nega, até 128 e 256 KB. Escopo inválido ou erro: nenhuma.
   */
  offeredTools(run: {
    readonly botId: string;
    readonly runId: string;
    readonly sessionId: string;
  }): Promise<ToolSpec[]>;
  /**
   * Executa uma chamada já aprovada pelo dono e revalidada (#175), pelo executor do registro com auditoria do gateway
   * (`mcp.*`, `git.open_pr`). Sem executor desse tipo, devolve `undefined` (nada executa).
   */
  runApproved?(call: {
    readonly scope: VerifiedRunScope;
    readonly tool: ToolCatalogEntry;
    readonly callId: string;
    readonly args: Readonly<Record<string, unknown>>;
  }): Promise<ExecutorOutput | undefined>;
  /** Consulta uma chamada retida aguardando decisão pelo par `(runId, callId)`. */
  getPending(runId: string, callId: string): PendingToolCall | undefined;
  /** Consulta os argumentos efêmeros em memória de uma chamada retida (nunca persistidos). */
  getPendingArgs(runId: string, callId: string): Readonly<Record<string, unknown>> | undefined;
  /** Lista as chamadas atualmente retidas em memória aguardando decisão. */
  listPending(): readonly PendingToolCall[];
  /** Remove uma chamada retida (usado quando a decisão for resolvida ou o turno encerrado). */
  clearPending(runId: string, callId: string): boolean;
}

interface RunScopeRow extends Record<string, unknown> {
  workspace_id: string;
  bot_id: string;
  project_id: string;
  conversation_id: string;
  session_id: string;
  state: string;
  linked_to_project: boolean;
  session_matches: boolean;
  message_source: string | null;
  message_untrusted: boolean | null;
  /** Canais (#301): mensagem que chamou o turno, autor bot e se a conversa é de canal com o bot membro ativo. */
  message_id: string | null;
  message_author_bot_id: string | null;
  conversation_kind: string | null;
  channel_member_active: boolean;
}

type ScopeCheckResult =
  | { readonly ok: true; readonly scope: VerifiedRunScope }
  | { readonly ok: false; readonly reason: ScopeDenyReason; readonly workspaceId?: string };

/** Resumo criptográfico determinístico dos argumentos para vincular aprovações (#175). */
export function hashToolArgs(args: Readonly<Record<string, unknown>>): string {
  return createHash("sha256").update(auditCanonicalJson(args), "utf8").digest("hex");
}

function pendingKey(runId: string, callId: string): string {
  return `${runId.toLowerCase()}:${callId}`;
}

function safeAuditTarget(name: string): string {
  return isValidToolName(name) ? `tool:${name}` : "tool:invalid";
}

function validateArgs(
  entry: ToolCatalogEntry,
  args: unknown,
):
  | { readonly ok: true; readonly args: Record<string, unknown> }
  | { readonly ok: false; readonly reason: "invalid_args" | "args_too_large" } {
  if (!isPlainJsonObject(args)) return { ok: false, reason: "invalid_args" };
  let serialized: string;
  try {
    serialized = JSON.stringify(args);
  } catch {
    return { ok: false, reason: "invalid_args" };
  }
  if (serialized.length > (entry.maxArgsChars ?? DEFAULT_MAX_ARGS_CHARS)) {
    return { ok: false, reason: "args_too_large" };
  }
  if (entry.validateArgs) {
    let valid = false;
    try {
      valid = entry.validateArgs(args);
    } catch {
      valid = false;
    }
    if (!valid) return { ok: false, reason: "invalid_args" };
  }
  return { ok: true, args };
}

async function lookupBotWorkspace(sql: SqlExecutor, botId: string): Promise<string | undefined> {
  if (!UUID_RE.test(botId)) return undefined;
  const [row] = await sql.query<{ workspace_id: string }>("SELECT workspace_id FROM bot WHERE id = $1", [botId]);
  return row?.workspace_id;
}

async function verifyRunScope(sql: SqlExecutor, request: ToolGatewayRequest): Promise<ScopeCheckResult> {
  if (!UUID_RE.test(request.botId)) {
    return { ok: false, reason: "invalid_scope" };
  }
  if (!UUID_RE.test(request.runId) || !UUID_RE.test(request.sessionId)) {
    const workspaceId = await lookupBotWorkspace(sql, request.botId);
    return { ok: false, reason: "invalid_scope", ...(workspaceId !== undefined ? { workspaceId } : {}) };
  }

  const [row] = await sql.query<RunScopeRow>(
    `SELECT t.workspace_id,
            t.bot_id,
            t.project_id,
            t.conversation_id,
            t.session_id,
            t.state,
            EXISTS (
              SELECT 1
                FROM bot_project bp
               WHERE bp.workspace_id = t.workspace_id
                 AND bp.bot_id = $2
                 AND bp.project_id = t.project_id
                 AND bp.removed_at IS NULL
            ) AS linked_to_project,
            EXISTS (
              SELECT 1
                FROM bot_session s
               WHERE s.workspace_id = t.workspace_id
                 AND s.id = $3
                 AND s.bot_id = $2
                 AND s.project_id = t.project_id
            ) AS session_matches,
            m.source AS message_source,
            m.untrusted AS message_untrusted,
            m.id AS message_id,
            m.author_bot_id AS message_author_bot_id,
            c.kind AS conversation_kind,
            EXISTS (
              SELECT 1
                FROM channel ch
                JOIN channel_member cm
                  ON cm.workspace_id = ch.workspace_id AND cm.channel_id = ch.id AND cm.project_id = ch.project_id
               WHERE ch.workspace_id = t.workspace_id
                 AND ch.conversation_id = t.conversation_id
                 AND ch.archived_at IS NULL
                 AND cm.bot_id = $2
                 AND cm.removed_at IS NULL
            ) AS channel_member_active
       FROM bot_turn t
       LEFT JOIN conversation c
         ON c.workspace_id = t.workspace_id
        AND c.id = t.conversation_id
       LEFT JOIN message m
         ON m.workspace_id = t.workspace_id
        AND m.conversation_id = t.conversation_id
        AND m.id = t.message_id
      WHERE t.run_id = $1`,
    [request.runId, request.botId, request.sessionId],
  );

  if (!row) {
    const workspaceId = await lookupBotWorkspace(sql, request.botId);
    return { ok: false, reason: "unknown_run", ...(workspaceId !== undefined ? { workspaceId } : {}) };
  }

  const botId = request.botId.toLowerCase();
  if (row.bot_id.toLowerCase() !== botId) {
    const callerWorkspace = (await lookupBotWorkspace(sql, botId)) ?? row.workspace_id;
    return { ok: false, reason: "run_bot_mismatch", workspaceId: callerWorkspace };
  }

  if (!row.linked_to_project) {
    return { ok: false, reason: "bot_not_in_project", workspaceId: row.workspace_id };
  }

  // Canal (#301): só membro ativo de canal não arquivado age pelo turno; o vínculo com o projeto continua exigido acima.
  const inChannel = row.conversation_kind === "channel";
  if (inChannel && !row.channel_member_active) {
    return { ok: false, reason: "bot_not_in_project", workspaceId: row.workspace_id };
  }

  if (row.state !== "running") {
    return { ok: false, reason: "turn_inactive", workspaceId: row.workspace_id };
  }

  if (row.session_id.toLowerCase() !== request.sessionId.toLowerCase() || !row.session_matches) {
    return { ok: false, reason: "session_mismatch", workspaceId: row.workspace_id };
  }

  // Num canal, a mensagem de outro bot (ou um turno sem mensagem de origem, como uma continuação) é conteúdo não
  // confiável para quem foi chamado: nunca eleva permissão. A origem externa do turno que a produziu já vem em `source`.
  const fromBot = inChannel && (row.message_id === null || row.message_author_bot_id !== null);
  const dbOrigin = originFromMessage(row.message_source, Boolean(row.message_untrusted) || fromBot);
  return {
    ok: true,
    scope: {
      workspaceId: row.workspace_id.toLowerCase(),
      botId,
      projectId: row.project_id.toLowerCase(),
      conversationId: row.conversation_id.toLowerCase(),
      runId: request.runId.toLowerCase(),
      sessionId: row.session_id.toLowerCase(),
      origin: mergeOrigins(dbOrigin, request.origin),
    },
  };
}

function isHardBlockReason(reason: GatewayDenyReason): boolean {
  return (
    reason === "host_command" ||
    reason === "merge_disabled" ||
    reason === "deploy_disabled" ||
    reason === "internet_disabled"
  );
}

function parseSecretUseArgs(
  args: Readonly<Record<string, unknown>>,
):
  | { readonly ok: true; readonly purpose: SecretUsePurpose; readonly secretId?: string; readonly secretName?: string }
  | { readonly ok: false } {
  // Nunca aceitar valores secretos nos argumentos de `secret.use`.
  if (args.value !== undefined) return { ok: false };

  let purpose: SecretUsePurpose = "environment";
  if (args.purpose !== undefined) {
    if (typeof args.purpose !== "string" || !SECRET_PURPOSES.has(args.purpose as SecretUsePurpose)) {
      return { ok: false };
    }
    purpose = args.purpose as SecretUsePurpose;
  }

  let secretId: string | undefined;
  if (args.secretId !== undefined) {
    if (typeof args.secretId !== "string" || !UUID_RE.test(args.secretId)) return { ok: false };
    secretId = args.secretId.toLowerCase();
  }

  let secretName: string | undefined;
  if (args.secretName !== undefined) {
    if (typeof args.secretName !== "string" || args.secretName.includes("\0")) return { ok: false };
    const trimmed = args.secretName.trim();
    if (trimmed.length === 0 || trimmed.length > 128) return { ok: false };
    secretName = trimmed;
  }

  return {
    ok: true,
    purpose,
    ...(secretId !== undefined ? { secretId } : {}),
    ...(secretName !== undefined ? { secretName } : {}),
  };
}

/** Cria o gateway central de autorização de ferramentas do servidor. */
export function createToolGateway(opts: ToolGatewayOptions): ToolGateway {
  const catalog = opts.catalog ?? DEFAULT_TOOL_CATALOG;
  const executors = opts.executors ?? BUILTIN_EXECUTORS;
  const legacyExecute = opts.executeTool;
  const legacyLinkedPr = legacyExecute ? linkedPrRun(legacyExecute) : undefined;
  async function resolvePolicy(
    scope: VerifiedRunScope,
    toolClass: ToolClass,
    sql: SqlExecutor,
  ): Promise<BotToolPolicy> {
    const policy = opts.resolvePolicy ? await opts.resolvePolicy(scope) : EMPTY_BOT_POLICY;
    // WhatsApp: níveis do bot por conversa no projeto do turno, relidos a cada chamada (envio #289, leitura #291).
    if ((toolClass === "external_send" || toolClass === "read") && policy.whatsappLevels === undefined)
      return { ...policy, whatsappLevels: await resolveLevels(sql, scope) };
    if (toolClass !== "merge" && toolClass !== "deploy") return policy;
    const permissions = await getGitPermissions(sql, scope.workspaceId, scope.botId);
    return { ...policy, allowMerge: permissions?.allowMerge ?? false, allowDeploy: permissions?.allowDeploy ?? false };
  }
  const recordAudit = opts.recordAudit ?? appendAudit;
  const log = opts.log ?? (() => {});
  const now = opts.now ?? (() => new Date());
  const newId = opts.newId ?? (() => crypto.randomUUID());
  const pendingCalls = new Map<string, PendingToolCall>();
  const pendingArgs = new Map<string, Readonly<Record<string, unknown>>>();
  const dynamicSources = opts.dynamicTools ?? [];

  /** Entrada do catálogo fixo ou, para nomes de um prefixo dinâmico, do catálogo do projeto do turno. */
  async function lookupEntry(
    name: string,
    scopeCheck: ScopeCheckResult,
    sql: SqlExecutor,
  ): Promise<ToolCatalogEntry | ScopeDenyReason | "audit_failed" | undefined> {
    const fixed = catalog.tools.get(name);
    if (fixed) return fixed;
    const source = dynamicSources.find((d) => name.startsWith(d.prefix));
    if (!source) return undefined;
    if (!scopeCheck.ok) return scopeCheck.reason;
    try {
      return (await source.find(sql, scopeCheck.scope, name))?.entry;
    } catch {
      return "audit_failed";
    }
  }

  async function writeAudit(input: {
    readonly workspaceId: string | undefined;
    readonly botId: string;
    readonly name: string;
    readonly action:
      | "tool.denied"
      | "tool.blocked"
      | "tool.approval_required"
      | "tool.key_request_required"
      | "tool.allowed";
    readonly purpose: string;
    readonly result: "denied" | "blocked" | "allowed";
    readonly onTx?: (tx: SqlExecutor) => Promise<void>;
  }): Promise<{ readonly ok: true; readonly record?: AuditRecord } | { readonly ok: false }> {
    if (!input.workspaceId) return { ok: true };
    const botUuid = UUID_RE.test(input.botId) ? input.botId.toLowerCase() : null;
    try {
      const record = await opts.sql.transaction(async (tx) => {
        const rec = await recordAudit(tx, {
          workspaceId: input.workspaceId as string,
          actor: botUuid ? { type: "bot", id: botUuid } : { type: "system", id: "tool-gateway" },
          botId: botUuid,
          action: input.action,
          target: safeAuditTarget(input.name),
          purpose: input.purpose,
          result: input.result,
          createdAt: now(),
        });
        if (input.onTx) await input.onTx(tx);
        return rec;
      });
      return { ok: true, record };
    } catch {
      log("error", "falha ao auditar decisão do gateway de ferramentas", {
        action: input.action,
        purpose: input.purpose,
      });
      return { ok: false };
    }
  }

  async function deny(
    request: ToolGatewayRequest,
    workspaceId: string | undefined,
    reason: GatewayDenyReason,
    toolClass?: ToolClass,
    detail?: InvalidArgsDetail,
  ): Promise<GatewayDecision> {
    const blocked = isHardBlockReason(reason);
    const written = await writeAudit({
      workspaceId,
      botId: request.botId,
      name: request.name,
      action: blocked ? "tool.blocked" : "tool.denied",
      purpose: reason,
      result: blocked ? "blocked" : "denied",
    });
    if (!written.ok) {
      return { status: "denied", outcome: "denied", reason: "audit_failed", ...(toolClass ? { toolClass } : {}) };
    }
    return {
      status: "denied",
      outcome: "denied",
      reason,
      ...(toolClass ? { toolClass } : {}),
      ...(written.record ? { audit: written.record } : {}),
      ...(reason === "invalid_args" ? { result: invalidArgsResult(detail) } : {}),
    };
  }

  async function evaluate(request: ToolGatewayRequest): Promise<GatewayDecision> {
    // 1. Validar escopo no servidor primeiro (para obter workspaceId real e conferir turno/sessão/projeto).
    let scopeCheck: ScopeCheckResult;
    try {
      scopeCheck = await verifyRunScope(opts.sql, request);
    } catch {
      log("error", "falha ao verificar escopo de ferramenta no banco");
      return { status: "denied", outcome: "denied", reason: "audit_failed" };
    }
    const workspaceId = scopeCheck.ok ? scopeCheck.scope.workspaceId : scopeCheck.workspaceId;

    // 2. Conferir nome, bloqueio de comando de host e catálogo (nunca confiar no runner).
    if (!isValidToolName(request.name)) {
      return deny(request, workspaceId, "invalid_name");
    }
    if (isHostCommand(request.name)) {
      return deny(request, workspaceId, "host_command");
    }
    const found = await lookupEntry(request.name, scopeCheck, opts.sql);
    if (typeof found === "string") {
      if (found === "audit_failed") return { status: "denied", outcome: "denied", reason: "audit_failed" };
      return deny(request, workspaceId, found);
    }
    const entry = found;
    if (!entry) {
      return deny(request, workspaceId, "unknown_tool");
    }
    const toolClass = effectiveToolClass(entry);

    // 3. Validar argumentos antes de avaliar política.
    const checkedArgs = validateArgs(entry, request.args);
    if (!checkedArgs.ok) {
      return deny(request, workspaceId, checkedArgs.reason, toolClass);
    }

    // 4. Escopo de run/bot/projeto/sessão precisa estar íntegro e ativo.
    if (!scopeCheck.ok) {
      return deny(request, workspaceId, scopeCheck.reason, toolClass);
    }
    const { scope } = scopeCheck;

    // Argumento tentando apontar para outro projeto fora do escopo do turno é negado.
    if (
      typeof checkedArgs.args.projectId === "string" &&
      checkedArgs.args.projectId.trim().toLowerCase() !== scope.projectId
    ) {
      return deny(request, scope.workspaceId, "bot_not_in_project", toolClass);
    }

    // 5. Avaliar política de permissões, negativas explícitas, classes bloqueadas e origem externa.
    let policy: BotToolPolicy;
    try {
      policy = await resolvePolicy(scope, toolClass, opts.sql);
    } catch {
      return deny(request, scope.workspaceId, "missing_scope", toolClass);
    }

    let verdict = evaluateToolPolicy({
      tool: entry,
      args: checkedArgs.args,
      policy,
      origin: scope.origin,
    });

    if (verdict.action === "deny") {
      return deny(request, scope.workspaceId, verdict.reason, verdict.toolClass);
    }

    let preapprovalAudit: AuditRecord | undefined;
    const target = fixedTarget(entry.name, checkedArgs.args);
    if (verdict.action === "require_decision" && scope.origin.kind === "routine" && !scope.origin.untrusted && target) {
      try {
        preapprovalAudit = await opts.sql.transaction(async (tx) => {
          await lockAuditChain(tx, scope.workspaceId);
          const id = await coveringRule(tx, scope, entry.name, target);
          if (!id) return;
          const current = await resolvePolicy(scope, toolClass, tx);
          const decision = evaluateToolPolicy({
            tool: entry,
            args: checkedArgs.args,
            policy: current,
            origin: scope.origin,
            preapproval: { tool: entry.name, target },
          });
          if (decision.action !== "allow") return;
          return recordAudit(tx, {
            workspaceId: scope.workspaceId,
            actor: { type: "bot", id: scope.botId },
            botId: scope.botId,
            action: "routine.preapproval_used",
            target: `routine:${id}`,
            purpose: entry.name,
            result: "allowed",
          });
        });
        if (preapprovalAudit) verdict = { action: "allow", toolClass };
      } catch {
        return { status: "denied", outcome: "denied", reason: "audit_failed", toolClass };
      }
    }
    // 6. Gastos, envios fora do escopo permitido e ações sensíveis ficam retidos sem executar.
    if (verdict.action === "require_decision") {
      // Pedidos de chave (`secret.use`, #224): verificam concessão ativa e, se ausente, abrem pedido de chave
      // dedicado em vez de aprovação genérica.
      if (entry.name === "secret.use" && opts.keyRequestHook) {
        const parsed = parseSecretUseArgs(checkedArgs.args);
        if (!parsed.ok) {
          return deny(request, scope.workspaceId, "invalid_args", verdict.toolClass);
        }

        if (opts.keyRequestHook.checkGrant) {
          let existingGrant: Record<string, unknown> | null = null;
          try {
            existingGrant = await opts.keyRequestHook.checkGrant(opts.sql, {
              scope,
              purpose: parsed.purpose,
              ...(parsed.secretId !== undefined ? { secretId: parsed.secretId } : {}),
              ...(parsed.secretName !== undefined ? { secretName: parsed.secretName } : {}),
            });
          } catch {
            return deny(request, scope.workspaceId, "audit_failed", verdict.toolClass);
          }
          if (existingGrant !== null) {
            const allowedAudit = await writeAudit({
              workspaceId: scope.workspaceId,
              botId: scope.botId,
              name: entry.name,
              action: "tool.allowed",
              purpose: parsed.purpose,
              result: "allowed",
            });
            if (!allowedAudit.ok || !allowedAudit.record) {
              return { status: "denied", outcome: "denied", reason: "audit_failed", toolClass: verdict.toolClass };
            }
            return {
              status: "allowed",
              outcome: "allowed",
              toolClass: verdict.toolClass,
              result: existingGrant,
              audit: allowedAudit.record,
            };
          }
        }

        const createdAt = now().toISOString();
        const requestId = newId();
        const pendingKeyRequest: PendingKeyRequest = {
          id: requestId,
          workspaceId: scope.workspaceId,
          botId: scope.botId,
          projectId: scope.projectId,
          conversationId: scope.conversationId,
          runId: scope.runId,
          sessionId: scope.sessionId,
          callId: request.callId,
          purpose: parsed.purpose,
          ...(parsed.secretName !== undefined ? { secretName: parsed.secretName } : {}),
          ...(parsed.secretId !== undefined ? { requestedSecretId: parsed.secretId } : {}),
          createdAt,
          state: "pending",
        };
        const pending: PendingToolCall = {
          id: requestId,
          workspaceId: scope.workspaceId,
          botId: scope.botId,
          projectId: scope.projectId,
          conversationId: scope.conversationId,
          runId: scope.runId,
          sessionId: scope.sessionId,
          callId: request.callId,
          tool: entry.name,
          toolClass: verdict.toolClass,
          argsHash: hashToolArgs(checkedArgs.args),
          reason: verdict.reason,
          origin: scope.origin,
          createdAt,
          state: "pending",
        };

        const hook = opts.keyRequestHook;
        const written = await writeAudit({
          workspaceId: scope.workspaceId,
          botId: scope.botId,
          name: entry.name,
          action: "tool.key_request_required",
          purpose: parsed.purpose,
          result: "blocked",
          onTx: (tx) => hook.onPending(tx, pendingKeyRequest),
        });
        if (!written.ok || !written.record) {
          return { status: "denied", outcome: "denied", reason: "audit_failed", toolClass: verdict.toolClass };
        }

        const key = pendingKey(scope.runId, request.callId);
        pendingCalls.set(key, pending);
        return { status: "pending", toolClass: verdict.toolClass, pending, audit: written.record };
      }

      const extractedTarget = entry.extractTarget?.(checkedArgs.args) ?? undefined;
      const pending: PendingToolCall = {
        id: newId(),
        workspaceId: scope.workspaceId,
        botId: scope.botId,
        projectId: scope.projectId,
        conversationId: scope.conversationId,
        runId: scope.runId,
        sessionId: scope.sessionId,
        callId: request.callId,
        tool: entry.name,
        toolClass: verdict.toolClass,
        argsHash: hashToolArgs(checkedArgs.args),
        ...(extractedTarget !== undefined ? { target: extractedTarget } : {}),
        reason: verdict.reason,
        origin: scope.origin,
        createdAt: now().toISOString(),
        state: "pending",
      };

      const written = await writeAudit({
        workspaceId: scope.workspaceId,
        botId: scope.botId,
        name: entry.name,
        action: "tool.approval_required",
        purpose: verdict.reason,
        result: "blocked",
        ...(opts.approvalHook ? { onTx: (tx) => opts.approvalHook?.onPending(tx, pending) ?? Promise.resolve() } : {}),
      });
      if (!written.ok || !written.record) {
        return { status: "denied", outcome: "denied", reason: "audit_failed", toolClass: verdict.toolClass };
      }

      const key = pendingKey(scope.runId, request.callId);
      pendingCalls.set(key, pending);
      pendingArgs.set(key, checkedArgs.args);
      return { status: "pending", toolClass: verdict.toolClass, pending, audit: written.record };
    }

    const executor = executors.find(entry.name);
    const context: ExecutorContext = {
      scope,
      tool: entry,
      callId: request.callId,
      args: checkedArgs.args,
      sql: opts.sql,
      recordAudit,
      notify: () => opts.hub?.notify(scope.workspaceId),
      followUp: (name, args) => evaluate({ ...request, name, args }),
    };
    const allowed = (out: ExecutorOutput, audit: AuditRecord): GatewayDecision => ({
      status: "allowed",
      outcome: "allowed",
      toolClass: verdict.toolClass,
      ...(out.result !== undefined ? { result: out.result } : {}),
      ...(out.untrusted ? { untrusted: true as const } : {}),
      ...(out.untrusted && out.source !== undefined ? { source: out.source } : {}),
      audit,
    });

    // 7a. Executores que gravam a própria auditoria na transação do efeito (propostas, quadro, sugestões).
    if (executor?.audit === "self" && executor.run) {
      try {
        const out = await executor.run(context);
        if (!out.audit) throw new Error("executor_audit_missing");
        return allowed(out, out.audit);
      } catch (error) {
        if (error instanceof ExecutorDenied)
          return deny(request, scope.workspaceId, error.reason, toolClass, error.detail);
        return { status: "denied", outcome: "denied", reason: "audit_failed", toolClass };
      }
    }

    // 7b. Ferramenta local com conferência do servidor (`browser.*`: dono no controle, browser de outro turno). A recusa
    // volta ao cérebro como resultado, sem `executeLocally`, e é auditada como negada.
    if (executor?.executeLocally && executor.localGuard) {
      let refusal: Awaited<ReturnType<NonNullable<typeof executor.localGuard>>>;
      try {
        refusal = await executor.localGuard(opts.sql, { scope, name: entry.name });
      } catch {
        return { status: "denied", outcome: "denied", reason: "audit_failed", toolClass: verdict.toolClass };
      }
      if (refusal) {
        const refused = await writeAudit({
          workspaceId: scope.workspaceId,
          botId: scope.botId,
          name: entry.name,
          action: "tool.denied",
          purpose: refusal.reason,
          result: "denied",
        });
        if (!refused.ok || !refused.record) {
          return { status: "denied", outcome: "denied", reason: "audit_failed", toolClass: verdict.toolClass };
        }
        return {
          status: "allowed",
          outcome: "allowed",
          toolClass: verdict.toolClass,
          result: refusal.result,
          audit: refused.record,
        };
      }
    }

    // 7c. Permitido: gravar auditoria antes de qualquer efeito; se a auditoria falhar, nada executa.
    const written = preapprovalAudit
      ? { ok: true, record: preapprovalAudit }
      : await writeAudit({
          workspaceId: scope.workspaceId,
          botId: scope.botId,
          name: entry.name,
          action: "tool.allowed",
          purpose: "policy_allowed",
          result: "allowed",
        });
    if (!written.ok || !written.record) {
      return { status: "denied", outcome: "denied", reason: "audit_failed", toolClass: verdict.toolClass };
    }

    // O runner executa a ferramenta já autorizada (ex.: `browser.*`).
    if (executor?.executeLocally) {
      return {
        status: "allowed",
        outcome: "allowed",
        toolClass: verdict.toolClass,
        executeLocally: true,
        audit: written.record,
      };
    }

    const run =
      executor?.run ??
      (entry.name === "git.open_pr"
        ? legacyLinkedPr
        : legacyExecute
          ? async (ctx: ExecutorContext): Promise<ExecutorOutput> => {
              const result = await legacyExecute({
                scope: ctx.scope,
                tool: ctx.tool,
                callId: ctx.callId,
                args: ctx.args,
              });
              return result !== undefined ? { result } : {};
            }
          : undefined);
    if (!run) {
      return { status: "allowed", outcome: "allowed", toolClass: verdict.toolClass, audit: written.record };
    }

    try {
      return allowed(await run(context), written.record);
    } catch {
      return { status: "failed", outcome: "failed", toolClass: verdict.toolClass, audit: written.record };
    }
  }

  async function revalidate(
    request: ToolGatewayRequest,
    executor: SqlExecutor = opts.sql,
  ): Promise<GatewayRevalidationResult> {
    let scopeCheck: ScopeCheckResult;
    try {
      scopeCheck = await verifyRunScope(executor, request);
    } catch {
      return { ok: false, reason: "audit_failed" };
    }

    if (!isValidToolName(request.name)) return { ok: false, reason: "invalid_name" };
    if (isHostCommand(request.name)) return { ok: false, reason: "host_command" };
    const found = await lookupEntry(request.name, scopeCheck, executor);
    if (typeof found === "string") return { ok: false, reason: found };
    const entry = found;
    if (!entry) return { ok: false, reason: "unknown_tool" };
    const toolClass = effectiveToolClass(entry);

    const checkedArgs = validateArgs(entry, request.args);
    if (!checkedArgs.ok) return { ok: false, reason: checkedArgs.reason, toolClass };

    if (!scopeCheck.ok) return { ok: false, reason: scopeCheck.reason, toolClass };
    const { scope } = scopeCheck;

    if (
      typeof checkedArgs.args.projectId === "string" &&
      checkedArgs.args.projectId.trim().toLowerCase() !== scope.projectId
    ) {
      return { ok: false, reason: "bot_not_in_project", toolClass };
    }

    let policy: BotToolPolicy;
    try {
      policy = await resolvePolicy(scope, toolClass, executor);
    } catch {
      return { ok: false, reason: "missing_scope", toolClass };
    }

    const verdict = evaluateToolPolicy({
      tool: entry,
      args: checkedArgs.args,
      policy,
      origin: scope.origin,
    });
    if (verdict.action === "deny") {
      return { ok: false, reason: verdict.reason, toolClass: verdict.toolClass };
    }

    if (entry.name === "ade.suggest_open") {
      const input = parseSuggestion(checkedArgs.args);
      if (!input) return { ok: false, reason: "invalid_args", toolClass };
      const [repo] = await executor.query(
        `SELECT id FROM project_repo JOIN bot_project USING (workspace_id, project_id)
         WHERE workspace_id=$1 AND project_id=$2 AND repo=$3 AND bot_id=$4 AND removed_at IS NULL`,
        [scope.workspaceId, scope.projectId, input.repo, scope.botId],
      );
      if (!repo) return { ok: false, reason: "repo_not_in_project", toolClass };
    }
    return {
      ok: true,
      scope,
      tool: entry,
      toolClass: verdict.toolClass,
      args: checkedArgs.args,
      argsHash: hashToolArgs(checkedArgs.args),
    };
  }

  function asToolDecider(): ToolDecider {
    return async (call): Promise<ToolDeciderResult | undefined> => {
      const decision = await evaluate({
        botId: call.botId,
        runId: call.runId,
        sessionId: call.sessionId,
        callId: call.callId,
        name: call.name,
        args: call.args,
      });
      // Retido aguardando decisão do dono: retorna `undefined` para o canal não responder nada ainda.
      if (decision.status === "pending") return undefined;
      if (decision.status === "allowed") {
        return {
          outcome: "allowed",
          ...(decision.result !== undefined ? { result: decision.result } : {}),
          ...(decision.untrusted ? { untrusted: true as const } : {}),
          ...(decision.source !== undefined ? { source: decision.source } : {}),
          ...(decision.executeLocally ? { executeLocally: true as const } : {}),
        };
      }
      // Argumento inválido: o modelo recebe o campo e o aviso de que não foi recusa do dono (#362).
      if (decision.status === "denied" && decision.result !== undefined)
        return { outcome: decision.outcome, result: decision.result };
      return { outcome: decision.outcome };
    };
  }

  async function offeredTools(run: {
    readonly botId: string;
    readonly runId: string;
    readonly sessionId: string;
  }): Promise<ToolSpec[]> {
    try {
      const check = await verifyRunScope(opts.sql, { ...run, callId: "offer", name: "offer", args: {} });
      if (!check.ok) return [];
      const { scope } = check;
      const base = opts.resolvePolicy ? await opts.resolvePolicy(scope) : EMPTY_BOT_POLICY;
      const git = await getGitPermissions(opts.sql, scope.workspaceId, scope.botId);
      const policy: BotToolPolicy = {
        ...base,
        allowMerge: git?.allowMerge ?? false,
        allowDeploy: git?.allowDeploy ?? false,
      };
      const offered: ToolSpec[] = [];
      let size = 2;
      for (const entry of catalog.tools.values()) {
        if (offered.length >= MAX_SESSION_TOOLS) break;
        if (isHostCommand(entry.name)) continue;
        const executor = executors.find(entry.name);
        if (!executor) continue;
        const verdict = evaluateToolPolicy({ tool: entry, args: {}, policy, origin: scope.origin });
        if (verdict.action === "deny") continue;
        const spec: ToolSpec = {
          name: entry.name,
          description: executor.description,
          inputSchema: { ...executor.inputSchema },
        };
        const cost = JSON.stringify(spec).length + 1;
        if (size + cost > MAX_SESSION_TOOLS_JSON_CHARS) continue;
        size += cost;
        offered.push(spec);
      }
      // Catálogos dinâmicos do projeto do turno: a descrição e o esquema são os da própria ferramenta.
      for (const source of dynamicSources) {
        for (const tool of await source.list(opts.sql, scope)) {
          if (offered.length >= MAX_SESSION_TOOLS) break;
          const { entry } = tool;
          if (!entry.name.startsWith(source.prefix) || catalog.tools.has(entry.name)) continue;
          if (!isValidToolName(entry.name) || isHostCommand(entry.name)) continue;
          if (offered.some((o) => o.name === entry.name) || !executors.find(entry.name)) continue;
          const verdict = evaluateToolPolicy({ tool: entry, args: {}, policy, origin: scope.origin });
          if (verdict.action === "deny") continue;
          const spec: ToolSpec = {
            name: entry.name,
            description: tool.description,
            inputSchema: { ...tool.inputSchema },
          };
          const cost = JSON.stringify(spec).length + 1;
          if (size + cost > MAX_SESSION_TOOLS_JSON_CHARS) continue;
          size += cost;
          offered.push(spec);
        }
      }
      return offered;
    } catch {
      log("warn", "falha ao calcular as ferramentas do turno; nenhuma oferecida");
      return [];
    }
  }

  async function runApproved(call: {
    readonly scope: VerifiedRunScope;
    readonly tool: ToolCatalogEntry;
    readonly callId: string;
    readonly args: Readonly<Record<string, unknown>>;
  }): Promise<ExecutorOutput | undefined> {
    const executor = executors.find(call.tool.name);
    // Local (`browser.submit` aprovado): o runner executa, depois da mesma conferência do servidor.
    if (executor?.executeLocally) {
      const refusal = await executor.localGuard?.(opts.sql, { scope: call.scope, name: call.tool.name });
      return refusal ? { result: refusal.result } : { executeLocally: true };
    }
    if (!executor?.run || executor.audit !== "gateway") return undefined;
    return executor.run({
      scope: call.scope,
      tool: call.tool,
      callId: call.callId,
      args: call.args,
      sql: opts.sql,
      recordAudit,
      notify: () => opts.hub?.notify(call.scope.workspaceId),
      followUp: (name, args) =>
        evaluate({
          botId: call.scope.botId,
          runId: call.scope.runId,
          sessionId: call.scope.sessionId,
          callId: call.callId,
          name,
          args,
        }),
    });
  }

  return {
    evaluate,
    revalidate,
    asToolDecider,
    offeredTools,
    runApproved,
    getPending: (runId, callId) => pendingCalls.get(pendingKey(runId, callId)),
    getPendingArgs: (runId, callId) => pendingArgs.get(pendingKey(runId, callId)),
    listPending: () => [...pendingCalls.values()],
    clearPending: (runId, callId) => {
      const key = pendingKey(runId, callId);
      pendingArgs.delete(key);
      return pendingCalls.delete(key);
    },
  };
}
