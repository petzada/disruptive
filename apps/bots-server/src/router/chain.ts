/**
 * Cadeia do roteador de canais: Jev → Haiku 5.5 → regras (spec M4-07 §[4.7.2]; #302).
 *
 * Porte adaptado de `routeChain` (`packages/engine/src/router-jev.ts`) do agentes.chat (desktop-v0.9.12): cada passo em
 * ordem até um decidir. Um passo que não pode ler a mensagem agora (sem chave, ou chave sendo pulada) passa sem rastro;
 * um que falha (erro, prazo, chave recusada, sem crédito, resposta inválida ou com bot fora dos candidatos) deixa o
 * código da falha e o próximo decide. Quando nenhum decide, as regras decidem (`rules`).
 *
 * A decisão guarda a estratégia que decidiu, a latência da cadeia inteira, os tokens relatados por todas as chamadas e
 * o código da primeira falha. A saída é sempre filtrada para os candidatos (membros ativos), sem repetir e até 4: o
 * roteador só escolhe quem fala, nunca concede permissão. Segredos nunca entram na decisão, em log ou em evento.
 */
import {
  type ChannelRouter,
  type ChannelRouterInput,
  MAX_CALLED,
  type RoutingDecision,
  rulesRouter,
} from "../channels/mentions.ts";
import type { SqlExecutor } from "../db/client.ts";
import { redact } from "../memory/embeddings.ts";
import { serviceKeyRef, type VaultResolver } from "../vault/resolve.ts";
import type { KeyHealth, ServiceKeySource } from "./key.ts";
import {
  ROUTER_DESCRIPTION_CHARS,
  ROUTER_HISTORY_MESSAGES,
  ROUTER_MESSAGE_CHARS,
  RouterSkip,
  type RouterStep,
  RouterStepError,
  type StepInput,
} from "./step.ts";

export interface RouterStatusView {
  readonly jev: "off" | "ok" | "invalid" | "no_credit";
  readonly haiku: "off" | "ok" | "invalid";
}

function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

/** Entrada mínima dos passos: últimas 20 mensagens, cada uma cortada em 1000 caracteres e sem segredos. */
export function stepInputOf(input: ChannelRouterInput & { workspaceId: string }): StepInput {
  const history = (input.history ?? []).slice(-ROUTER_HISTORY_MESSAGES);
  return {
    workspaceId: input.workspaceId,
    channel: {
      name: clip(input.channel?.name ?? "", ROUTER_DESCRIPTION_CHARS),
      topic: clip(redact(input.channel?.topic ?? ""), ROUTER_DESCRIPTION_CHARS),
    },
    history: history.map((m) => ({ author: clip(m.author, 120), text: clip(redact(m.text), ROUTER_MESSAGE_CHARS) })),
    text: clip(redact(input.text), ROUTER_MESSAGE_CHARS),
    candidates: input.candidates.map((c) => ({
      botId: c.botId,
      name: c.name,
      description: clip(redact(c.description), ROUTER_DESCRIPTION_CHARS),
    })),
  };
}

/** Só candidatos, sem repetir, até 4. */
function onlyCandidates(input: ChannelRouterInput, botIds: readonly string[]): string[] {
  const allowed = new Set(input.candidates.map((c) => c.botId));
  const out: string[] = [];
  for (const id of botIds) if (allowed.has(id) && !out.includes(id) && out.length < MAX_CALLED) out.push(id);
  return out;
}

export function createRouterChain(options: {
  readonly steps: readonly RouterStep[];
  readonly rules?: ChannelRouter;
  readonly now?: () => number;
  readonly onStep?: (step: string, outcome: "decided" | "skipped" | "failed", code?: string) => void;
}): ChannelRouter {
  const now = options.now ?? (() => performance.now());
  const rules = options.rules ?? rulesRouter;
  return async (input) => {
    const started = now();
    const failures: string[] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let reported = false;
    const count = (usage: { inputTokens: number; outputTokens: number } | undefined) => {
      if (!usage) return;
      reported = true;
      inputTokens += usage.inputTokens;
      outputTokens += usage.outputTokens;
    };
    const finish = (decision: Pick<RoutingDecision, "strategy" | "botIds">): RoutingDecision => ({
      strategy: decision.strategy,
      botIds: onlyCandidates(input, decision.botIds),
      latencyMs: Math.max(0, Math.round(now() - started)),
      ...(reported ? { inputTokens, outputTokens } : {}),
      ...(failures[0] !== undefined ? { errorCode: failures[0] } : {}),
    });
    if (input.workspaceId !== undefined && input.candidates.length > 0) {
      const stepInput = stepInputOf({ ...input, workspaceId: input.workspaceId });
      for (const step of options.steps) {
        try {
          const result = await step.decide(stepInput);
          count(result.usage);
          // Defesa em profundidade: o passo já valida, mas um id fora dos candidatos nunca passa.
          const allowed = new Set(stepInput.candidates.map((c) => c.botId));
          if (result.botIds.length > MAX_CALLED || result.botIds.some((id) => !allowed.has(id))) {
            throw new RouterStepError(`${step.name}_unknown_bot`);
          }
          options.onStep?.(step.name, "decided");
          return finish({ strategy: step.name, botIds: result.botIds });
        } catch (error) {
          if (error instanceof RouterSkip) {
            options.onStep?.(step.name, "skipped");
            continue;
          }
          const code = error instanceof RouterStepError ? error.code : `${step.name}_failed`;
          if (error instanceof RouterStepError) count(error.usage);
          failures.push(code);
          options.onStep?.(step.name, "failed", code);
        }
      }
    }
    let fallback: RoutingDecision;
    try {
      fallback = await rules(input);
    } catch {
      failures.push("rules_failed");
      fallback = { strategy: "rules", botIds: [] };
    }
    return finish({ strategy: "rules", botIds: fallback.botIds });
  };
}

/** Chaves do roteador pelo chamador `service` do Vault (leitura auditada) e pelos metadados (sem abrir o valor). */
export function vaultServiceKeys(
  sql: SqlExecutor,
  resolver: Pick<VaultResolver, "resolveForService">,
): ServiceKeySource {
  return {
    read: (workspaceId, name) => resolver.resolveForService({ kind: "service", workspaceId, name, use: "router" }),
    ref: (workspaceId, name) => serviceKeyRef(sql, workspaceId, name),
  };
}

/** `GET /router/status`: só o estado de cada chave no workspace, nunca a chave. */
export function routerStatus(keys: Pick<ServiceKeySource, "ref">, health: KeyHealth) {
  return async (workspaceId: string): Promise<RouterStatusView> => {
    const [jevRef, haikuRef] = await Promise.all([
      keys.ref(workspaceId, "TYPESAFE_API_KEY"),
      keys.ref(workspaceId, "ANTHROPIC_API_KEY"),
    ]);
    const haiku = health.shown(workspaceId, "ANTHROPIC_API_KEY", haikuRef);
    return {
      jev: health.shown(workspaceId, "TYPESAFE_API_KEY", jevRef),
      // O contrato do Haiku não tem `no_credit`: sem crédito, o dono também precisa agir na chave.
      haiku: haiku === "no_credit" ? "invalid" : haiku,
    };
  };
}
