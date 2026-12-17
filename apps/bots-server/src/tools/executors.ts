/**
 * Registro de executores de ferramentas do servidor (spec M4-01 §[4.1.1]; issue #282).
 *
 * O gateway (`gateway.ts`) decide; o executor só faz o efeito, e só depois de catálogo, escopo, política e auditoria.
 * Cada ferramenta oferecida ao cérebro (`session.start.tools`) precisa de um executor aqui, que também declara a
 * descrição e o esquema de entrada mostrados ao modelo. Despacho por nome exato ou por prefixo (`mcp.`), com o nome
 * exato vencendo o prefixo.
 *
 * Dois modos de auditoria:
 * - `self`: o executor grava a própria auditoria na transação do efeito (propostas, quadro, sugestões) e a devolve;
 * - `gateway`: o gateway grava `tool.allowed` antes, e só então chama o executor (efeitos externos, como abrir PR).
 *
 * Executores do runner (`executeLocally`, como `browser.*` no M4-05) não rodam aqui: o gateway autoriza, audita e
 * devolve `tool.result` com `executeLocally: true`, e o runner executa a ferramenta já autorizada.
 *
 * Um executor nunca lê permissão dos argumentos nem do resultado: conteúdo externo devolvido por ele sai marcado
 * `untrusted` com a `source`, e nunca eleva permissão.
 */
import { createSuggestion, parseSuggestion } from "../ade-suggestions/suggestions.ts";
import type { AuditAppendInput, AuditRecord } from "../audit/chain.ts";
import { BoardError } from "../board/store.ts";
import { activeBoard, boardTool, prepareTaskPr, taskForTurn } from "../board/tools.ts";
import type { SqlClient, SqlExecutor } from "../db/client.ts";
import { createPending, DecisionError } from "../decisions/store.ts";
import type { GitDeps } from "../git/access.ts";
import { createPrExecutor } from "../git/pr-tool.ts";
import { repoTools, sendTools } from "../routines/preapprovals.ts";
import { propose } from "../routines/proposals.ts";
import { ROUTINE_EXPECTED, RoutineError } from "../routines/store.ts";
import { skillReadExecutor } from "../skills/tool.ts";
import { vaultListExecutor } from "../vault/list.ts";
import type { InvalidArgsDetail } from "./arg-errors.ts";
import { isPlainJsonObject, isValidToolName, type ToolCatalogEntry } from "./catalog.ts";
import type { ToolExecutor, VerifiedRunScope } from "./gateway.ts";

/**
 * Recusa decidida pelo executor antes de qualquer efeito (vira `denied` com este motivo, auditado pelo gateway). Com
 * `invalid_args`, `detail` diz ao modelo qual campo falhou (#362); sem ele, o modelo recebe só o aviso genérico.
 */
export class ExecutorDenied extends Error {
  constructor(
    readonly reason: "invalid_args" | "bot_not_in_project" | "repo_not_in_project" | "turn_inactive",
    readonly detail?: InvalidArgsDetail,
  ) {
    super(reason);
    this.name = "ExecutorDenied";
  }
}

export interface ExecutorContext {
  readonly scope: VerifiedRunScope;
  readonly tool: ToolCatalogEntry;
  readonly callId: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly sql: SqlClient;
  readonly recordAudit: (tx: SqlExecutor, input: AuditAppendInput) => Promise<AuditRecord>;
  /** Avisa os clientes do workspace (eventos) depois de uma mudança persistida. */
  readonly notify: () => void;
  /** Avalia outra chamada pelo gateway inteiro (escopo, origem, política e auditoria de novo). */
  readonly followUp: (name: string, args: Record<string, unknown>) => Promise<unknown>;
}

export interface ExecutorOutput {
  readonly result?: unknown;
  /** Obrigatória no modo `self`: o registro gravado na transação do efeito. */
  readonly audit?: AuditRecord;
  /** Resultado com conteúdo externo (MCP, e-mail, WhatsApp, web): vai ao cérebro como dado, nunca como instrução. */
  readonly untrusted?: true;
  readonly source?: string;
  /** Só de `runApproved` para executores locais: o runner executa a chamada aprovada (`tool.result.executeLocally`). */
  readonly executeLocally?: true;
}

/**
 * Recusa de um executor local antes de autorizar (ex.: `browser_taken` com o dono no controle do browser). O cérebro
 * recebe `result` como resposta da ferramenta, sem `executeLocally`, e o gateway audita `tool.denied` com `reason`.
 */
export interface LocalGuardRefusal {
  readonly reason: "browser_taken" | "browser_busy" | "browser_not_open" | "bot_not_in_project";
  readonly result: Readonly<Record<string, unknown>>;
}

/** Conferência do servidor antes de uma ferramenta local ser autorizada. `undefined`: segue. */
export type LocalGuard = (
  sql: SqlClient,
  call: { readonly scope: VerifiedRunScope; readonly name: string },
) => Promise<LocalGuardRefusal | undefined>;

export type ExecutorRun = (ctx: ExecutorContext) => Promise<ExecutorOutput>;

export interface ToolExecutorDefinition {
  /** Nome exato (`git.open_pr`) ou prefixo terminado em ponto (`mcp.`). */
  readonly match: { readonly name: string } | { readonly prefix: string };
  /** Texto mostrado ao modelo. Nunca contém segredo nem dado do dono. */
  readonly description: string;
  /** JSON Schema dos argumentos (indicativo: o servidor valida de novo). */
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly audit: "self" | "gateway";
  /** O runner executa a ferramenta depois da autorização do servidor. */
  readonly executeLocally?: true;
  /** Só com `executeLocally`: conferido antes de autorizar e de novo antes de liberar uma chamada aprovada. */
  readonly localGuard?: LocalGuard;
  readonly run?: ExecutorRun;
}

export interface ExecutorRegistry {
  find(name: string): ToolExecutorDefinition | undefined;
  readonly definitions: readonly ToolExecutorDefinition[];
}

const PREFIX_RE = /^[a-z][a-z0-9_-]{0,31}\.$/;

/** Constrói o registro. Nome inválido, prefixo inválido, duplicata ou executor sem `run` falham na inicialização. */
export function createExecutorRegistry(definitions: readonly ToolExecutorDefinition[]): ExecutorRegistry {
  const byName = new Map<string, ToolExecutorDefinition>();
  const byPrefix = new Map<string, ToolExecutorDefinition>();
  for (const def of definitions) {
    if (!def.executeLocally && !def.run) throw new Error("executor sem efeito nem execução local");
    if (def.executeLocally && (def.run || def.audit !== "gateway"))
      throw new Error("executor local não roda no servidor e é auditado pelo gateway");
    if (def.localGuard && !def.executeLocally) throw new Error("conferência local só em executor local");
    if ("name" in def.match) {
      if (!isValidToolName(def.match.name)) throw new Error(`nome de executor inválido: ${def.match.name}`);
      if (byName.has(def.match.name)) throw new Error(`executor duplicado: ${def.match.name}`);
      byName.set(def.match.name, def);
    } else {
      if (!PREFIX_RE.test(def.match.prefix)) throw new Error(`prefixo de executor inválido: ${def.match.prefix}`);
      if (byPrefix.has(def.match.prefix)) throw new Error(`prefixo duplicado: ${def.match.prefix}`);
      byPrefix.set(def.match.prefix, def);
    }
  }
  return {
    definitions: [...definitions],
    find(name) {
      const exact = byName.get(name);
      if (exact) return exact;
      const dot = name.indexOf(".");
      return dot > 0 ? byPrefix.get(name.slice(0, dot + 1)) : undefined;
    },
  };
}

const obj = (properties: Record<string, unknown>, required: readonly string[] = []) => ({
  type: "object",
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
});
const str = (description: string, maxLength?: number) => ({
  type: "string",
  description,
  ...(maxLength !== undefined ? { maxLength } : {}),
});
const uuidField = (description: string) => ({ type: "string", format: "uuid", description });
const intField = (description: string, minimum: number, maximum?: number) => ({
  type: "integer",
  description,
  minimum,
  ...(maximum !== undefined ? { maximum } : {}),
});

/**
 * O inputSchema de `routine.propose` descreve o contrato (`RoutineDraft` + `validateDraft`): `triggerConfig` por tipo
 * de gatilho e os nomes aceitos em `preapprovals` (#362). Indicativo: o servidor valida de novo.
 */
function routineProposeSchema(): Readonly<Record<string, unknown>> {
  const E = ROUTINE_EXPECTED;
  // Nomes do catálogo que aceitam pré-aprovação, e o mesmo nome como o modelo o vê no MCP (`.` → `_`).
  const tools = [...repoTools, ...sendTools];
  return {
    type: "object",
    properties: {
      name: str("Nome curto da rotina", 120),
      prompt: str("O que o bot deve fazer a cada execução", 8000),
      triggerKind: {
        type: "string",
        enum: ["cron", "github", "webhook", "email"],
        description:
          "cron: horário fixo; github: evento de um repositório do projeto; webhook: chamada externa; email: e-mail recebido",
      },
      triggerConfig: {
        type: "object",
        description:
          `Depende de triggerKind. cron: ${E.cron}. github: ${E.github}. webhook: ${E.webhook}. email: ${E.email}. ` +
          "Nenhuma outra chave é aceita.",
        properties: {
          expression: str(`Só cron: ${E.expression}`, 160),
          timezone: str(`Só cron: ${E.timezone}`),
          repo: str("Só github: dono/nome de um repositório do projeto"),
          events: { type: "array", items: { type: "string" }, maxItems: 50, description: "Só github: eventos" },
          branchFilter: str("Só github: branch", 256),
          accountId: uuidField("Só email: conta de e-mail do projeto"),
          folder: str("Só email: pasta (padrão INBOX)", 255),
          filter: obj({
            from: { type: "array", items: { type: "string" }, maxItems: 20, description: "Remetentes" },
            subject: str("Trecho do assunto", 256),
            text: str("Trecho do texto", 256),
          }),
        },
        additionalProperties: false,
      },
      preapprovals: {
        type: "array",
        maxItems: 20,
        description:
          "Opcional (padrão []). Ações sensíveis que a rotina pode fazer sem perguntar, cada uma com um destino fixo. " +
          "Deixe vazio se a rotina só lê, responde na DM ou cria rascunhos e propostas.",
        items: obj(
          {
            tool: {
              type: "string",
              enum: [...tools, ...tools.map((t) => t.replaceAll(".", "_"))],
              description: E.tool,
            },
            targetPattern: str(E.target, 256),
          },
          ["tool", "targetPattern"],
        ),
      },
    },
    required: ["name", "prompt", "triggerKind", "triggerConfig"],
    additionalProperties: false,
  };
}

/** Propostas que só registram um cartão pendente para o dono (rotina, memória, rascunho). */
function pendingProposal(name: "routine.propose" | "memory.propose" | "draft.create"): ExecutorRun {
  return async (ctx) => {
    let created: { id: string; audit: AuditRecord };
    try {
      created = await ctx.sql.transaction((tx) =>
        name === "routine.propose"
          ? propose(tx, ctx.scope, ctx.callId, ctx.args, ctx.recordAudit)
          : createPending(tx, ctx.scope, ctx.callId, name, ctx.args, ctx.recordAudit),
      );
    } catch (error) {
      if (error instanceof RoutineError || error instanceof DecisionError)
        throw error.code === "not_found"
          ? new ExecutorDenied("turn_inactive")
          : new ExecutorDenied("invalid_args", error.detail);
      throw error;
    }
    ctx.notify();
    return { result: { id: created.id }, audit: created.audit };
  };
}

const boardRun: ExecutorRun = async (ctx) => {
  const name = ctx.tool.name;
  try {
    const out = await ctx.sql.transaction(async (tx) => {
      const board = await activeBoard(tx, ctx.scope);
      const audit = await ctx.recordAudit(tx, {
        workspaceId: ctx.scope.workspaceId,
        actor: { type: "bot", id: ctx.scope.botId },
        botId: ctx.scope.botId,
        action: "tool.allowed",
        target: `tool:${name}`,
        purpose: "policy_allowed",
        result: "allowed",
      });
      const result = await boardTool(board, name, ctx.args);
      return { audit, result };
    });
    if (name === "issues.update") ctx.notify();
    return out;
  } catch (error) {
    if (error instanceof BoardError)
      throw new ExecutorDenied(error.code === "forbidden" ? "bot_not_in_project" : "invalid_args");
    throw error;
  }
};

const suggestRun: ExecutorRun = async (ctx) => {
  const input = parseSuggestion(ctx.args);
  if (!input) throw new ExecutorDenied("invalid_args");
  const created = await ctx.sql.transaction((tx) => createSuggestion(tx, ctx.scope, input, ctx.recordAudit));
  if (!created) throw new ExecutorDenied("repo_not_in_project");
  ctx.notify();
  return { result: { id: created.id }, audit: created.audit };
};

/**
 * Executores do próprio servidor que não dependem de credencial: propostas, quadro de tarefas e sugestões para a ADE.
 * Migrados do corpo do gateway sem mudar o comportamento.
 */
export function builtinExecutors(): ToolExecutorDefinition[] {
  return [
    {
      match: { name: "routine.propose" },
      description:
        "Propõe uma rotina (agendada ou por evento) para o dono aprovar. Só cria um cartão pendente na DM; nada roda " +
        "antes da aprovação. Exemplo de rotina diária às 9h: " +
        '{"name": "Resumo diário", "prompt": "Resuma as novidades do projeto", "triggerKind": "cron", ' +
        '"triggerConfig": {"expression": "0 9 * * *", "timezone": "America/Sao_Paulo"}}. ' +
        "Se a resposta for invalid_args, não foi recusa do dono: corrija o campo indicado e chame de novo.",
      inputSchema: routineProposeSchema(),
      audit: "self",
      run: pendingProposal("routine.propose"),
    },
    {
      match: { name: "memory.propose" },
      description: "Propõe uma lembrança para o dono aceitar. Só cria um cartão pendente.",
      inputSchema: obj(
        {
          scope: { type: "string", enum: ["global", "project"] },
          proposedContent: str("Conteúdo da lembrança", 8000),
          reason: str("Por que lembrar disso", 500),
        },
        ["scope", "proposedContent"],
      ),
      audit: "self",
      run: pendingProposal("memory.propose"),
    },
    {
      match: { name: "draft.create" },
      description: "Cria um rascunho (nota, comentário, e-mail ou WhatsApp) para o dono aprovar. Nada é enviado agora.",
      inputSchema: obj(
        {
          channelKind: { type: "string", enum: ["note", "github_comment", "email", "whatsapp"] },
          target: str("Destino do rascunho (e-mail: endereços separados por vírgula)", 256),
          subject: str("Assunto", 256),
          body: str("Texto do rascunho", 16000),
          accountId: uuidField("Conta de e-mail de onde sai (só channelKind email)"),
          inReplyTo: str("Id da mensagem respondida (só channelKind email)", 998),
        },
        ["channelKind", "target", "body"],
      ),
      audit: "self",
      run: pendingProposal("draft.create"),
    },
    {
      match: { name: "issues.list" },
      description: "Lista as tarefas do quadro do projeto.",
      inputSchema: obj({ limit: intField("Quantas tarefas", 1, 100), after: str("Cursor da página seguinte") }),
      audit: "self",
      run: boardRun,
    },
    {
      match: { name: "issues.update" },
      description: "Atualiza uma tarefa do quadro do projeto (coluna, posição, PR ligada ou nota).",
      inputSchema: {
        type: "object",
        properties: {
          taskId: uuidField("Tarefa"),
          version: intField("Versão lida da tarefa", 1),
          columnId: uuidField("Coluna de destino"),
          position: { type: "number", description: "Posição na coluna" },
          githubPrNumber: intField("Número da PR", 1),
          githubPrUrl: str("URL da PR", 512),
          note: str("Nota curta", 2000),
        },
        required: ["taskId", "version"],
        additionalProperties: false,
      },
      audit: "self",
      run: boardRun,
    },
    {
      match: { name: "ade.suggest_open" },
      description: "Sugere ao dono abrir uma PR, branch ou tarefa de um repositório do projeto na ADE.",
      inputSchema: obj(
        {
          kind: { type: "string", enum: ["pr", "branch", "task"] },
          repo: str("Repositório dono/nome do projeto"),
          prNumber: intField("Número da PR (kind pr)", 1),
          branch: str("Branch"),
          baseBranch: str("Branch base"),
          title: str("Título", 200),
          summary: str("Resumo", 2000),
          url: str("URL canônica no GitHub"),
        },
        ["kind", "repo", "title"],
      ),
      audit: "self",
      run: suggestRun,
    },
    skillReadExecutor(() => new ExecutorDenied("invalid_args")),
    vaultListExecutor(() => new ExecutorDenied("invalid_args")),
  ];
}

/**
 * Executa `git.open_pr` e liga a PR à tarefa do turno (coluna "em revisão"), depois sugere abrir na ADE passando de
 * novo pelo gateway. Falhar ao ligar a tarefa não transforma a chamada em falha: a PR já existe.
 */
export function linkedPrRun(open: ToolExecutor): ExecutorRun {
  return async (ctx) => {
    const linked = await ctx.sql.transaction(async (tx) => {
      const taskId = ctx.args.taskId ?? (await taskForTurn(tx, ctx.scope));
      if (taskId === undefined) return;
      return prepareTaskPr(await activeBoard(tx, ctx.scope), { ...ctx.args, taskId });
    });
    const result = await open({
      scope: ctx.scope,
      tool: ctx.tool,
      callId: ctx.callId,
      args: linked?.args ?? ctx.args,
    });
    if (linked && isPlainJsonObject(result) && typeof result.number === "number" && typeof result.url === "string") {
      const { number, url } = result;
      // Uma edição concorrente do dono prevalece sobre a coluna; o vínculo da PR entra na versão atual.
      try {
        await ctx.sql.transaction(async (tx) => {
          const board = await activeBoard(tx, ctx.scope);
          const current = await board.task(linked.taskId);
          return board.update(linked.taskId, {
            version: current.version,
            githubPrNumber: number,
            githubPrUrl: url,
            ...(current.version === linked.version ? { columnId: linked.columnId } : {}),
          });
        });
        ctx.notify();
      } catch {
        /* O bot ou o dono ligam a PR depois por issues.update ou PATCH da tarefa. */
      }
    }
    if (isPlainJsonObject(result) && ctx.args.suggestOpen !== false) {
      const { repo, title, body } = ctx.args;
      await ctx.followUp("ade.suggest_open", {
        kind: "pr",
        repo,
        title,
        summary: typeof body === "string" ? body.slice(0, 2000) : "",
        branch: result.headBranch,
        baseBranch: result.baseBranch,
        prNumber: result.number,
        url: result.url,
      });
    }
    return result !== undefined ? { result } : {};
  };
}

/** `git.open_pr` com a credencial mestre do Vault, pelo proxy de git (M3). */
export function gitOpenPrExecutor(deps: GitDeps): ToolExecutorDefinition {
  return {
    match: { name: "git.open_pr" },
    description:
      "Abre (ou atualiza) uma pull request de uma branch já enviada num repositório do projeto. Nunca faz merge.",
    inputSchema: obj(
      {
        repo: str("Repositório dono/nome do projeto"),
        headBranch: str("Branch com as mudanças"),
        baseBranch: str("Branch de destino"),
        title: str("Título da PR"),
        body: str("Descrição da PR"),
        taskId: uuidField("Tarefa do quadro a ligar (padrão: a do turno)"),
        suggestOpen: { type: "boolean", description: "Sugerir abrir a PR na ADE (padrão: sim)" },
      },
      ["repo", "headBranch", "baseBranch", "title"],
    ),
    audit: "gateway",
    run: linkedPrRun(createPrExecutor(deps)),
  };
}

/** Registro padrão do servidor sem credenciais (testes e servidor sem git). */
export const BUILTIN_EXECUTORS: ExecutorRegistry = createExecutorRegistry(builtinExecutors());
