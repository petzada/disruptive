/**
 * Avaliação de escopos e precedência de negativas (spec M2-07; issue #174).
 *
 * Portado e reduzido de `agentes.chat` (`packages/engine/src/tools/scopes.ts` e `permission.ts`), sem
 * multi-tenant, conectores externos, telemetria nem marcas.
 *
 * Precedência fixa (negativa explícita sempre vence):
 * 1. `deny:<tool>` (negativa por ferramenta)
 * 2. `deny_scope:<scope>` (negativa por escopo)
 * 3. `deny_class:<class>` (negativa por classe)
 * 4. `tool:<tool>` (permissão explícita por ferramenta)
 * 5. `<scope>` (permissão explícita por escopo)
 * 6. Escopo de escrita que implica leitura (`impliedByWrite`)
 * 7. `*` (curinga geral, que nunca cobre escopos em `NOT_IN_ALL` nem envios externos)
 * 8. Caso contrário: `off` (negado por padrão).
 */
import type { ToolCatalogEntry, ToolClass } from "./catalog.ts";

export interface BuiltinScopeInfo {
  readonly label: string;
  readonly description: string;
  readonly sensitive?: boolean;
}

/** Escopos nativos conhecidos pelo servidor. */
export const BUILTIN_SCOPES: Readonly<Record<string, BuiltinScopeInfo>> = {
  "memory:read": { label: "Ler memória", description: "Pesquisar lembranças no escopo do projeto." },
  "memory:write": { label: "Gravar memória", description: "Registrar lembranças no escopo do projeto." },
  "files:read": { label: "Ler arquivos", description: "Ler arquivos do projeto." },
  "files:write": { label: "Editar arquivos", description: "Criar e alterar arquivos do projeto." },
  "ade:suggest": { label: "Sugerir abertura na ADE", description: "Criar cartões para repositórios do projeto." },
  "git:read": { label: "Ler git", description: "Consultar estado de repositórios do projeto." },
  "git:write": { label: "Escrever git", description: "Enviar branch e abrir PR nos repositórios do projeto." },
  "skills:read": {
    label: "Ler skills",
    description: "Ler as skills ligadas ao bot (concedido quando o bot tem skills ativas).",
  },
  "issues:read": { label: "Ler tarefas", description: "Listar tarefas do projeto." },
  "issues:write": { label: "Atualizar tarefas", description: "Criar e atualizar tarefas do projeto." },
  "email:read": {
    label: "Ler e-mail",
    description:
      "Procurar e ler mensagens das contas de e-mail em que o bot tem leitura (concedido pelo acesso à conta).",
  },
  "email:send": { label: "Enviar e-mail", description: "Enviar e-mail para destinatários externos.", sensitive: true },
  "whatsapp:read": {
    label: "Ler WhatsApp",
    description: "Listar e ler conversas do WhatsApp onde o bot tem nível rascunho ou automático.",
  },
  "whatsapp:send": {
    label: "Enviar WhatsApp",
    description: "Enviar mensagens de WhatsApp para contatos externos.",
    sensitive: true,
  },
  "spend:execute": { label: "Gastos", description: "Executar ações pagas ou com cobrança.", sensitive: true },
  "vault:use": { label: "Usar segredos", description: "Usar segredos autorizados do Vault.", sensitive: true },
  "permissions:request": {
    label: "Pedir permissão",
    description: "Solicitar ao dono a ativação de um escopo ausente.",
    sensitive: true,
  },
  "git:merge": { label: "Merge", description: "Fazer merge de PRs (desligado no M2).", sensitive: true },
  "deploy:execute": { label: "Deploy", description: "Disparar deploy (desligado no M2).", sensitive: true },
  "browser:use": {
    label: "Usar browser",
    description: "Abrir e operar o browser do bot na VPS, com perfil próprio e saída pelo proxy.",
    sensitive: true,
  },
  "internet:browse": {
    label: "Internet",
    description: "Acessar internet (negado no M2; internet emprestada no M4).",
    sensitive: true,
  },
};

export const ALL_TOOLS = "*";
export const toolAllowScope = (name: string) => `tool:${name}`;
export const toolDenyScope = (name: string) => `deny:${name}`;
export const scopeDenyScope = (scope: string) => `deny_scope:${scope}`;
export const classDenyScope = (toolClass: ToolClass) => `deny_class:${toolClass}`;

/**
 * Escopos que o curinga `*` nunca cobre: gastos, envios externos, segredos, merge, deploy, internet e
 * pedidos de permissão. Precisam sempre de concessão explícita (e ainda passam pela política de decisão).
 */
export const NOT_IN_ALL: ReadonlySet<string> = new Set([
  "spend:execute",
  "email:send",
  "whatsapp:send",
  "vault:use",
  "permissions:request",
  "git:merge",
  "deploy:execute",
  "internet:browse",
  // Browser do bot (M4-05): só com concessão explícita no projeto.
  "browser:use",
]);

export type AccessState = "granted" | "inherited" | "denied" | "off";

export const isAllowedAccess = (state: AccessState): boolean => state === "granted" || state === "inherited";

export const isBuiltinScope = (scope: string): boolean => Object.hasOwn(BUILTIN_SCOPES, scope);

/** Escrita no escopo implica leitura correspondente (`memory:write` -> `memory:read`, etc.). */
export function impliedByWrite(scope: string): string | null {
  const match = /^(memory|files|git|issues):read$/.exec(scope);
  return match ? `${match[1]}:write` : null;
}

/** Chave normalizada de concessão/negativa dentro do conjunto de regras do bot. */
export function grantKey(scope: string): string {
  return scope.trim();
}

export interface ScopeTarget {
  readonly name: string;
  readonly scope: string;
  readonly toolClass?: ToolClass;
}

/**
 * Calcula o acesso efetivo de um bot a uma ferramenta a partir do conjunto de regras concedidas/negadas.
 * Negativa explícita (por ferramenta, escopo ou classe) sempre vence qualquer regra permissiva.
 */
export function toolAccess(grants: ReadonlySet<string>, tool: ScopeTarget): AccessState {
  if (grants.has(grantKey(toolDenyScope(tool.name)))) return "denied";
  if (tool.scope && grants.has(grantKey(scopeDenyScope(tool.scope)))) return "denied";
  if (tool.toolClass && grants.has(grantKey(classDenyScope(tool.toolClass)))) return "denied";

  if (grants.has(grantKey(toolAllowScope(tool.name)))) return "granted";
  if (tool.scope && grants.has(grantKey(tool.scope))) return "granted";

  const writeScope = impliedByWrite(tool.scope);
  if (writeScope && !grants.has(grantKey(scopeDenyScope(writeScope))) && grants.has(grantKey(writeScope))) {
    return "inherited";
  }

  if (grants.has(grantKey(ALL_TOOLS)) && !NOT_IN_ALL.has(tool.scope)) {
    return "inherited";
  }

  return "off";
}

/** Avalia a ferramenta e, se existir, a dependência `needs`: a primeira recusa decide. */
export function accessWithNeeds(
  grants: ReadonlySet<string>,
  tool: Pick<ToolCatalogEntry, "name" | "scope" | "toolClass" | "needs">,
): { readonly state: AccessState; readonly of: ScopeTarget } {
  const own = toolAccess(grants, tool);
  if (tool.needs && isAllowedAccess(own)) {
    return { state: toolAccess(grants, tool.needs), of: tool.needs };
  }
  return { state: own, of: tool };
}

/** Lista escopos nativos que ainda faltam para um bot (base para `permission.request`, sem elevar permissão). */
export function missingBuiltinScopes(grants: ReadonlySet<string>): string[] {
  const all = grants.has(grantKey(ALL_TOOLS));
  const missing: string[] = [];
  for (const scope of Object.keys(BUILTIN_SCOPES)) {
    if (grants.has(grantKey(scopeDenyScope(scope)))) continue;
    if (grants.has(grantKey(scope))) continue;
    const write = impliedByWrite(scope);
    if (write && grants.has(grantKey(write))) continue;
    if (all && !NOT_IN_ALL.has(scope)) continue;
    missing.push(scope);
  }
  return missing;
}
