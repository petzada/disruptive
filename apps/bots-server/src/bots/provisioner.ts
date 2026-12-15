import { CONTROL_PATH, type ControlResponse } from "../machine/control.ts";

export type ProvisionResult =
  | { readonly ok: true; readonly connected: boolean }
  | { readonly ok: false; readonly code: string };

/**
 * Controle do container de cada bot (launcher/supervisor de máquina).
 * Falhas aqui nunca apagam a configuração do bot no banco: o dono pode tentar de novo.
 */
export interface BotProvisioner {
  start(botId: string): Promise<ProvisionResult>;
  stop(botId: string): Promise<ProvisionResult>;
}

/** Provisionador padrão quando o canal de máquina ainda não está conectado ao processo HTTP. */
export const unavailableProvisioner: BotProvisioner = {
  async start() {
    return { ok: false, code: "launcher_unreachable" };
  },
  async stop() {
    return { ok: true, connected: false };
  },
};

/** Fala com a entrada de máquina pelo socket Unix local (`/v1/control`). */
export function unixControlProvisioner(socketPath: string, timeoutMs = 10_000): BotProvisioner {
  const send = async (op: "start" | "stop", botId: string): Promise<ProvisionResult> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`http://localhost${CONTROL_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op, botId }),
        signal: controller.signal,
        unix: socketPath,
      } as RequestInit);
      const body = (await response.json().catch(() => null)) as ControlResponse | null;
      if (!response.ok || body === null || !body.ok) {
        return { ok: false, code: body !== null && !body.ok ? body.code : "unavailable" };
      }
      return { ok: true, connected: body.bot.state === "connected" };
    } catch {
      return { ok: false, code: "launcher_unreachable" };
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    start: (botId) => send("start", botId),
    stop: (botId) => send("stop", botId),
  };
}
