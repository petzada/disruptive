/**
 * Política de execução de ferramentas do gateway (spec M2-07; issue #174).
 *
 * Portado e adaptado de `agentes.chat` (`packages/engine/src/tools/run-policy.ts`), aplicando as regras
 * invariantes do disruptive:
 * - Negativa explícita sempre prevalece sobre qualquer regra permissiva.
 * - Merge e deploy dependem das permissões do bot e de decisão do dono.
 * - Internet fica negada (internet emprestada por tarefa chega apenas no M4).
 * - Conteúdo externo (web, e-mail, WhatsApp) ou marcado como não confiável (`untrusted`) nunca eleva permissão
 *   nem autoriza escritas/envios automáticos.
 * - Gastos, envios externos fora do escopo permitido e ações sensíveis exigem decisão do dono (ficam retidos
 *   sem executar até que a aprovação seja decidida).
 * - WhatsApp (spec M4-03 §Regras de segurança 4; #289): o nível do bot na conversa (`whatsappLevels`) decide o envio, e
 *   `allowedExternalTargets` não vale para `whatsapp.send`.
 * - E-mail (spec M4-02 §Regras de segurança 4, 5 e 7; #287): leitura e envio só nas contas em que o bot tem acesso no
 *   projeto do turno (`mailAccounts`); `email.send` sai sem pedir só da origem do dono e com **todos** os destinatários
 *   em `allowedExternalTargets` (chaves `<conta>:<padrão>`, vindas de `mail_recipient_scope`).
 */
import { accountOf, recipientAllowed, recipientsOf } from "../mail/args.ts";
import { fixedTarget } from "../routines/preapprovals.ts";
import type { WhatsAppLevel } from "../whatsapp/scopes.ts";
import { effectiveToolClass, type ToolCatalogEntry, type ToolClass } from "./catalog.ts";
import { accessWithNeeds, isAllowedAccess } from "./scopes.ts";

export type CallOriginKind = "owner" | "routine" | "web" | "email" | "whatsapp";

/** Origem da chamada no contexto do servidor (nunca derivada dos argumentos do runner). */
export interface CallOrigin {
  readonly kind: CallOriginKind;
  /** Verdadeiro para qualquer conteúdo externo/não confiável. */
  readonly untrusted: boolean;
  /**
   * Conversa do WhatsApp que disparou o turno (spec M4-03 §Regras 3 e 4; #291), lida da `message.source` do turno
   * (`whatsapp:<chatId>` ou `whatsapp_owner:<chatId>`). Num turno de terceiro, fixa o alvo de `whatsapp.send` na
   * própria conversa; num turno do dono, é por onde a resposta volta.
   */
  readonly whatsappChatId?: string;
}

export const OWNER_ORIGIN: CallOrigin = { kind: "owner", untrusted: false };

const EXTERNAL_ORIGINS: ReadonlySet<CallOriginKind> = new Set(["web", "email", "whatsapp"]);

/** Verdadeiro quando a chamada vem de conteúdo externo (web, e-mail, WhatsApp) ou marcada como não confiável. */
export function isExternalOrigin(origin: CallOrigin): boolean {
  return origin.untrusted || EXTERNAL_ORIGINS.has(origin.kind);
}

const WHATSAPP_SOURCE_RE =
  /^(whatsapp|whatsapp_owner)(?::([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))?$/;

/**
 * Normaliza uma origem textual vinda do banco (`message.source`) para `CallOrigin`.
 *
 * WhatsApp (#291): `whatsapp[:<chatId>]` é sempre não confiável. `whatsapp_owner[:<chatId>]` é a mensagem do dono já
 * confirmada no gateway (`classifyMessageOrigin`): vale como origem do dono (`kind: "owner"`, a mesma do banco em
 * `tool_approval.origin_kind`), mas só se a linha não estiver marcada `untrusted`; marcada, cai para `whatsapp`.
 */
export function originFromMessage(source: string | null, untrusted: boolean): CallOrigin {
  const normalized = source?.trim().toLowerCase() ?? "";
  const whatsapp = WHATSAPP_SOURCE_RE.exec(normalized);
  if (whatsapp) {
    const chat = whatsapp[2] !== undefined ? { whatsappChatId: whatsapp[2] } : {};
    if (whatsapp[1] === "whatsapp_owner" && !untrusted) return { kind: "owner", untrusted: false, ...chat };
    return { kind: "whatsapp", untrusted: true, ...chat };
  }
  if (normalized === "web" || normalized === "email") {
    return { kind: normalized, untrusted: true };
  }
  if (normalized === "routine") {
    return { kind: "routine", untrusted };
  }
  if (normalized.length > 0) {
    // Qualquer outra fonte externa desconhecida é tratada como não confiável.
    return { kind: "web", untrusted: true };
  }
  return { kind: "owner", untrusted };
}

/** Combina a origem derivada do banco com a origem informada no contexto, sempre de forma conservadora. */
export function mergeOrigins(fromDb: CallOrigin, fromContext?: CallOrigin): CallOrigin {
  if (!fromContext) return fromDb;
  if (isExternalOrigin(fromDb)) return fromDb;
  if (isExternalOrigin(fromContext)) return { kind: fromContext.kind, untrusted: true };
  if (fromDb.kind === "routine" || fromContext.kind === "routine") {
    return { kind: "routine", untrusted: false };
  }
  // Dono pelo WhatsApp: mantém a conversa de origem (por onde a resposta volta).
  return fromDb.whatsappChatId !== undefined ? fromDb : OWNER_ORIGIN;
}

/** Perfil de concessões de um bot para avaliação de política no servidor. */
export interface BotToolPolicy {
  /** Conjunto de escopos/regras (`memory:read`, `tool:foo`, `deny:bar`, `deny_scope:x`, `deny_class:y`, `*`). */
  readonly grants: ReadonlySet<string>;
  readonly allowMerge?: boolean;
  readonly allowDeploy?: boolean;
  /**
   * Destinos já permitidos para envios externos por nome de ferramenta (ex.: `email.send` -> Set(["time@empresa.com"])).
   * Tudo fora deste conjunto exige decisão do dono.
   */
  readonly allowedExternalTargets?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Nível efetivo do bot por conversa do WhatsApp no projeto do turno (`whatsapp/scopes.ts`). Conversa fora do mapa é
   * `blocked`. Substitui `allowedExternalTargets` para `whatsapp.send`.
   */
  readonly whatsappLevels?: ReadonlyMap<string, WhatsAppLevel>;
  /**
   * Contas de e-mail do projeto do turno em que o bot tem acesso (`mail_bot_access` com vínculo ativo; #287), por id.
   * Conta fora do mapa: sem acesso. Para `email.send`, os destinatários permitidos ficam em
   * `allowedExternalTargets.get("email.send")` com a chave `<conta>:<padrão>` (`mailTargetKey`).
   */
  readonly mailAccounts?: ReadonlyMap<string, { readonly canRead: boolean; readonly canSend: boolean }>;
}

export const EMPTY_BOT_POLICY: BotToolPolicy = { grants: new Set() };

export type PolicyDenyReason =
  | "explicit_deny"
  | "merge_disabled"
  | "deploy_disabled"
  | "internet_disabled"
  | "missing_scope"
  | "external_untrusted"
  | "whatsapp_blocked";

export type ApprovalRequiredReason = "spend_requires_decision" | "external_send_outside_scope" | "sensitive_action";

export type PolicyVerdict =
  | { readonly action: "allow"; readonly toolClass: ToolClass }
  | { readonly action: "require_decision"; readonly toolClass: ToolClass; readonly reason: ApprovalRequiredReason }
  | { readonly action: "deny"; readonly toolClass: ToolClass; readonly reason: PolicyDenyReason };

function isExternalTargetAllowed(
  policy: BotToolPolicy,
  tool: ToolCatalogEntry,
  args: Readonly<Record<string, unknown>>,
): boolean {
  const allowed = policy.allowedExternalTargets?.get(tool.name);
  if (!allowed || allowed.size === 0) return false;
  const target = tool.extractTarget?.(args);
  if (!target) return false;
  return allowed.has(target);
}

/**
 * Envio pelo WhatsApp decidido pelo nível do bot na conversa de destino:
 * - `blocked` (ou conversa desconhecida): negado, mesmo com pré-aprovação de rotina;
 * - `draft`: decisão do dono, salvo pré-aprovação de rotina com alvo exato;
 * - `auto`: envia sem pedir a partir do dono (DM ou WhatsApp confirmado) ou com pré-aprovação de rotina. Num turno
 *   disparado por mensagem de terceiro, o alvo fica fixado na própria conversa de origem (#291): só ela sai sem pedir,
 *   e qualquer outra conversa, mesmo `auto`, pede decisão. O limite de 20 envios por hora por conversa chega aqui já
 *   aplicado (`resolveLevels` rebaixa `auto` para `draft` ao atingir o limite).
 * Sem alvo (por exemplo, ao oferecer as ferramentas da sessão), nada sai sem decisão.
 */
function whatsappSendDecision(
  policy: BotToolPolicy,
  tool: ToolCatalogEntry,
  args: Readonly<Record<string, unknown>>,
  origin: CallOrigin,
  covered: boolean,
): PolicyVerdict {
  const toolClass = "external_send";
  const target = tool.extractTarget?.(args) ?? null;
  if (target === null) return { action: "require_decision", toolClass, reason: "external_send_outside_scope" };
  const level = policy.whatsappLevels?.get(target) ?? "blocked";
  if (level === "blocked") return { action: "deny", toolClass, reason: "whatsapp_blocked" };
  if (covered) return { action: "allow", toolClass };
  if (level === "auto" && origin.kind === "owner" && !isExternalOrigin(origin)) return { action: "allow", toolClass };
  if (level === "auto" && origin.kind === "whatsapp" && origin.whatsappChatId === target)
    return { action: "allow", toolClass };
  return { action: "require_decision", toolClass, reason: "external_send_outside_scope" };
}

/**
 * Leitura de uma conversa do WhatsApp (spec M4-03 §Regras 4 e 5): `draft` ou `auto` lê; `blocked` (ou conversa
 * desconhecida) só com decisão do dono, e só quando é o dono quem pede (conteúdo externo nunca pede leitura de outra
 * conversa bloqueada). Sem alvo, decisão.
 */
function whatsappReadDecision(
  policy: BotToolPolicy,
  tool: ToolCatalogEntry,
  args: Readonly<Record<string, unknown>>,
  origin: CallOrigin,
): PolicyVerdict {
  const toolClass = "read";
  const target = tool.extractTarget?.(args) ?? null;
  if (target === null) return { action: "require_decision", toolClass, reason: "sensitive_action" };
  const level = policy.whatsappLevels?.get(target) ?? "blocked";
  if (level !== "blocked") return { action: "allow", toolClass };
  if (isExternalOrigin(origin) || origin.kind !== "owner")
    return { action: "deny", toolClass, reason: "whatsapp_blocked" };
  return { action: "require_decision", toolClass, reason: "sensitive_action" };
}

/**
 * Leitura de e-mail (`email.search`, `email.read`): só na conta em que o bot tem `canRead`. Sem conta nos argumentos
 * (ao oferecer as ferramentas da sessão), vale se o bot lê alguma conta do projeto; senão, a ferramenta nem aparece.
 */
function emailReadDecision(policy: BotToolPolicy, args: Readonly<Record<string, unknown>>): PolicyVerdict {
  const toolClass = "read";
  const accounts = policy.mailAccounts;
  const accountId = accountOf(args);
  const readable =
    accountId === null
      ? Object.keys(args).length === 0 && [...(accounts?.values() ?? [])].some((a) => a.canRead)
      : accounts?.get(accountId)?.canRead === true;
  return readable ? { action: "allow", toolClass } : { action: "deny", toolClass, reason: "missing_scope" };
}

/**
 * Envio de e-mail (spec M4-02 §Regras de segurança 4 e 5):
 * - sem `canSend` na conta: negado (sem conta nos argumentos, só aparece se o bot envia por alguma conta);
 * - origem externa (turno disparado por e-mail, web ou WhatsApp): sempre decisão, mesmo para destinatário permitido;
 * - rotina: só com pré-aprovação de alvo exato (`covered`); sem ela, decisão;
 * - dono: sem pedir só se **todos** os destinatários casam com o escopo da conta; senão, decisão com o rascunho.
 */
function emailSendDecision(
  policy: BotToolPolicy,
  tool: ToolCatalogEntry,
  args: Readonly<Record<string, unknown>>,
  origin: CallOrigin,
  covered: boolean,
): PolicyVerdict {
  const toolClass = "external_send";
  const accounts = policy.mailAccounts;
  const accountId = accountOf(args);
  if (accountId === null) {
    const sends = Object.keys(args).length === 0 && [...(accounts?.values() ?? [])].some((a) => a.canSend);
    return sends
      ? { action: "require_decision", toolClass, reason: "external_send_outside_scope" }
      : { action: "deny", toolClass, reason: "missing_scope" };
  }
  if (accounts?.get(accountId)?.canSend !== true) return { action: "deny", toolClass, reason: "missing_scope" };
  if (isExternalOrigin(origin)) return { action: "require_decision", toolClass, reason: "external_send_outside_scope" };
  if (covered) return { action: "allow", toolClass };
  const recipients = recipientsOf(args.to);
  const allowed = policy.allowedExternalTargets?.get(tool.name);
  if (
    origin.kind === "owner" &&
    recipients !== null &&
    allowed !== undefined &&
    recipients.every((address) => recipientAllowed(allowed, accountId, address))
  )
    return { action: "allow", toolClass };
  return { action: "require_decision", toolClass, reason: "external_send_outside_scope" };
}

function gitDecision(toolClass: "merge" | "deploy", origin: CallOrigin, covered: boolean): PolicyVerdict {
  if (isExternalOrigin(origin)) return { action: "deny", toolClass, reason: "external_untrusted" };
  if (covered) return { action: "allow", toolClass };
  return { action: "require_decision", toolClass, reason: "sensitive_action" };
}

/**
 * Avalia a política para uma chamada já validada no catálogo e no escopo de sessão/projeto.
 *
 * Ordem de precedência:
 * 1. Negativa explícita (ferramenta, escopo ou classe) -> `deny` (`explicit_deny`).
 * 2. Merge e deploy exigem concessão específica e decisão. Internet continua negada.
 * 3. Conferência de escopo concedido ao bot -> `deny` (`missing_scope`) se não concedido.
 * 4. Conteúdo externo/não confiável (`web`, `email`, `whatsapp` ou `untrusted`) -> nunca eleva permissão:
 *    - bloqueia `scoped_write` e `permission.request` (`external_untrusted`);
 *    - impede envio externo automático mesmo para destinos na lista permitida (exige decisão do dono).
 * 5. Classes que exigem decisão (`spend`, `sensitive`, `external_send` fora do escopo permitido) -> `require_decision`.
 * 6. Leitura, escrita no escopo (origem confiável) e envio externo dentro do escopo permitido (origem confiável) -> `allow`.
 */
export function evaluateToolPolicy(input: {
  readonly preapproval?: { tool: string; target: string };
  readonly tool: ToolCatalogEntry;
  readonly args: Readonly<Record<string, unknown>>;
  readonly policy: BotToolPolicy;
  readonly origin: CallOrigin;
}): PolicyVerdict {
  const toolClass = effectiveToolClass(input.tool);
  const access = accessWithNeeds(input.policy.grants, { ...input.tool, toolClass });

  // 1. Negativa explícita prevalece sobre qualquer outra regra.
  if (access.state === "denied") {
    return { action: "deny", toolClass, reason: "explicit_deny" };
  }
  // Conectores MCP (spec M4-01 §Regras de segurança 4): só com a regra `mcp:<slug>` do bot no projeto do turno. Nem
  // `*` nem `tool:` bastam.
  if (input.tool.scope.startsWith("mcp:") && !input.policy.grants.has(input.tool.scope)) {
    return { action: "deny", toolClass, reason: "missing_scope" };
  }

  // Vault (#358): listar o que já foi concedido não concede nada, então vale por padrão a todo bot, como as propostas
  // abaixo. Só a negativa explícita acima tira a ferramenta.
  if (input.tool.name === "vault.list") {
    if (toolClass !== "read" || input.tool.needs) return { action: "deny", toolClass, reason: "missing_scope" };
    return { action: "allow", toolClass };
  }
  if (input.tool.name === "memory.propose" || input.tool.name === "draft.create") {
    if (toolClass !== "sensitive" || input.tool.needs) return { action: "deny", toolClass, reason: "missing_scope" };
    if (input.tool.name === "memory.propose" && input.args.scope === "global" && isExternalOrigin(input.origin))
      return { action: "deny", toolClass, reason: "external_untrusted" };
    // Mesmo com origem externa, só se permite criar um cartão pendente para o dono.
    return { action: "allow", toolClass };
  }
  const covered =
    input.origin.kind === "routine" &&
    !input.origin.untrusted &&
    input.preapproval?.tool === input.tool.name &&
    input.preapproval.target === fixedTarget(input.tool.name, input.args);
  // Propor só registra um rascunho pendente. A decisão é exclusiva da API do dono.
  if (
    input.tool.name === "routine.propose" &&
    toolClass === "sensitive" &&
    !input.tool.needs &&
    input.origin.kind === "owner" &&
    !input.origin.untrusted
  )
    return { action: "allow", toolClass };
  if (input.tool.name === "routine.propose") return { action: "deny", toolClass, reason: "external_untrusted" };
  // A flag persistida é a concessão específica, mesmo sem escopos genéricos.
  if (toolClass === "merge" || toolClass === "deploy") {
    if (toolClass === "merge" && (input.tool.name !== "git.merge_pr" || !input.policy.allowMerge))
      return { action: "deny", toolClass, reason: "merge_disabled" };
    if (toolClass === "deploy" && (input.tool.name !== "deploy.trigger" || !input.policy.allowDeploy))
      return { action: "deny", toolClass, reason: "deploy_disabled" };
    return gitDecision(toolClass, input.origin, covered);
  }
  if (toolClass === "internet") return { action: "deny", toolClass, reason: "internet_disabled" };

  // 3. Sem concessão de escopo -> negado por padrão (e entrada externa nunca eleva).
  if (!isAllowedAccess(access.state)) {
    return { action: "deny", toolClass, reason: "missing_scope" };
  }

  // WhatsApp: o nível na conversa substitui a lista de destinos permitidos.
  if (input.tool.name === "whatsapp.send" && toolClass === "external_send")
    return whatsappSendDecision(input.policy, input.tool, input.args, input.origin, covered);
  if (input.tool.name === "whatsapp.read" && toolClass === "read")
    return whatsappReadDecision(input.policy, input.tool, input.args, input.origin);
  // E-mail: o acesso do bot à conta decide, e todos os destinatários precisam estar no escopo dela.
  if (input.tool.name === "email.send" && toolClass === "external_send")
    return emailSendDecision(input.policy, input.tool, input.args, input.origin, covered);
  if ((input.tool.name === "email.search" || input.tool.name === "email.read") && toolClass === "read")
    return emailReadDecision(input.policy, input.args);

  const external = isExternalOrigin(input.origin);

  // 4. Conteúdo externo nunca eleva permissão nem dispara escritas/pedidos de permissão por conta própria.
  if (external) {
    if (toolClass === "scoped_write" || input.tool.name === "permission.request") {
      return { action: "deny", toolClass, reason: "external_untrusted" };
    }
    if (toolClass === "spend") {
      return { action: "require_decision", toolClass, reason: "spend_requires_decision" };
    }
    if (toolClass === "external_send") {
      return { action: "require_decision", toolClass, reason: "external_send_outside_scope" };
    }
    if (toolClass === "sensitive") {
      return { action: "require_decision", toolClass, reason: "sensitive_action" };
    }
    return { action: "allow", toolClass };
  }

  if (covered && (toolClass === "sensitive" || toolClass === "external_send")) return { action: "allow", toolClass };
  // 5. Classes que exigem decisão do dono (nada executa enquanto faltar decisão).
  if (toolClass === "spend") {
    return { action: "require_decision", toolClass, reason: "spend_requires_decision" };
  }
  if (toolClass === "sensitive") {
    return { action: "require_decision", toolClass, reason: "sensitive_action" };
  }
  if (toolClass === "external_send") {
    if (input.origin.kind === "routine" || !isExternalTargetAllowed(input.policy, input.tool, input.args)) {
      return { action: "require_decision", toolClass, reason: "external_send_outside_scope" };
    }
    return { action: "allow", toolClass };
  }

  // 6. Leitura ou escrita no escopo, com concessão válida e origem confiável.
  return { action: "allow", toolClass };
}
