/**
 * Menções e roteamento de uma mensagem de canal (spec M4-07 §[4.7.1]; issue #301).
 *
 * - `findMentions` resolve `@nome` no servidor contra os membros ativos do canal, na ordem em que aparecem, sem
 *   repetir e no máximo {@link MAX_CALLED}. Nomes mais longos vencem (`@Dev Bot` antes de `@Dev`). Um `@` colado numa
 *   palavra (`a@b.com`) e o texto em blocos de código não contam.
 * - `routeChannelMessage` aplica a ordem: menção explícita pula o roteador; sem menção, uma mensagem do dono vai ao
 *   roteador ({@link ChannelRouter}). Uma mensagem de bot só chama por menção explícita, nunca pelo roteador.
 * - O roteador padrão desta issue é {@link rulesRouter}: chama um bot só quando a mensagem começa com o nome dele como
 *   vocativo (`Tess, revisa isso`). Qualquer outra coisa não chama ninguém, e a tela sugere mencionar. O Jev e o Haiku
 *   (#302) entram como outro `ChannelRouter`, sem mudar este contrato.
 *
 * O roteador só escolhe quem fala: o resultado é sempre filtrado para membros ativos e nunca concede permissão.
 */

/** Bots chamados por uma mensagem (`router_decision.bot_ids`, `CHECK cardinality <= 4`). */
export const MAX_CALLED = 4;

export type RoutingStrategy = "mention" | "jev" | "haiku" | "rules";

export interface ChannelCandidate {
  readonly botId: string;
  readonly name: string;
  readonly description: string;
}

export interface RoutingDecision {
  readonly strategy: RoutingStrategy;
  readonly botIds: readonly string[];
  readonly latencyMs?: number;
  readonly errorCode?: string;
}

/** Ponto de extensão do roteador sem menção (Jev, Haiku e regras na #302). */
export type ChannelRouter = (input: {
  readonly text: string;
  readonly candidates: readonly ChannelCandidate[];
}) => Promise<RoutingDecision>;

const WORD_CHAR = /[\p{L}\p{N}_.-]/u;
const NAME_TAIL = /[\p{L}\p{N}_]/u;

/** Troca blocos e trechos de código por espaços do mesmo tamanho: `@` dentro de código não é menção. */
function maskCode(text: string): string {
  const blank = (match: string) => match.replace(/[^\n]/g, " ");
  return text.replace(/```[\s\S]*?(?:```|$)/g, blank).replace(/`[^`\n]*`/g, blank);
}

function byLongestName(candidates: readonly ChannelCandidate[]): ChannelCandidate[] {
  return [...candidates].sort((a, b) => b.name.length - a.name.length || a.botId.localeCompare(b.botId));
}

/** Os membros mencionados por `@nome`, na ordem da primeira menção, sem repetir, até {@link MAX_CALLED}. */
export function findMentions(text: string, candidates: readonly ChannelCandidate[]): string[] {
  const masked = maskCode(text);
  const lower = masked.toLowerCase();
  const sorted = byLongestName(candidates);
  const found: string[] = [];
  for (let at = lower.indexOf("@"); at !== -1 && found.length < MAX_CALLED; at = lower.indexOf("@", at + 1)) {
    const before = at > 0 ? masked[at - 1] : undefined;
    if (before !== undefined && WORD_CHAR.test(before)) continue;
    for (const candidate of sorted) {
      const name = candidate.name.toLowerCase();
      if (name.length === 0 || lower.slice(at + 1, at + 1 + name.length) !== name) continue;
      const after = masked[at + 1 + name.length];
      if (after !== undefined && NAME_TAIL.test(after)) continue;
      if (!found.includes(candidate.botId)) found.push(candidate.botId);
      break;
    }
  }
  return found;
}

/**
 * Regras sem modelo: um bot é chamado só quando a mensagem começa com o nome dele seguido de `,`, `:`, `!` ou `?`
 * (vocativo). Sem isso, ninguém é chamado. Conservador de propósito: na dúvida, o dono menciona.
 */
export const rulesRouter: ChannelRouter = async ({ text, candidates }) => {
  const head = text.trimStart().toLowerCase();
  for (const candidate of byLongestName(candidates)) {
    const name = candidate.name.toLowerCase();
    if (name.length === 0 || !head.startsWith(name)) continue;
    if (/^\s*[,:!?]/.test(head.slice(name.length))) return { strategy: "rules", botIds: [candidate.botId] };
  }
  return { strategy: "rules", botIds: [] };
};

/**
 * Decide quem responde a uma mensagem do canal. A saída do roteador é filtrada para os candidatos (membros ativos), sem
 * repetir e até {@link MAX_CALLED}; um roteador que falha não chama ninguém.
 */
export async function routeChannelMessage(input: {
  readonly text: string;
  readonly author: "owner" | "bot";
  /** Membros ativos do canal, já sem o autor quando ele é um bot. */
  readonly candidates: readonly ChannelCandidate[];
  readonly router?: ChannelRouter;
}): Promise<RoutingDecision | undefined> {
  const mentioned = findMentions(input.text, input.candidates);
  if (mentioned.length > 0) return { strategy: "mention", botIds: mentioned };
  if (input.author === "bot") return undefined;
  const router = input.router ?? rulesRouter;
  let decision: RoutingDecision;
  try {
    decision = await router({ text: input.text, candidates: input.candidates });
  } catch {
    return { strategy: "rules", botIds: [], errorCode: "router_failed" };
  }
  const allowed = new Set(input.candidates.map((c) => c.botId));
  const botIds: string[] = [];
  for (const id of decision.botIds) {
    if (allowed.has(id) && !botIds.includes(id) && botIds.length < MAX_CALLED) botIds.push(id);
  }
  return { ...decision, botIds };
}
