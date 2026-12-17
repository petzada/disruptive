/**
 * Browser do bot (spec M4-05; docs/contracts/bots-rpc.md §M4 · Browser do bot; issue #295).
 *
 * Cada bot tem um Chrome na VPS, com perfil persistente. No máximo {@link BROWSER_LIMITS.maxChromes} ficam abertos
 * ao mesmo tempo; o excesso espera numa fila global. O dono pode assumir o controle (o bot fica sem controle até ele
 * devolver) e acompanhar pela visão ao vivo, autenticada por um ticket de uso único.
 *
 * Conteúdo de página é não confiável. A entrada do dono (teclas, cliques, texto) passa em memória do servidor ao runner
 * e nunca é guardada, auditada nem registrada em log.
 */
import * as Schema from "effect/Schema";

export const BROWSER_LIMITS = {
  /** Chromes abertos ao mesmo tempo na VPS (`starting`, `active`, `idle` e `taken`). */
  maxChromes: 4,
  /** Sem comando por este tempo, o browser fecha. */
  idleMs: 10 * 60_000,
  /** Prazo de inatividade enquanto o dono está no controle e assistindo. */
  takenWatchedIdleMs: 30 * 60_000,
  /** Validade do ticket da visão ao vivo. */
  viewTicketTtlMs: 30_000,
  /** Tempo para o primeiro quadro `{type:"auth"}` da visão. */
  viewAuthTimeoutMs: 5_000,
  /** Quadros por segundo entregues à visão. */
  maxFps: 5,
  frameWidth: 1280,
  frameHeight: 800,
  /** Caracteres da nota ao devolver. */
  noteChars: 1000,
  /** Caracteres do host mostrado no card. */
  hostChars: 253,
} as const;

/** Caminho da visão ao vivo: `WSS /api/v1/browser/:sessionId/view`. */
export const BROWSER_VIEW_PATH_RE = /^\/api\/v1\/browser\/([0-9a-fA-F-]{36})\/view$/;
export const browserViewPath = (sessionId: string) => `/api/v1/browser/${sessionId}/view`;

/** Códigos de fechamento da visão. */
export const BROWSER_VIEW_CLOSE = {
  /** Ticket inválido, vencido, repetido, de outra sessão ou dispositivo revogado; tempo de autenticação esgotado. */
  unauthorized: 4401,
  /** A sessão fechou ou o vínculo do bot com o projeto foi removido. */
  gone: 4410,
  /** Quadro fora do contrato. */
  invalid: 4400,
} as const;

const Uuid = Schema.String.check(Schema.isUUID());
const Version = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1));
const NonNegativeInt = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));

export const BrowserSessionState = Schema.Literals([
  "queued",
  "starting",
  "active",
  "idle",
  "taken",
  "closed",
  "failed",
]);
export type BrowserSessionState = typeof BrowserSessionState.Type;

/** Estados que ocupam uma das vagas de Chrome. */
export const BROWSER_OPEN_STATES: readonly BrowserSessionState[] = ["starting", "active", "idle", "taken"];

export const BrowserHolder = Schema.Literals(["bot", "owner"]);
export type BrowserHolder = typeof BrowserHolder.Type;

export const BrowserCloseReason = Schema.Literals(["idle", "owner", "run_end", "error", "capacity", "profile_cleared"]);
export type BrowserCloseReason = typeof BrowserCloseReason.Type;

export const BrowserSession = Schema.Struct({
  id: Uuid,
  botId: Uuid,
  projectId: Uuid,
  state: BrowserSessionState,
  holder: BrowserHolder,
  /** Só o host da página atual, para o card. */
  currentHost: Schema.optionalKey(Schema.String),
  /** Posição na fila global (1 = a próxima), só em `queued`. */
  queuePosition: Schema.optionalKey(Schema.Number),
  lastActivityAt: Schema.optionalKey(Schema.String),
  version: Schema.Number,
});
export type BrowserSession = typeof BrowserSession.Type;

/** `GET /bots/:id/browser`: a sessão aberta (ou na fila) do bot, se houver. */
export const BrowserStatus = Schema.Struct({
  session: Schema.optionalKey(BrowserSession),
  queuePosition: Schema.optionalKey(Schema.Number),
});
export type BrowserStatus = typeof BrowserStatus.Type;

export const BrowserTakeRequest = Schema.Struct({ version: Version });
export type BrowserTakeRequest = typeof BrowserTakeRequest.Type;

const Note = Schema.String.check(
  Schema.makeFilter((value) => value.trim().length >= 1 && value.length <= BROWSER_LIMITS.noteChars),
);

export const BrowserReturnRequest = Schema.Struct({ version: Version, note: Schema.optionalKey(Note) });
export type BrowserReturnRequest = typeof BrowserReturnRequest.Type;

export const BrowserCloseRequest = Schema.Struct({ version: Version });
export type BrowserCloseRequest = typeof BrowserCloseRequest.Type;

/** `POST /browser/:sessionId/view-tickets`: 201. Uso único, válido por {@link BROWSER_LIMITS.viewTicketTtlMs}. */
export const BrowserViewTicket = Schema.Struct({ ticket: Schema.String, expiresAt: Schema.String });
export type BrowserViewTicket = typeof BrowserViewTicket.Type;

// ---------------------------------------------------------------------------------------------------------------
// Entrada do dono (visão ao vivo → servidor → runner). Lista fechada: nada além disso chega ao Chrome.

const Coord = Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 4096 }));
const Delta = Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: -10_000, maximum: 10_000 }));

export const BrowserInputEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("mouse"),
    type: Schema.Literals(["move", "down", "up"]),
    x: Coord,
    y: Coord,
    button: Schema.optionalKey(Schema.Literals(["left", "middle", "right"])),
  }),
  Schema.Struct({ kind: Schema.Literal("wheel"), x: Coord, y: Coord, dx: Delta, dy: Delta }),
  Schema.Struct({
    kind: Schema.Literal("key"),
    type: Schema.Literals(["down", "up"]),
    key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32)),
    code: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(32))),
  }),
  Schema.Struct({
    kind: Schema.Literal("text"),
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  }),
]);
export type BrowserInputEvent = typeof BrowserInputEvent.Type;

// ---------------------------------------------------------------------------------------------------------------
// Visão ao vivo

export const BrowserViewAuthFrame = Schema.Struct({ type: Schema.Literal("auth"), ticket: Schema.String });
export const BrowserViewInputFrame = Schema.Struct({ type: Schema.Literal("input"), event: BrowserInputEvent });
export const BrowserViewClientFrame = Schema.Union([BrowserViewAuthFrame, BrowserViewInputFrame]);
export type BrowserViewClientFrame = typeof BrowserViewClientFrame.Type;

export const BrowserViewFrame = Schema.Struct({
  type: Schema.Literal("frame"),
  seq: NonNegativeInt,
  mime: Schema.Literal("image/jpeg"),
  data: Schema.String,
  width: Schema.Number,
  height: Schema.Number,
});
export const BrowserViewState = Schema.Struct({
  type: Schema.Literal("state"),
  state: BrowserSessionState,
  holder: BrowserHolder,
  currentHost: Schema.optionalKey(Schema.String),
});
export const BrowserViewServerFrame = Schema.Union([BrowserViewFrame, BrowserViewState]);
export type BrowserViewServerFrame = typeof BrowserViewServerFrame.Type;

/** `browser.changed`. */
export const BrowserChanged = Schema.Struct({
  botId: Uuid,
  sessionId: Uuid,
  state: BrowserSessionState,
  holder: BrowserHolder,
  queuePosition: Schema.optionalKey(Schema.Number),
});
export type BrowserChanged = typeof BrowserChanged.Type;

export const decodeBrowserStatus = Schema.decodeUnknownSync(BrowserStatus);
export const decodeBrowserSession = Schema.decodeUnknownSync(BrowserSession);
export const decodeBrowserViewTicket = Schema.decodeUnknownSync(BrowserViewTicket);
export const decodeBrowserViewServerFrame = Schema.decodeUnknownSync(BrowserViewServerFrame);
export const decodeBrowserChanged = Schema.decodeUnknownSync(BrowserChanged);

const strict = { onExcessProperty: "error" } as const;
export const decodeBrowserTakeRequest = Schema.decodeUnknownSync(BrowserTakeRequest, strict);
export const decodeBrowserReturnRequest = Schema.decodeUnknownSync(BrowserReturnRequest, strict);
export const decodeBrowserCloseRequest = Schema.decodeUnknownSync(BrowserCloseRequest, strict);
export const decodeBrowserViewClientFrame = Schema.decodeUnknownSync(BrowserViewClientFrame, strict);
export const decodeBrowserInputEvent = Schema.decodeUnknownSync(BrowserInputEvent, strict);
