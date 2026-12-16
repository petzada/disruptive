import { isProvider, isState, type RemoteProvider } from "@disruptive/contracts";
import type { BotsApiTransport } from "./api.ts";

export function connectionResult(raw: unknown) {
  if (
    typeof raw !== "object" ||
    !raw ||
    !("provider" in raw) ||
    !isProvider(raw.provider) ||
    !("state" in raw) ||
    !isState(raw.state)
  )
    return;
  return { provider: raw.provider, state: raw.state };
}

export async function checkBot(send: BotsApiTransport, provider: RemoteProvider, botId: string) {
  const response = await send({ method: "POST", path: `/connections/${provider}/check`, body: { botId } });
  const item = connectionResult(response.body);
  return item?.provider === provider ? item.state : "unavailable";
}
