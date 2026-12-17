/**
 * Erros de argumento devolvidos ao modelo (#362). Quando uma ferramenta recusa os argumentos (`invalid_args`), o modelo
 * recebe qual campo falhou, o que se esperava e o aviso de que isso não foi uma recusa do dono, para corrigir e tentar
 * de novo. O texto é sempre do servidor: nunca ecoa o valor recebido, segredo ou conteúdo externo.
 */

export type ArgProblem = "missing" | "unexpected" | "invalid";

export interface InvalidArgsDetail {
  /** Caminho do campo (`triggerConfig.expression`, `preapprovals[0].tool`), só com nomes e índices seguros. */
  readonly field: string;
  readonly problem: ArgProblem;
  /** O que o contrato aceita, escrito pelo servidor. */
  readonly expected?: string;
}

const KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const MAX_DEPTH = 6;

/** Monta `a.b[0].c` a partir de um caminho, parando no primeiro trecho que não seja nome simples ou índice. */
export function fieldPath(path: readonly unknown[]): string {
  let out = "";
  for (const segment of path.slice(0, MAX_DEPTH)) {
    if (typeof segment === "number" && Number.isSafeInteger(segment) && segment >= 0) out += `[${segment}]`;
    else if (typeof segment === "string" && KEY.test(segment)) out += out ? `.${segment}` : segment;
    else break;
  }
  return out || "args";
}

interface IssueNode {
  readonly _tag?: unknown;
  readonly path?: unknown;
  readonly issue?: unknown;
  readonly issues?: unknown;
}

const isNode = (value: unknown): value is IssueNode => typeof value === "object" && value !== null;

/**
 * Lê o primeiro campo que falhou num erro do Effect Schema (`SchemaError.issue`), sem usar a mensagem (que pode citar o
 * valor recebido). `undefined` se o erro não tiver a forma esperada.
 */
export function schemaIssueDetail(error: unknown): InvalidArgsDetail | undefined {
  if (!isNode(error) || !isNode((error as { issue?: unknown }).issue)) return undefined;
  const path: unknown[] = [];
  let node: unknown = (error as { issue: unknown }).issue;
  for (let guard = 0; guard < 64 && isNode(node); guard++) {
    if (node._tag === "Pointer" && Array.isArray(node.path)) path.push(...node.path);
    if (node._tag === "MissingKey") return { field: fieldPath(path), problem: "missing" };
    if (node._tag === "UnexpectedKey") return { field: fieldPath(path), problem: "unexpected" };
    if (isNode(node.issue)) node = node.issue;
    else if (Array.isArray(node.issues) && node.issues.length > 0) node = node.issues[0];
    else break;
  }
  return { field: fieldPath(path), problem: "invalid" };
}

const PROBLEM_TEXT: Record<ArgProblem, string> = {
  missing: "campo obrigatório ausente",
  unexpected: "campo não aceito por esta ferramenta",
  invalid: "valor fora do formato aceito",
};

/**
 * O resultado de `tool.result` (`outcome: "denied"`) para argumentos inválidos. Motivo estável (`invalid_args`) e uma
 * mensagem curta, em pt-BR, que deixa claro que não foi o dono quem recusou.
 */
export function invalidArgsResult(detail?: InvalidArgsDetail): Record<string, unknown> {
  const where = detail ? ` em "${detail.field}" (${PROBLEM_TEXT[detail.problem]})` : "";
  const expected = detail?.expected ? ` Esperado: ${detail.expected}.` : "";
  return {
    error: "invalid_args",
    ...(detail ? { field: detail.field, problem: detail.problem } : {}),
    ...(detail?.expected ? { expected: detail.expected } : {}),
    ownerDecision: false,
    message:
      `Argumentos inválidos${where}.${expected} Isto não foi uma recusa do dono: nada foi criado nem enviado. ` +
      "Corrija os argumentos conforme o inputSchema e chame a ferramenta de novo.",
  };
}
