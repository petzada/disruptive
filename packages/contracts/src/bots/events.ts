/**
 * Eventos em tempo real do bots-server (contrato `docs/contracts/bots-rpc.md` § Eventos e recuperação, issue #159).
 *
 * 1. `POST /api/v1/events/tickets` com `Authorization: Bearer <token do dispositivo>`: 201 {@link EventTicket}, de uso
 *    único e válido por {@link EVENT_TICKET_TTL_MS}.
 * 2. `WSS /api/v1/events`: o primeiro quadro, em até {@link EVENT_AUTH_TIMEOUT_MS}, é {@link EventAuthFrame}. Nenhum
 *    evento chega antes. Ticket inválido, vencido, repetido ou de dispositivo revogado fecha com
 *    {@link EVENT_CLOSE_UNAUTHORIZED}; revogar o dispositivo depois também.
 * 3. O servidor manda {@link EventEnvelope} em ordem de `seq`, ou {@link ResyncRequired} quando o cliente não tem
 *    cursor, o cursor venceu ou há lacuna. Aí o cliente recarrega os recursos, guarda os eventos que chegarem e
 *    aplica as versões mais novas.
 * 4. Caiu: novo ticket e nova conexão com {@link reconnectDelayMs}, de 1 a 30 s.
 */

import * as Schema from "effect/Schema";
import { AdeSuggestionCreated } from "./ade-suggestions.ts";
import { BrowserChanged } from "./browser.ts";
import { ChannelChanged, RouterDecided } from "./channels.ts";
import { ConnectorChanged, ConnectorToolsChanged } from "./connectors.ts";
import { DecisionChanged } from "./decisions.ts";
import { MailAccountChanged } from "./mail.ts";
import { SkillChanged } from "./skills.ts";
import { WhatsAppChanged, WhatsAppChatChanged } from "./whatsapp.ts";

export const EVENTS_PATH = "/api/v1/events";
export const EVENT_TICKETS_PATH = "/api/v1/events/tickets";
export const EVENT_TICKET_TTL_MS = 30_000;
export const EVENT_AUTH_TIMEOUT_MS = 5_000;
/** Ticket inválido, tempo de autenticação esgotado ou dispositivo revogado. */
export const EVENT_CLOSE_UNAUTHORIZED = 4401;
export const RECONNECT_MIN_MS = 1_000;
export const RECONNECT_MAX_MS = 30_000;

/** `POST /api/v1/events/tickets`: resposta 201. */
export const EventTicket = Schema.Struct({ ticket: Schema.String, expiresAt: Schema.String });
export type EventTicket = typeof EventTicket.Type;

const Seq = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));

/** Primeiro quadro do cliente. `afterSeq` é o último `seq` aplicado, se houver. */
export const EventAuthFrame = Schema.Struct({
  type: Schema.Literal("auth"),
  ticket: Schema.String,
  afterSeq: Schema.optionalKey(Seq),
});
export type EventAuthFrame = typeof EventAuthFrame.Type;

const Id = Schema.String;
const RunState = Schema.String;

/** `data` de cada tipo de evento da versão 1. */
export const EventData = {
  "decision.changed": DecisionChanged,
  "ade-suggestion.created": AdeSuggestionCreated,
  "bot.changed": Schema.Struct({ botId: Id, status: Schema.String }),
  "message.created": Schema.Struct({
    conversationId: Id,
    messageId: Id,
    runId: Schema.optionalKey(Id),
    sessionId: Schema.optionalKey(Id),
  }),
  "run.changed": Schema.Struct({
    conversationId: Id,
    runId: Id,
    sessionId: Id,
    state: RunState,
    /** Só em `failed` resolvível pelo dono (#350). Valor desconhecido é ignorado pelo cliente. */
    failure: Schema.optionalKey(Schema.String),
  }),
  "run.delta": Schema.Struct({
    conversationId: Id,
    runId: Id,
    sessionId: Id,
    messageId: Id,
    offset: Seq,
    text: Schema.String,
  }),
  "approval.changed": Schema.Struct({ id: Id, runId: Id, state: Schema.String }),
  "proposal.changed": Schema.Struct({
    id: Id,
    runId: Schema.optionalKey(Id),
    conversationId: Schema.optionalKey(Id),
    botId: Schema.optionalKey(Id),
    state: Schema.String,
  }),
  "key-request.changed": Schema.Struct({ id: Id, runId: Id, state: Schema.String }),
  "connection.changed": Schema.Struct({ provider: Schema.String, state: Schema.String }),
  "device.revoked": Schema.Struct({ deviceId: Id }),
  "board.changed": Schema.Struct({ projectId: Id, taskId: Schema.optionalKey(Id), columnId: Schema.optionalKey(Id) }),
  "project.changed": Schema.Struct({ projectId: Id, archived: Schema.optionalKey(Schema.Boolean) }),
  "handoff.created": Schema.Struct({
    handoffId: Id,
    botId: Id,
    projectId: Id,
    conversationId: Id,
    messageId: Id,
  }),
  "skill.changed": SkillChanged,
  "connector.changed": ConnectorChanged,
  "connector-tools.changed": ConnectorToolsChanged,
  "mail-account.changed": MailAccountChanged,
  "whatsapp.changed": WhatsAppChanged,
  "whatsapp-chat.changed": WhatsAppChatChanged,
  "channel.changed": ChannelChanged,
  "router.decided": RouterDecided,
  "browser.changed": BrowserChanged,
} as const;
export type EventType = keyof typeof EventData;
export const EVENT_TYPES = Object.keys(EventData) as EventType[];

const envelope = <T extends EventType>(type: T) =>
  Schema.Struct({
    v: Schema.Literal(1),
    eventId: Id,
    seq: Seq,
    type: Schema.Literal(type),
    at: Schema.String,
    data: EventData[type],
  });

/** Envelope `{v:1, eventId, seq, type, at, data}`. `seq` cresce por workspace; repetidos se descartam pelo id. */
export const EventEnvelope = Schema.Union([
  envelope("ade-suggestion.created"),
  envelope("bot.changed"),
  envelope("message.created"),
  envelope("run.changed"),
  envelope("run.delta"),
  envelope("decision.changed"),
  envelope("approval.changed"),
  envelope("proposal.changed"),
  envelope("key-request.changed"),
  envelope("connection.changed"),
  envelope("device.revoked"),
  envelope("board.changed"),
  envelope("project.changed"),
  envelope("handoff.created"),
  envelope("skill.changed"),
  envelope("connector.changed"),
  envelope("connector-tools.changed"),
  envelope("mail-account.changed"),
  envelope("whatsapp.changed"),
  envelope("whatsapp-chat.changed"),
  envelope("channel.changed"),
  envelope("router.decided"),
  envelope("browser.changed"),
]);
export type EventEnvelope = typeof EventEnvelope.Type;

/** Pedido de recarga: o cliente recarrega e passa a assinar a partir de `throughSeq`. */
export const ResyncRequired = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.Literal("resync.required"),
  data: Schema.Struct({ throughSeq: Seq }),
});
export type ResyncRequired = typeof ResyncRequired.Type;

export const EventServerFrame = Schema.Union([ResyncRequired, EventEnvelope]);
export type EventServerFrame = typeof EventServerFrame.Type;

export const decodeEventTicket = Schema.decodeUnknownSync(EventTicket);
export const decodeEventAuthFrame = Schema.decodeUnknownSync(EventAuthFrame);
export const decodeEventServerFrame = Schema.decodeUnknownSync(EventServerFrame);

/**
 * Espera antes da tentativa `attempt` (1, 2, 3…): dobra a partir de 1 s até 30 s, com variação aleatória de até
 * metade para baixo, para vários clientes não voltarem juntos. `random` em [0, 1).
 */
export function reconnectDelayMs(attempt: number, random: () => number = Math.random): number {
  const step = Math.max(1, Math.floor(attempt));
  const base = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.min(step - 1, 16));
  const jitter = Math.floor((base / 2) * Math.min(Math.max(random(), 0), 0.999_999));
  return Math.max(RECONNECT_MIN_MS, base - jitter);
}

/** O que fazer com um quadro recebido. */
export type CursorStep =
  | { kind: "apply"; event: EventEnvelope }
  | { kind: "duplicate" }
  | { kind: "gap"; expectedSeq: number }
  | { kind: "resync"; throughSeq: number };

/**
 * Cursor do cliente: descarta eventos repetidos (pelo `eventId` ou `seq` já aplicado), detecta lacuna e guarda o
 * último `seq` para o `afterSeq` da próxima conexão. Em `gap` o cliente reconecta com `afterSeq` atual.
 */
export class EventCursor {
  private seen = new Set<string>();
  private order: string[] = [];

  constructor(
    private last: number | undefined = undefined,
    private readonly memory = 1000,
  ) {}

  get afterSeq(): number | undefined {
    return this.last;
  }

  step(frame: EventServerFrame): CursorStep {
    if (frame.type === "resync.required") {
      this.last = frame.data.throughSeq;
      return { kind: "resync", throughSeq: frame.data.throughSeq };
    }
    if (this.seen.has(frame.eventId) || (this.last !== undefined && frame.seq <= this.last)) {
      return { kind: "duplicate" };
    }
    if (this.last !== undefined && frame.seq !== this.last + 1) return { kind: "gap", expectedSeq: this.last + 1 };
    this.last = frame.seq;
    this.seen.add(frame.eventId);
    this.order.push(frame.eventId);
    if (this.order.length > this.memory) {
      const old = this.order.shift();
      if (old !== undefined) this.seen.delete(old);
    }
    return { kind: "apply", event: frame };
  }
}
