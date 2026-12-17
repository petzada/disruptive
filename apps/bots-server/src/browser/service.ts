/**
 * Serviço do browser do bot no servidor (spec M4-05; issue #295): liga o canal de máquina, a fila, a visão ao vivo e
 * os eventos.
 *
 * - Quadros do runner (`browser.request`, `browser.state`, `browser.frame`, `browser.closed`) chegam com o bot da
 *   instância autenticada; nunca do conteúdo do quadro. Sessão de outro bot é ignorada.
 * - Cada transação devolve um {@link BrowserChanges}; {@link BrowserService.apply} manda depois do commit os quadros
 *   ao runner (`granted`, `queued`, `control`, `close`), atualiza a visão e avisa os clientes.
 * - Fim do turno, runner que caiu de vez, varredura periódica (vínculo removido, inatividade, fila órfã) e reinício
 *   do servidor liberam as vagas.
 */
import type { SqlClient } from "../db/client.ts";
import type { RealtimeHub } from "../events/hub.ts";
import type { BrowserCommand } from "../machine/channel.ts";
import type { BrowserRunnerFrame } from "../machine/contracts.ts";
import type { MachineLogger } from "../machine/supervisor.ts";
import { BrowserLive } from "./live.ts";
import { closeForGoneRunner, lockQueue, promote, recoverAll, releaseRun, requestSession, sweep } from "./queue.ts";
import {
  BrowserChanges,
  closeSession,
  getSession,
  SESSION_COLUMNS,
  type SessionRow,
  updateSession,
} from "./sessions.ts";
import { ViewTickets } from "./view.ts";

const HOST_RE = /^[a-z0-9.:[\]-]{1,253}$/;

/** Intervalo da varredura de inatividade, vínculo e fila. */
export const SWEEP_MS = 15_000;

/** O canal de máquina, do ponto de vista do browser. */
export interface BrowserRunnerLink {
  sendControl(botId: string, command: BrowserCommand): boolean;
  onControl(listener: (botId: string, frame: BrowserRunnerFrame) => void): () => void;
  onInstanceGone(listener: (botId: string) => void): () => void;
  onAvailable(listener: (botId: string) => void): () => void;
}

export interface BrowserServiceOptions {
  readonly client: SqlClient;
  readonly hub: Pick<RealtimeHub, "notify">;
  readonly runner: BrowserRunnerLink;
  readonly log?: MachineLogger;
  readonly live?: BrowserLive;
  readonly tickets?: ViewTickets;
}

export class BrowserService {
  readonly live: BrowserLive;
  readonly tickets: ViewTickets;
  private readonly log: MachineLogger;
  private readonly unsubscribe: (() => void)[] = [];
  /** Bots cujo Chrome ficou de pé num runner que o servidor não acompanha mais (reinício): fechar quando voltarem. */
  private readonly orphaned = new Map<string, string>();
  /** Turno que espera o Chrome do próprio bot, preso a outro turno (`busy`). Um por bot. */
  private readonly waiting = new Map<string, string>();
  /** Bots cujo perfil o dono mandou apagar com o runner desconectado. */
  private readonly pendingClear = new Set<string>();
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: BrowserServiceOptions) {
    this.log = opts.log ?? (() => {});
    this.live = opts.live ?? new BrowserLive({ send: (botId, command) => opts.runner.sendControl(botId, command) });
    this.tickets = opts.tickets ?? new ViewTickets();
    this.unsubscribe.push(
      opts.runner.onControl((botId, frame) => this.onRunnerFrame(botId, frame)),
      opts.runner.onInstanceGone((botId) => void this.serial(() => this.runnerGone(botId))),
      opts.runner.onAvailable((botId) => this.runnerBack(botId)),
    );
  }

  dispose(): void {
    for (const off of this.unsubscribe.splice(0)) off();
    this.live.dispose();
  }

  /** Espera o trabalho em andamento (testes e desligamento). */
  settled(): Promise<unknown> {
    return this.pending;
  }

  /** Mudanças confirmadas: quadros ao runner, visão ao vivo e aviso de eventos. */
  apply(changes: BrowserChanges): void {
    for (const row of changes.closed) {
      if (
        !this.opts.runner.sendControl(row.bot_id, {
          type: "browser.close",
          sessionId: row.id,
          reason: row.close_reason ?? "error",
        })
      )
        this.log("warn", "browser.close sem runner conectado", { botId: row.bot_id });
    }
    for (const { row, holder } of changes.control) {
      this.opts.runner.sendControl(row.bot_id, { type: "browser.control", sessionId: row.id, holder });
    }
    for (const row of changes.granted) {
      this.opts.runner.sendControl(row.bot_id, { type: "browser.granted", sessionId: row.id });
    }
    for (const { row, position } of changes.queued.values()) {
      this.opts.runner.sendControl(row.bot_id, { type: "browser.queued", position });
    }
    for (const row of changes.rows.values()) this.live.update(row);
    for (const workspaceId of changes.workspaces) this.opts.hub.notify(workspaceId);
  }

  /** Roda `work` numa transação e aplica as mudanças depois do commit. */
  async transact<T>(
    work: (tx: Parameters<Parameters<SqlClient["transaction"]>[0]>[0], changes: BrowserChanges) => Promise<T>,
  ) {
    const changes = new BrowserChanges();
    const result = await this.opts.client.transaction((tx) => work(tx, changes));
    this.apply(changes);
    return result;
  }

  /** O turno acabou: libera o que ele segurava e refaz o pedido de quem esperava o Chrome do mesmo bot. */
  runEnded(runId: string): Promise<void> {
    return this.serial(async () => {
      for (const [botId, waitingRun] of this.waiting) if (waitingRun === runId) this.waiting.delete(botId);
      await this.transact((tx, changes) => releaseRun(tx, runId, changes));
      for (const [botId, waitingRun] of [...this.waiting]) {
        this.waiting.delete(botId);
        await this.request(botId, waitingRun);
      }
    });
  }

  /** Varredura periódica. Devolve a parada. */
  startSweep(intervalMs = SWEEP_MS): () => void {
    const timer = setInterval(() => void this.sweepNow(), intervalMs);
    return () => clearInterval(timer);
  }

  sweepNow(): Promise<void> {
    return this.serial(() => this.transact((tx, changes) => sweep(tx, changes, (id) => this.live.watched(id))));
  }

  /**
   * Depois das migrações, no começo do processo: toda sessão aberta fecha por erro (os turnos e o estado dos runners
   * se perderam). O runner de cada bot recebe `browser.close` quando voltar a conectar.
   */
  recover(): Promise<void> {
    return this.serial(async () => {
      const closed = await this.transact((tx, changes) => recoverAll(tx, changes));
      for (const row of closed) this.orphaned.set(row.bot_id, row.id);
    });
  }

  // ------------------------------------------------------------------------------------------------------------

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.pending.then(work);
    this.pending = result.catch((error: unknown) => {
      this.log("error", "falha no browser do bot", { code: error instanceof Error ? error.name : "unknown" });
    });
    return result;
  }

  /**
   * Manda o runner apagar o perfil do bot (a sessão já fechou na transação da rota). Sem runner conectado, o pedido
   * fica guardado em memória e sai quando ele voltar. Devolve se saiu agora.
   */
  clearProfile(botId: string): boolean {
    const key = botId.toLowerCase();
    if (this.opts.runner.sendControl(key, { type: "browser.profile.clear" })) {
      this.pendingClear.delete(key);
      return true;
    }
    this.pendingClear.add(key);
    return false;
  }

  private runnerBack(botId: string): void {
    const sessionId = this.orphaned.get(botId);
    if (sessionId !== undefined) {
      this.orphaned.delete(botId);
      this.opts.runner.sendControl(botId, { type: "browser.close", sessionId, reason: "error" });
    }
    if (this.pendingClear.has(botId)) this.clearProfile(botId);
  }

  private async runnerGone(botId: string): Promise<void> {
    await this.transact((tx, changes) => closeForGoneRunner(tx, botId, changes));
  }

  private onRunnerFrame(botId: string, frame: BrowserRunnerFrame): void {
    switch (frame.type) {
      case "browser.frame":
        // Caminho quente: sem banco. A visão só aceita quadros da sessão do próprio bot, com alguém assistindo.
        this.live.frame(botId, frame);
        return;
      case "browser.request":
        void this.serial(() => this.request(botId, frame.runId)).catch(() => {});
        return;
      case "browser.state":
        void this.serial(() => this.state(botId, frame)).catch(() => {});
        return;
      case "browser.closed":
        void this.serial(() => this.closedByRunner(botId, frame.sessionId, frame.reason)).catch(() => {});
        return;
    }
  }

  /**
   * Um turno do bot pede o browser. O turno precisa ser deste bot e estar em execução, num projeto com vínculo ativo;
   * senão o pedido é ignorado (falha fechada: o runner não recebe vaga).
   */
  private async request(botId: string, runId: string): Promise<void> {
    const [turn] = await this.opts.client.query<{ workspace_id: string; project_id: string }>(
      `SELECT workspace_id, project_id FROM bot_turn WHERE run_id = $1 AND bot_id = $2 AND state = 'running'`,
      [runId, botId],
    );
    if (!turn) {
      this.log("warn", "browser.request de turno desconhecido", { botId });
      return;
    }
    const changes = new BrowserChanges();
    const outcome = await this.opts.client.transaction((tx) =>
      requestSession(tx, { workspaceId: turn.workspace_id, botId, projectId: turn.project_id, runId }, changes),
    );
    this.apply(changes);
    switch (outcome.kind) {
      case "granted":
        // Sem repetir o `browser.granted` que `apply` já mandou para a vaga recém-aberta.
        if (!changes.granted.some((row) => row.id === outcome.row.id))
          this.opts.runner.sendControl(botId, { type: "browser.granted", sessionId: outcome.row.id });
        return;
      case "queued":
        if (!changes.queued.has(outcome.row.id))
          this.opts.runner.sendControl(botId, { type: "browser.queued", position: outcome.position });
        return;
      case "busy":
        // Espera o outro turno do bot acabar (o perfil é um só); aí o pedido é refeito.
        this.waiting.set(botId, runId);
        this.opts.runner.sendControl(botId, { type: "browser.queued", position: 1 });
        return;
      case "refused":
        this.log("warn", "browser.request sem vínculo ativo", { botId });
        return;
    }
  }

  /** Estado do Chrome informado pelo runner: sobe (`active`), falha (`failed`) ou muda de host. */
  private async state(botId: string, frame: Extract<BrowserRunnerFrame, { type: "browser.state" }>): Promise<void> {
    await this.transact(async (tx, changes) => {
      await lockQueue(tx);
      const [row] = await tx.query<SessionRow>(
        `SELECT ${SESSION_COLUMNS} FROM browser_session
          WHERE id = $1 AND bot_id = $2 AND state IN ('starting', 'active', 'idle', 'taken') FOR UPDATE`,
        [frame.sessionId, botId],
      );
      if (!row) return;
      if (frame.state === "failed") {
        await closeSession(tx, row, "error", { type: "bot", id: botId }, changes, true);
        await promote(tx, changes);
        return;
      }
      // Só o host (sem caminho, consulta ou credencial): o resto do endereço nunca é guardado.
      const reported = frame.host?.toLowerCase();
      const host = reported !== undefined && HOST_RE.test(reported) ? reported : row.current_host;
      const nextState = row.state === "starting" && frame.state === "active" ? "active" : row.state;
      if (host === row.current_host && nextState === row.state) return;
      const next = await updateSession(tx, row, "state = $3, current_host = $4", [nextState, host]);
      await changes.changed(tx, next);
    });
  }

  private async closedByRunner(
    botId: string,
    sessionId: string,
    reason: Extract<BrowserRunnerFrame, { type: "browser.closed" }>["reason"],
  ): Promise<void> {
    await this.transact(async (tx, changes) => {
      await lockQueue(tx);
      const [row] = await tx.query<SessionRow>(
        `SELECT ${SESSION_COLUMNS} FROM browser_session
          WHERE id = $1 AND bot_id = $2 AND state NOT IN ('closed', 'failed') FOR UPDATE`,
        [sessionId, botId],
      );
      if (!row) return;
      await closeSession(tx, row, reason, { type: "bot", id: botId }, changes);
      // O runner já fechou: não precisa do `browser.close` de volta.
      const index = changes.closed.findIndex((r) => r.id === row.id);
      if (index >= 0) changes.closed.splice(index, 1);
      await promote(tx, changes);
    });
  }

  /** Para os testes e as rotas: a sessão, só do workspace. */
  getSession(workspaceId: string, sessionId: string) {
    return getSession(this.opts.client, workspaceId, sessionId);
  }
}
