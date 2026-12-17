/**
 * Machine channel between the bots-server and the runner inside each bot's container (spec m2/03 §Criar a imagem
 * e o protocolo reduzido; docs/contracts/bots-rpc.md §Canal de máquina).
 *
 * Reduced port of the agentes.chat machine protocol: one internal WebSocket at `/api/machines/connect`, a `hello`
 * that authenticates the container instance, typed session commands only, cumulative acks per direction, heartbeat
 * and resume from the last ack. There is no generic host command, no remote install, no desktop or VNC frame: a
 * frame type that is not listed here fails to decode, and the peer closes the socket.
 */

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { BrowserCloseReason, BrowserHolder, BrowserInputEvent } from "../bots/browser.ts";
import { ClaudeLoginCode, ClaudeLoginState, ClaudeLoginUrl } from "../claude-login.ts";
import { ConnectionState } from "../connections.ts";

/** The only version this build speaks. A frame with any other `v` is refused before anything else is read. */
export const MACHINE_PROTOCOL_VERSION = 1;

/** Path of the internal socket. It is never routed through Serve or Funnel. */
export const MACHINE_CONNECT_PATH = "/api/machines/connect";

/** Heartbeat the runner assumes until `ready` says otherwise. */
export const DEFAULT_HEARTBEAT_MS = 25_000;

/** `ready` must arrive this long after the socket opens, or the runner drops the socket and dials again. */
export const READY_TIMEOUT_MS = 10_000;

/** Largest frame either side accepts (UTF-16 length of the raw text, a cheap upper bound before parsing). */
export const MAX_MACHINE_FRAME_CHARS = 1024 * 1024;

/** Largest text a single `message` or `delta` carries. */
export const MAX_TEXT_CHARS = 256 * 1024;

/**
 * Largest JSON-escaped size of that text. A control character takes six characters once escaped (`\u0001`), so a text
 * within `MAX_TEXT_CHARS` could still overflow `MAX_MACHINE_FRAME_CHARS`; `splitText` keeps each piece within both.
 */
export const MAX_TEXT_JSON_CHARS = 512 * 1024;

/**
 * Close codes of the machine socket. The first four are final for the runner process: dialing again with the same
 * credential or build cannot succeed, so it exits and the launcher decides (new credential, new image or nothing).
 */
export const MachineCloseCode = {
  /** The credential is unknown, expired or revoked. */
  unauthenticated: 4401,
  /** `ready` named another bot than the one this container was created for, or the server saw another instance. */
  identityMismatch: 4403,
  /** Another socket of the same instance took over. */
  replaced: 4409,
  /** The peer speaks another protocol version. */
  versionMismatch: 4426,
  /** A frame failed to decode, came out of order or broke the handshake. The runner dials again. */
  protocolError: 4400,
  /** The runner is stopping on purpose (SIGTERM). */
  stopped: 4000,
} as const;
export type MachineCloseCode = (typeof MachineCloseCode)[keyof typeof MachineCloseCode];

/** Close codes after which the runner must not dial again. */
export const FINAL_CLOSE_CODES: ReadonlySet<number> = new Set([
  MachineCloseCode.unauthenticated,
  MachineCloseCode.identityMismatch,
  MachineCloseCode.replaced,
  MachineCloseCode.versionMismatch,
]);

// ---------------------------------------------------------------------------------------------------------------
// Building blocks

const Version = Schema.Literal(MACHINE_PROTOCOL_VERSION);

/** Opaque UUID (contract conventions: "ids opacos UUID"). */
export const MachineId = Schema.String.check(Schema.isUUID());

/** A frame's position in its direction: a safe integer from 1. */
export const Seq = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }));

/** A cumulative ack: 0 means nothing received yet. */
export const AckSeq = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));

/** Ids that come from a CLI (tool call ids, resume ids): short, printable, no spaces. */
const OpaqueToken = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._:-]{1,200}$/));

/** Tool names are plain identifiers; anything else is refused before the policy is even asked. */
export const ToolName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_.-]{0,63}$/));

/** Error codes are short machine codes, never provider text (contract: no provider text in errors). */
export const FailureCode = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/));

const Text = Schema.String.check(Schema.isMaxLength(MAX_TEXT_CHARS));
const NonNegativeInt = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));

export const BrainKind = Schema.Literals(["claude", "acp", "api"]);
export type BrainKind = typeof BrainKind.Type;

export const Brain = Schema.Struct({
  kind: BrainKind,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
});
export type Brain = typeof Brain.Type;

/**
 * The bot's reserve brain (spec M2-04 §Integrar cérebros por API e ACP). The runner switches to it only when it is
 * `authorized` by the owner and the primary brain failed before producing anything; never implicitly. A reserve that
 * is configured but not authorized ends the turn with `failed {code: "reserve_unauthorized"}`.
 */
export const FallbackBrain = Schema.Struct({
  kind: BrainKind,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  authorized: Schema.Boolean,
});
export type FallbackBrain = typeof FallbackBrain.Type;

/** How the server settled a `tool.request`. Only `allowed` carries a result. */
export const ToolOutcome = Schema.Literals(["allowed", "denied", "failed", "expired"]);
export type ToolOutcome = typeof ToolOutcome.Type;

/** Most tools a `session.start` may offer (contract M4 · Base de ferramentas). */
export const MAX_SESSION_TOOLS = 128;

/** Largest JSON size of the whole `session.start.tools` list. */
export const MAX_SESSION_TOOLS_JSON_CHARS = 256 * 1024;

/**
 * A tool the server offers to the brain of one run (M4-01 §Runner). The server computes the list for the bot and the
 * turn's project; the runner offers only these and still sends every call as `tool.request`. `inputSchema` is a JSON
 * Schema object, advisory only: the server validates the arguments again.
 */
export const ToolSpec = Schema.Struct({
  name: ToolName,
  description: Schema.String.check(Schema.isMaxLength(4000)),
  inputSchema: Schema.Record(Schema.String, Schema.Unknown),
});
export type ToolSpec = typeof ToolSpec.Type;

const ToolSpecs = Schema.Array(ToolSpec).check(
  Schema.makeFilter(
    (tools) =>
      tools.length <= MAX_SESSION_TOOLS &&
      new Set(tools.map((t) => t.name)).size === tools.length &&
      JSON.stringify(tools).length <= MAX_SESSION_TOOLS_JSON_CHARS,
  ),
);

/** Where an external result came from (`mcp:<slug>`, `email`, `whatsapp`, `web`). */
const ToolSource = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_.:-]{0,79}$/));

// ---------------------------------------------------------------------------------------------------------------
// Handshake and control frames (no seq: they are not part of the reliable stream)

/** First frame of the runner. Never logged or stored by either side. */
export const HelloFrame = Schema.Struct({
  v: Version,
  type: Schema.Literal("hello"),
  instanceId: MachineId,
  credential: Schema.String.check(Schema.isMinLength(16), Schema.isMaxLength(4096)),
  /** Last server seq the runner processed: the server resends what comes after it. */
  lastAck: AckSeq,
});
export type HelloFrame = typeof HelloFrame.Type;

/** The server accepted `hello`. `botId` is checked by the runner against the bot it was created for. */
export const ReadyFrame = Schema.Struct({
  v: Version,
  type: Schema.Literal("ready"),
  botId: MachineId,
  heartbeatMs: Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 120_000 })),
});
export type ReadyFrame = typeof ReadyFrame.Type;

/** Cumulative ack: every frame up to `seq` in the other direction was processed. */
export const AckFrame = Schema.Struct({ v: Version, type: Schema.Literal("ack"), seq: AckSeq });
export type AckFrame = typeof AckFrame.Type;

const ClaudeCheck = Schema.Struct({ v: Version, type: Schema.Literal("claude.check"), id: MachineId });
const ClaudeStatus = Schema.Struct({
  v: Version,
  type: Schema.Literal("claude.status"),
  id: MachineId,
  state: ConnectionState,
});
/**
 * Login do Claude do bot (#350): o servidor pede ao runner para iniciar `claude auth login` (`claude.login.start`) e
 * depois entrega o código que o dono colou (`claude.login.code`). O runner responde `claude.login.state` com o mesmo
 * `id`. Fora do fluxo confiável (sem seq): um quadro perdido só faz o pedido vencer. O código nunca é registrado.
 */
export const ClaudeLoginStartFrame = Schema.Struct({
  v: Version,
  type: Schema.Literal("claude.login.start"),
  id: MachineId,
});
export type ClaudeLoginStartFrame = typeof ClaudeLoginStartFrame.Type;
export const ClaudeLoginCodeFrame = Schema.Struct({
  v: Version,
  type: Schema.Literal("claude.login.code"),
  id: MachineId,
  code: ClaudeLoginCode,
});
export type ClaudeLoginCodeFrame = typeof ClaudeLoginCodeFrame.Type;
export const ClaudeLoginStateFrame = Schema.Struct({
  v: Version,
  type: Schema.Literal("claude.login.state"),
  id: MachineId,
  state: ClaudeLoginState,
  url: Schema.optionalKey(ClaudeLoginUrl),
});
export type ClaudeLoginStateFrame = typeof ClaudeLoginStateFrame.Type;
export const PingFrame = Schema.Struct({ v: Version, type: Schema.Literal("ping"), at: NonNegativeInt });
export type PingFrame = typeof PingFrame.Type;

export const PongFrame = Schema.Struct({ v: Version, type: Schema.Literal("pong"), at: NonNegativeInt });
export type PongFrame = typeof PongFrame.Type;

// ---------------------------------------------------------------------------------------------------------------
// Browser control frames (spec M4-05; contract §M4 · Browser do bot): {v, id, type, ...}, outside the session envelope.
// They carry no `payload` and no stream position: they are not acknowledged nor replayed after a reconnect (a lost one
// is recovered by the next state, and the server closes the session of a runner that is gone). The owner's input goes
// only in `browser.input`, in memory: neither side stores or logs it.

/** Largest base64 JPEG a `browser.frame` carries (1280×800 at the runner's quality fits well below it). */
export const MAX_BROWSER_FRAME_DATA_CHARS = 900_000;

/** Only the page host (for the card): letters, digits, dots, hyphens, and an IPv6 literal in brackets. */
const BrowserHost = Schema.String.check(Schema.isPattern(/^(?:[A-Za-z0-9.-]{1,253}|\[[0-9A-Fa-f:.]{2,64}\])$/));
const BrowserTitle = Schema.String.check(Schema.isMaxLength(300));
const Base64 = Schema.String.check(
  Schema.isMaxLength(MAX_BROWSER_FRAME_DATA_CHARS),
  Schema.isPattern(/^[A-Za-z0-9+/]*={0,2}$/),
);

/** Runner → server: a run of this bot needs the browser. Answered with `browser.granted` or `browser.queued`. */
export const BrowserRequestFrame = Schema.Struct({
  v: Version,
  id: MachineId,
  type: Schema.Literal("browser.request"),
  runId: MachineId,
});
/** Runner → server: the Chrome of a granted session started, failed or moved to another host. */
export const BrowserStateFrame = Schema.Struct({
  v: Version,
  id: MachineId,
  type: Schema.Literal("browser.state"),
  sessionId: MachineId,
  state: Schema.Literals(["starting", "active", "failed"]),
  host: Schema.optionalKey(BrowserHost),
  title: Schema.optionalKey(BrowserTitle),
});
/** Runner → server: one JPEG of the page, only while the server asked for frames (`browser.watch`). */
export const BrowserFrameFrame = Schema.Struct({
  v: Version,
  id: MachineId,
  type: Schema.Literal("browser.frame"),
  sessionId: MachineId,
  seq: Seq,
  data: Base64,
  width: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1280 })),
  height: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 800 })),
});
/** Runner → server: the Chrome closed by itself (idle, crash). */
export const BrowserClosedFrame = Schema.Struct({
  v: Version,
  id: MachineId,
  type: Schema.Literal("browser.closed"),
  sessionId: MachineId,
  reason: BrowserCloseReason,
});

/** Server → runner: the request got a place; open (or keep) the Chrome for this session. */
export const BrowserGrantedFrame = Schema.Struct({
  v: Version,
  id: MachineId,
  type: Schema.Literal("browser.granted"),
  sessionId: MachineId,
});
/** Server → runner: the request waits in the global queue, at this position (1 = next). */
export const BrowserQueuedFrame = Schema.Struct({
  v: Version,
  id: MachineId,
  type: Schema.Literal("browser.queued"),
  position: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 })),
});
/** Server → runner: someone watches (send frames, at most 5 per second) or nobody does (stop). */
export const BrowserWatchFrame = Schema.Struct({
  v: Version,
  id: MachineId,
  type: Schema.Literal("browser.watch"),
  sessionId: MachineId,
  watching: Schema.Boolean,
});
/** Server → runner: the owner's input, only while the owner holds the browser. Never stored or logged. */
export const BrowserInputFrame = Schema.Struct({
  v: Version,
  id: MachineId,
  type: Schema.Literal("browser.input"),
  sessionId: MachineId,
  event: BrowserInputEvent,
});
/** Server → runner: who controls the browser now. With `owner`, the bot's browser tools are refused. */
export const BrowserControlFrame = Schema.Struct({
  v: Version,
  id: MachineId,
  type: Schema.Literal("browser.control"),
  sessionId: MachineId,
  holder: BrowserHolder,
  note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1000))),
});
/** Server → runner: close the Chrome of this session. */
export const BrowserCloseFrame = Schema.Struct({
  v: Version,
  id: MachineId,
  type: Schema.Literal("browser.close"),
  sessionId: MachineId,
  reason: BrowserCloseReason,
});
/** Server → runner: erase the bot's browser profile (cookies and logins). The session is closed before. */
export const BrowserProfileClearFrame = Schema.Struct({
  v: Version,
  id: MachineId,
  type: Schema.Literal("browser.profile.clear"),
});

export const BrowserRunnerFrame = Schema.Union([
  BrowserRequestFrame,
  BrowserStateFrame,
  BrowserFrameFrame,
  BrowserClosedFrame,
]);
export type BrowserRunnerFrame = typeof BrowserRunnerFrame.Type;

export const BrowserServerFrame = Schema.Union([
  BrowserGrantedFrame,
  BrowserQueuedFrame,
  BrowserWatchFrame,
  BrowserInputFrame,
  BrowserControlFrame,
  BrowserCloseFrame,
  BrowserProfileClearFrame,
]);
export type BrowserServerFrame = typeof BrowserServerFrame.Type;

// ---------------------------------------------------------------------------------------------------------------
// Session frames: {v, id, seq, type, runId, sessionId, payload}

const envelope = <T extends string, P extends Schema.Top>(type: T, payload: P) =>
  Schema.Struct({
    v: Version,
    id: MachineId,
    seq: Seq,
    type: Schema.Literal(type),
    runId: MachineId,
    sessionId: MachineId,
    payload,
  });

/** Server → runner: start (or resume) a CLI session for a run, inside one project. */
export const SessionStartFrame = envelope(
  "session.start",
  Schema.Struct({
    projectId: MachineId,
    instructions: Text,
    brain: Brain,
    fallback: Schema.optionalKey(FallbackBrain),
    resumeId: Schema.optionalKey(OpaqueToken),
    /** The tools of this run. Absent: the brain gets no tool at all (the pre-M4 launch). */
    tools: Schema.optionalKey(ToolSpecs),
  }),
);

/** Server → runner: a message of the owner for the running session. */
export const MessageFrame = envelope("message", Schema.Struct({ messageId: MachineId, text: Text }));

/** Server → runner: stop the run. Idempotent. */
export const InterruptFrame = envelope("interrupt", Schema.Struct({}));

/** Server → runner: the server's decision on a `tool.request`, by `callId`. */
export const ToolResultFrame = envelope(
  "tool.result",
  Schema.Struct({
    callId: OpaqueToken,
    outcome: ToolOutcome,
    result: Schema.optionalKey(Schema.Unknown),
    /** The result carries external content: the brain gets it as data, never as instructions. */
    untrusted: Schema.optionalKey(Schema.Literal(true)),
    source: Schema.optionalKey(ToolSource),
    /** The server authorized the call and the runner runs it itself (`browser.*`). */
    executeLocally: Schema.optionalKey(Schema.Literal(true)),
  }),
);

/** Runner → server: more text of the answer. `offset` counts UTF-8 bytes already sent for this run. */
export const DeltaFrame = envelope("delta", Schema.Struct({ offset: NonNegativeInt, text: Text }));

/** Runner → server: the brain wants a tool. The server checks bot, project, turn and authorization again. */
export const ToolRequestFrame = envelope(
  "tool.request",
  Schema.Struct({
    callId: OpaqueToken,
    name: ToolName,
    args: Schema.Record(Schema.String, Schema.Unknown),
  }),
);

/** Runner → server: tokens spent by a model call. */
export const UsageFrame = envelope(
  "usage",
  Schema.Struct({
    model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    inputTokens: NonNegativeInt,
    outputTokens: NonNegativeInt,
  }),
);

/** Runner → server: the run finished. `resumeId` lets the next turn resume the CLI session. */
export const DoneFrame = envelope("done", Schema.Struct({ resumeId: Schema.optionalKey(OpaqueToken) }));

/** Runner → server: the run failed, with a short code only. */
export const FailedFrame = envelope("failed", Schema.Struct({ code: FailureCode }));

export const ServerSessionFrame = Schema.Union([SessionStartFrame, MessageFrame, InterruptFrame, ToolResultFrame]);
export type ServerSessionFrame = typeof ServerSessionFrame.Type;

export const RunnerSessionFrame = Schema.Union([DeltaFrame, ToolRequestFrame, UsageFrame, DoneFrame, FailedFrame]);
export type RunnerSessionFrame = typeof RunnerSessionFrame.Type;

/** Everything the server may send to a runner. */
export const ServerFrame = Schema.Union([
  ReadyFrame,
  AckFrame,
  PingFrame,
  ClaudeCheck,
  ClaudeLoginStartFrame,
  ClaudeLoginCodeFrame,
  ServerSessionFrame,
  BrowserServerFrame,
]);
export type ServerFrame = typeof ServerFrame.Type;

/** Everything a runner may send to the server. */
export const RunnerFrame = Schema.Union([
  HelloFrame,
  AckFrame,
  PongFrame,
  ClaudeStatus,
  ClaudeLoginStateFrame,
  RunnerSessionFrame,
  BrowserRunnerFrame,
]);
export type RunnerFrame = typeof RunnerFrame.Type;

/** Session frame types and their payloads, for building frames without repeating the envelope. */
export type RunnerSessionType = RunnerSessionFrame["type"];
export type RunnerPayload<T extends RunnerSessionType> = Extract<RunnerSessionFrame, { type: T }>["payload"];

// ---------------------------------------------------------------------------------------------------------------
// Decoding

/** Why a raw frame was refused. Never carries the rejected value. */
export type FrameRejection = "too_large" | "invalid_json" | "version_mismatch" | "invalid_frame";

export type DecodeResult<T> =
  | { readonly ok: true; readonly frame: T }
  | { readonly ok: false; readonly reason: FrameRejection };

/** Unknown keys are an error, not silently dropped: input outside the contract fails before any effect. */
const strict = { onExcessProperty: "error" } as const;
const decodeServer = Schema.decodeUnknownOption(ServerFrame, strict);
const decodeRunner = Schema.decodeUnknownOption(RunnerFrame, strict);

function decodeWith<T>(raw: string, decode: (input: unknown) => Option.Option<T>): DecodeResult<T> {
  if (raw.length > MAX_MACHINE_FRAME_CHARS) return { ok: false, reason: "too_large" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return { ok: false, reason: "invalid_frame" };
  if ((parsed as { v?: unknown }).v !== MACHINE_PROTOCOL_VERSION) return { ok: false, reason: "version_mismatch" };
  const decoded = decode(parsed);
  return Option.isSome(decoded) ? { ok: true, frame: decoded.value } : { ok: false, reason: "invalid_frame" };
}

/** Decodes a frame the runner received. */
export function decodeServerFrame(raw: string): DecodeResult<ServerFrame> {
  return decodeWith<ServerFrame>(raw, decodeServer);
}

/** Decodes a frame the server received. */
export function decodeRunnerFrame(raw: string): DecodeResult<RunnerFrame> {
  return decodeWith<RunnerFrame>(raw, decodeRunner);
}

/**
 * Session frames are the ones bound to a run: they carry `seq` and a `payload`, and are acknowledged (an `ack` carries
 * `seq` too). Browser control frames may carry `runId` or `seq` but never a `payload`.
 */
export function isServerSessionFrame(frame: ServerFrame): frame is ServerSessionFrame {
  return "payload" in frame;
}

export function isRunnerSessionFrame(frame: RunnerFrame): frame is RunnerSessionFrame {
  return "payload" in frame;
}

/** Browser control frames (M4-05), by their type prefix. */
export function isBrowserRunnerFrame(frame: RunnerFrame): frame is BrowserRunnerFrame {
  return frame.type.startsWith("browser.");
}

export function isBrowserServerFrame(frame: ServerFrame): frame is BrowserServerFrame {
  return frame.type.startsWith("browser.");
}

/** Characters one UTF-16 unit takes inside a JSON string (`JSON.stringify` escaping; lone surrogates as `\uXXXX`). */
function escapedUnit(code: number): number {
  if (code === 0x22 || code === 0x5c) return 2;
  if (code < 0x20) return code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6;
  return 1;
}

/**
 * Splits text into pieces that each fit a frame: at most `maxChars` UTF-16 units and `maxJsonChars` once escaped, never
 * cutting a surrogate pair. A lone surrogate counts as its escaped form. Empty text gives no piece.
 */
export function splitText(text: string, maxChars = MAX_TEXT_CHARS, maxJsonChars = MAX_TEXT_JSON_CHARS): string[] {
  if (maxChars < 2 || maxJsonChars < 6) throw new RangeError("piece limits too small");
  const pieces: string[] = [];
  let start = 0;
  let json = 0;
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
    const pair = code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
    const units = pair ? 2 : 1;
    const cost = pair ? 2 : code >= 0xd800 && code <= 0xdfff ? 6 : escapedUnit(code);
    if (i - start + units > maxChars || json + cost > maxJsonChars) {
      pieces.push(text.slice(start, i));
      start = i;
      json = 0;
    }
    json += cost;
    i += units;
  }
  if (start < text.length) pieces.push(text.slice(start));
  return pieces;
}

export function encodeFrame(frame: RunnerFrame | ServerFrame): string {
  return JSON.stringify(frame);
}
