/**
 * Visão ao vivo do browser do bot em memória (spec M4-05 §Regras de segurança 5, 7 e 8; issue #295).
 *
 * Porte reduzido de agentes.chat (`packages/engine/src/browser/live.ts`, desktop-v0.9.12, AGPL-3.0-only): o relé de
 * quadros em memória (quem está com o socket cheio pula quadros, o mais novo vence), o atraso antes de parar a
 * transmissão quando o último sai, o lote de entrada do dono (movimentos de mouse soltos viram o último) e a regra de
 * que, com o dono no controle, só o dispositivo dele vê os quadros. Sem socket próprio do runner para quadros, sem
 * ponteiro do agente, sem desktop e sem várias réplicas: os quadros chegam pelo canal de máquina.
 *
 * Nada aqui vai ao banco, a log ou à auditoria: nem os quadros nem a entrada do dono.
 */
import {
  BROWSER_LIMITS,
  BROWSER_VIEW_CLOSE,
  type BrowserHolder,
  type BrowserInputEvent,
  type BrowserSessionState,
} from "../../../../packages/contracts/src/bots/browser.ts";
import type { BrowserCommand } from "../machine/channel.ts";
import type { BrowserRunnerFrame } from "../machine/contracts.ts";

/** A transmissão continua este tempo depois que o último sai (uma reconexão volta sem piscar). */
export const STREAM_STOP_DELAY_MS = 10_000;
/** A entrada do dono é juntada por este tempo e mandada ao runner de uma vez. */
export const INPUT_BATCH_MS = 25;
/** Intervalo mínimo entre quadros entregues (até 5 por segundo). */
export const MIN_FRAME_INTERVAL_MS = Math.floor(1000 / BROWSER_LIMITS.maxFps);

export interface LiveViewer {
  readonly deviceId: string;
  /** Texto JSON já pronto (o mesmo para todos que assistem). */
  send(text: string): void;
  /** O socket está cheio: o quadro é pulado, o próximo é o mais novo. */
  busy(): boolean;
  close(code: number, reason: string): void;
}

export interface LiveSessionInfo {
  readonly id: string;
  readonly bot_id: string;
  readonly state: BrowserSessionState;
  readonly holder: BrowserHolder;
  readonly taken_by_device_id: string | null;
  readonly current_host: string | null;
}

interface LiveSession {
  readonly botId: string;
  state: BrowserSessionState;
  holder: BrowserHolder;
  takenBy: string | null;
  host: string | null;
  /** Em ordem de entrada: o último do dispositivo no controle é quem controla. */
  readonly viewers: LiveViewer[];
  controller: LiveViewer | null;
  watching: boolean;
  stopTimer: ReturnType<typeof setTimeout> | null;
  lastFrameAt: number;
  /** O quadro mais novo, só em memória: quem entra vê a página na hora. */
  lastFrame: string | null;
  input: BrowserInputEvent[];
  inputTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Um lote de entrada menor: uma sequência de movimentos sem botão apertado fica só com o último; movimentos arrastando
 * e todo o resto ficam, em ordem. Texto continua um evento por vez.
 */
export function coalesceInput(events: readonly BrowserInputEvent[]): BrowserInputEvent[] {
  const out: BrowserInputEvent[] = [];
  let dragging = false;
  const plainMove = (e: BrowserInputEvent | undefined) => e?.kind === "mouse" && e.type === "move" && !dragging;
  for (const e of events) {
    if (plainMove(e) && plainMove(out.at(-1))) out[out.length - 1] = e;
    else out.push(e);
    if (e.kind === "mouse" && e.type === "down") dragging = true;
    if (e.kind === "mouse" && e.type === "up") dragging = false;
  }
  return out;
}

const stateText = (s: LiveSession) =>
  JSON.stringify({
    type: "state",
    state: s.state,
    holder: s.holder,
    ...(s.host !== null ? { currentHost: s.host } : {}),
  });

export interface BrowserLiveOptions {
  /** Quadro de controle ao runner do bot (`MachineChannel.sendControl`). */
  readonly send: (botId: string, command: BrowserCommand) => boolean;
  readonly now?: () => number;
  readonly stopDelayMs?: number;
  readonly inputBatchMs?: number;
  readonly minFrameIntervalMs?: number;
}

export class BrowserLive {
  private readonly sessions = new Map<string, LiveSession>();
  private readonly now: () => number;

  constructor(private readonly opts: BrowserLiveOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Alguém assiste a sessão agora (o prazo de inatividade com o dono no controle vira 30 min). */
  watched(sessionId: string): boolean {
    return (this.sessions.get(sessionId)?.viewers.length ?? 0) > 0;
  }

  /** Quem controla a entrada agora (o último socket do dispositivo que assumiu). */
  controllerOf(sessionId: string): LiveViewer | null {
    return this.sessions.get(sessionId)?.controller ?? null;
  }

  /** Um socket autenticado passa a assistir. Devolve a saída. */
  join(row: LiveSessionInfo, viewer: LiveViewer): () => void {
    let s = this.sessions.get(row.id);
    if (!s) {
      s = {
        botId: row.bot_id,
        state: row.state,
        holder: row.holder,
        takenBy: row.taken_by_device_id,
        host: row.current_host,
        viewers: [],
        controller: null,
        watching: false,
        stopTimer: null,
        lastFrameAt: 0,
        lastFrame: null,
        input: [],
        inputTimer: null,
      };
      this.sessions.set(row.id, s);
    }
    const session = s;
    session.viewers.push(viewer);
    if (session.holder === "owner" && viewer.deviceId === session.takenBy) this.setController(session, viewer);
    viewer.send(stateText(session));
    if (session.lastFrame !== null && this.visible(session, viewer)) viewer.send(session.lastFrame);
    if (session.stopTimer) {
      clearTimeout(session.stopTimer);
      session.stopTimer = null;
    }
    if (!session.watching) {
      session.watching = true;
      this.opts.send(session.botId, { type: "browser.watch", sessionId: row.id, watching: true });
    }
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.leave(row.id, session, viewer);
    };
  }

  /** A sessão mudou no banco (depois do commit): estado, controle ou host. */
  update(row: LiveSessionInfo): void {
    const s = this.sessions.get(row.id);
    if (!s) return;
    const holderChanged = s.holder !== row.holder || s.takenBy !== row.taken_by_device_id;
    s.state = row.state;
    s.holder = row.holder;
    s.takenBy = row.taken_by_device_id;
    s.host = row.current_host;
    if (row.state === "closed" || row.state === "failed") {
      const text = stateText(s);
      this.forget(row.id, s);
      for (const viewer of [...s.viewers]) {
        viewer.send(text);
        viewer.close(BROWSER_VIEW_CLOSE.gone, "closed");
      }
      return;
    }
    if (holderChanged) {
      this.dropInput(s);
      // Com o dono no controle, o último socket do dispositivo dele controla; os outros deixam de ver os quadros.
      const mine = s.holder === "owner" ? s.viewers.filter((v) => v.deviceId === s.takenBy) : [];
      this.setController(s, mine.at(-1) ?? null);
    }
    const text = stateText(s);
    for (const viewer of s.viewers) viewer.send(text);
  }

  /** Um quadro do runner. Só da sessão do próprio bot, só com alguém assistindo e no máximo 5 por segundo. */
  frame(botId: string, frame: Extract<BrowserRunnerFrame, { type: "browser.frame" }>): void {
    const s = this.sessions.get(frame.sessionId);
    if (!s || s.botId !== botId || s.viewers.length === 0) return;
    if (s.state === "closed" || s.state === "failed" || s.state === "queued") return;
    const at = this.now();
    if (s.lastFrameAt !== 0 && at - s.lastFrameAt < (this.opts.minFrameIntervalMs ?? MIN_FRAME_INTERVAL_MS)) return;
    s.lastFrameAt = at;
    const text = JSON.stringify({
      type: "frame",
      seq: frame.seq,
      mime: "image/jpeg",
      data: frame.data,
      width: frame.width,
      height: frame.height,
    });
    s.lastFrame = text;
    for (const viewer of s.viewers) {
      if (!this.visible(s, viewer) || viewer.busy()) continue;
      try {
        viewer.send(text);
      } catch {
        // o fechamento do socket limpa
      }
    }
  }

  /**
   * Entrada do dono. Só de quem controla (o dispositivo que assumiu, no socket mais recente) e só com o dono no
   * controle; o resto é descartado em silêncio. Vai ao runner em memória, em lote, e nunca é registrada.
   */
  input(sessionId: string, viewer: LiveViewer, event: BrowserInputEvent): boolean {
    const s = this.sessions.get(sessionId);
    if (s?.holder !== "owner" || s.state !== "taken" || s.controller !== viewer) return false;
    s.input.push(event);
    s.inputTimer ??= setTimeout(() => this.flush(sessionId, s), this.opts.inputBatchMs ?? INPUT_BATCH_MS);
    return true;
  }

  /** Encerra tudo (desligamento do servidor). */
  dispose(): void {
    for (const [id, s] of this.sessions) {
      this.forget(id, s);
      for (const viewer of [...s.viewers]) viewer.close(1001, "shutdown");
    }
  }

  // ------------------------------------------------------------------------------------------------------------

  private visible(s: LiveSession, viewer: LiveViewer): boolean {
    return s.holder !== "owner" || viewer.deviceId === s.takenBy;
  }

  private setController(s: LiveSession, viewer: LiveViewer | null): void {
    if (s.controller === viewer) return;
    this.dropInput(s);
    s.controller = viewer;
  }

  private flush(sessionId: string, s: LiveSession): void {
    s.inputTimer = null;
    const batch = coalesceInput(s.input.splice(0));
    if (s.holder !== "owner" || s.state !== "taken") return;
    for (const event of batch) this.opts.send(s.botId, { type: "browser.input", sessionId, event });
  }

  private dropInput(s: LiveSession): void {
    if (s.inputTimer) clearTimeout(s.inputTimer);
    s.inputTimer = null;
    s.input.length = 0;
  }

  private leave(sessionId: string, s: LiveSession, viewer: LiveViewer): void {
    const index = s.viewers.indexOf(viewer);
    if (index >= 0) s.viewers.splice(index, 1);
    if (s.controller === viewer) {
      const mine = s.holder === "owner" ? s.viewers.filter((v) => v.deviceId === s.takenBy) : [];
      this.setController(s, mine.at(-1) ?? null);
    }
    if (s.viewers.length > 0 || this.sessions.get(sessionId) !== s) return;
    s.stopTimer = setTimeout(() => {
      s.stopTimer = null;
      if (s.viewers.length > 0 || this.sessions.get(sessionId) !== s) return;
      this.forget(sessionId, s);
      this.opts.send(s.botId, { type: "browser.watch", sessionId, watching: false });
    }, this.opts.stopDelayMs ?? STREAM_STOP_DELAY_MS);
  }

  private forget(sessionId: string, s: LiveSession): void {
    if (s.stopTimer) clearTimeout(s.stopTimer);
    s.stopTimer = null;
    this.dropInput(s);
    s.lastFrame = null;
    s.controller = null;
    if (this.sessions.get(sessionId) === s) this.sessions.delete(sessionId);
  }
}
