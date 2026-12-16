import {
  decodeEventServerFrame,
  decodeEventTicket,
  EVENT_CLOSE_UNAUTHORIZED,
  EVENT_TICKETS_PATH,
  EVENTS_PATH,
  reconnectDelayMs,
} from "../../../../packages/contracts/src/bots/events.ts";
import { type BotVpsConnectionState, httpBotsApi } from "../lib/bots/api.ts";
import { createBotApprovalsController } from "../lib/bots/approvals.ts";
import { createInbox } from "../lib/bots/conversation.ts";
import { createDecisionsController } from "../lib/bots/decisions.ts";
import { createBotRosterController } from "../lib/bots/roster.ts";
import { privateRequest } from "./device.ts";

export function privateFetch(online: () => boolean, revoked: () => void) {
  return async (url: string, init: RequestInit) => {
    if (!online()) throw new Error("offline");
    const response = await fetch(url, { ...init, ...privateRequest });
    if (response.status === 401) revoked();
    return response;
  };
}

export function connect(token: string, revoked: () => void) {
  let disposed = false;
  let authenticated = false;
  let attempt = 0;
  let timer: number | undefined;
  let socket: WebSocket | undefined;
  let generation = 0;
  const available = () => !disposed && navigator.onLine;
  // O store do Solid publica mudanças em lote. A barreira de rede precisa mudar no mesmo instante.
  const online = (): boolean => roster.state.connection === "connected" && authenticated && available();
  const revoke = () => {
    if (disposed) return;
    dispose();
    revoked();
  };
  const api = httpBotsApi({
    origin: location.origin,
    token,
    fetch: privateFetch(() => authenticated && available(), revoke),
  });
  const roster = createBotRosterController({ api, initialConnection: "offline" });
  const approvals = createBotApprovalsController({ api, online });
  const inbox = createInbox(api, online, () => {});
  const decisions = createDecisionsController({ api: api.decisions, routines: api.routines, online });
  function reset(state: BotVpsConnectionState) {
    authenticated = false;
    generation++;
    clearTimeout(timer);
    socket?.close();
    socket = undefined;
    roster.setConnection(state);
  }
  function retry() {
    reset(available() ? "reconnecting" : "offline");
    if (available()) timer = window.setTimeout(dial, reconnectDelayMs(attempt++));
  }
  async function dial() {
    if (!available()) return;
    reset("reconnecting");
    const current = generation;
    timer = window.setTimeout(retry, 30000);
    try {
      const response = await privateFetch(available, revoke)(EVENT_TICKETS_PATH, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error("ticket");
      const { ticket } = decodeEventTicket(await response.json());
      if (current !== generation) return;
      const ws = new WebSocket(`wss://${location.host}${EVENTS_PATH}`);
      socket = ws;
      ws.onopen = () => {
        if (socket === ws) ws.send(JSON.stringify({ type: "auth", ticket }));
      };
      ws.onclose = (event) => {
        if (socket !== ws) return;
        if (event.code === EVENT_CLOSE_UNAUTHORIZED && event.reason === "revoked") revoke();
        else retry();
      };
      ws.onmessage = (event) => {
        if (socket !== ws) return;
        try {
          const frame = decodeEventServerFrame(JSON.parse(event.data));
          // Sem cursor, o servidor sempre confirma a autenticação com resync.required.
          if (!authenticated) {
            authenticated = true;
            clearTimeout(timer);
            attempt = 0;
            roster.setConnection("connected");
            queueMicrotask(() => {
              inbox.reload();
              void approvals.load();
              void decisions.load();
            });
            if (frame.type === "resync.required") return;
          }
          roster.applyEvent(frame);
          approvals.applyEvent(frame);
          decisions.applyEvent(frame);
          inbox.receive(frame);
        } catch {
          retry();
        }
      };
    } catch {
      if (current === generation) retry();
    }
  }
  const offline = () => reset("offline");
  function dispose() {
    disposed = true;
    offline();
    inbox.clear();
    approvals.dispose();
    approvals.clear();
    decisions.dispose();
    decisions.clear();
    window.removeEventListener("online", dial);
    window.removeEventListener("offline", offline);
  }
  window.addEventListener("online", dial);
  window.addEventListener("offline", offline);
  void dial();
  return { roster, inbox, approvals, decisions, dispose };
}
