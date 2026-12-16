import { type ConnectionState, isState, type RemoteProvider } from "@disruptive/contracts";
import { createStore } from "solid-js";
import type { BotsApiTransport } from "../lib/bots/api.ts";
import { checkBot, connectionResult } from "../lib/bots/connections.ts";
import type { SettingsApi } from "./api.ts";

export const remote = ["github", "cloudflare", "anthropic", "claude"] as const;
export const local = ["pairing", "claude", "github"] as const;
export type Device = "pc" | "vps";
export type Provider = RemoteProvider | "pairing";

type Results = Partial<Record<Provider, ConnectionState>>;
export function createConnections(check: SettingsApi["check"], send: BotsApiTransport | undefined) {
  const [state, setState] = createStore<{ pc: Results; vps: Results; busy: boolean }>({ pc: {}, vps: {}, busy: false });
  let generation = 0;
  let previousBot: string | undefined;
  async function refresh(botId?: string) {
    const current = ++generation;
    setState((d) => {
      d.busy = true;
      if (previousBot !== botId) delete d.vps.claude;
    });
    previousBot = botId;
    const pc = local.map(async (provider) => {
      const value = await check?.(provider).catch(() => undefined);
      if (current === generation)
        setState((d) => {
          d.pc[provider] = isState(value) ? value : "unavailable";
        });
    });
    const vps = async () => {
      const values: Results = {};
      for (const provider of remote) values[provider] = "unavailable";
      try {
        const raw = (await send?.({ method: "GET", path: "/connections" }))?.body;
        if (raw && typeof raw === "object" && "items" in raw && Array.isArray(raw.items)) {
          for (const row of raw.items) {
            const item = connectionResult(row);
            if (item) values[item.provider] = item.state;
          }
        }
      } catch {
        /* The local checks are independent of the VPS. */
      }
      if (botId && send && current === generation) {
        values.claude = await checkBot(send, "claude", botId).catch(() => "unavailable" as const);
      }
      if (current === generation)
        setState((d) => {
          d.vps = values;
        });
    };
    await Promise.all([...pc, vps()]);
    if (current === generation)
      setState((d) => {
        d.busy = false;
      });
  }
  return {
    state,
    refresh,
    dispose: () => {
      generation++;
    },
  };
}
