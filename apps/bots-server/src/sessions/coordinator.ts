/**
 * Turns of a bot's CLI session, from the server's side (spec M2-04 §Manter sessões Claude no runner). The interface
 * the next issues build on: the queue and parallel work (#167) decide when a turn starts and in which slot, the API
 * and DMs (#168) persist messages and runs, the judges (#166) read the results, and other brains (#165) use the same
 * path with another `brain.kind`.
 *
 * - `startTurn` resolves the session of (bot, project, conversation, slot), then sends `session.start` with the stored
 *   resume id and the turn's message. The same run started again sends nothing new (the channel deduplicates by
 *   `runId` and `messageId`).
 * - Results come back as events. `done` stores the CLI's resume id for the next turn; `resume_unavailable` clears it;
 *   `lost` means the runner that held the run is gone and nothing will be replayed: the caller fails the run (or
 *   starts a new one, which resumes the session).
 * - Tools: none until M2-07. The channel denies every request.
 */
import type { SqlExecutor } from "../db/client.ts";
import type { Admission, ChannelEvent, MachineChannel } from "../machine/channel.ts";
import type { MachineLogger } from "../machine/supervisor.ts";
import { type BrainKind, clearResume, recordDone, resolveSession, SessionError } from "./store.ts";

export interface TurnRequest {
  readonly workspaceId: string;
  readonly botId: string;
  readonly projectId: string;
  readonly conversationId: string;
  readonly slot?: number;
  readonly runId: string;
  readonly messageId: string;
  readonly text: string;
  readonly brain: { readonly kind: BrainKind; readonly model: string };
  /** The fixed prefix (`buildInstructionPrefix`). */
  readonly instructions: string;
}

export type TurnStart =
  | { readonly ok: true; readonly sessionId: string; readonly resumed: boolean; readonly duplicate: boolean }
  | {
      readonly ok: false;
      readonly reason: "bot_not_in_project" | Extract<Admission, { ok: false }>["reason"];
      readonly sessionId?: string;
    };

/** A channel event with the workspace of its run. */
export type TurnEvent = ChannelEvent & { readonly workspaceId: string };

type Channel = Pick<MachineChannel, "startRun" | "message" | "interrupt" | "subscribe">;

interface ActiveRun {
  readonly workspaceId: string;
  readonly botId: string;
  readonly sessionId: string;
}

export class SessionCoordinator {
  private readonly active = new Map<string, ActiveRun>();
  private readonly listeners = new Set<(event: TurnEvent) => void>();
  private readonly log: MachineLogger;
  private pending: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly sql: SqlExecutor,
    private readonly channel: Channel,
    opts: { log?: MachineLogger } = {},
  ) {
    this.log = opts.log ?? (() => {});
    channel.subscribe((event) => this.onEvent(event));
  }

  subscribe(listener: (event: TurnEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async startTurn(req: TurnRequest): Promise<TurnStart> {
    let session: { sessionId: string; resumeId?: string };
    try {
      session = await resolveSession(
        this.sql,
        {
          workspaceId: req.workspaceId,
          botId: req.botId,
          projectId: req.projectId,
          conversationId: req.conversationId,
          ...(req.slot !== undefined ? { slot: req.slot } : {}),
        },
        req.brain.kind,
      );
    } catch (error) {
      if (error instanceof SessionError && error.code === "bot_not_in_project")
        return { ok: false, reason: "bot_not_in_project" };
      throw error;
    }
    const started = this.channel.startRun(req.botId, {
      runId: req.runId,
      sessionId: session.sessionId,
      projectId: req.projectId,
      instructions: req.instructions,
      brain: req.brain,
      ...(session.resumeId !== undefined ? { resumeId: session.resumeId } : {}),
    });
    if (!started.ok) return { ok: false, reason: started.reason, sessionId: session.sessionId };
    this.active.set(req.runId, { workspaceId: req.workspaceId, botId: req.botId, sessionId: session.sessionId });
    const sent = this.channel.message(req.botId, req.runId, session.sessionId, req.messageId, req.text);
    if (!sent.ok) {
      // A run without its message would only wait: stop it.
      this.channel.interrupt(req.botId, req.runId, session.sessionId);
      return { ok: false, reason: sent.reason, sessionId: session.sessionId };
    }
    return {
      ok: true,
      sessionId: session.sessionId,
      resumed: session.resumeId !== undefined,
      duplicate: started.duplicate,
    };
  }

  /** Idempotent. A run this coordinator does not know (finished or never started) is a no-op. */
  interrupt(runId: string): Admission {
    const run = this.active.get(runId);
    if (!run) return { ok: true, duplicate: true };
    return this.channel.interrupt(run.botId, runId, run.sessionId);
  }

  /** Resolves when the database writes of the events seen so far are done (tests, shutdown). */
  settled(): Promise<void> {
    return this.pending.then(() => undefined);
  }

  private onEvent(event: ChannelEvent): void {
    const run = this.active.get(event.runId);
    if (!run || run.botId !== event.botId || run.sessionId !== event.sessionId) return;
    if (event.type === "done" || event.type === "failed" || event.type === "lost") this.active.delete(event.runId);
    if (event.type === "done" && event.resumeId !== undefined) {
      const resumeId = event.resumeId;
      this.track(
        recordDone(this.sql, { workspaceId: run.workspaceId, sessionId: run.sessionId, runId: event.runId, resumeId }),
      );
    }
    if (event.type === "failed" && event.code === "resume_unavailable")
      this.track(clearResume(this.sql, { workspaceId: run.workspaceId, sessionId: run.sessionId }));
    for (const listener of this.listeners) {
      try {
        listener({ ...event, workspaceId: run.workspaceId });
      } catch {
        this.log("error", "turn event listener failed", { type: event.type });
      }
    }
  }

  /**
   * A write after a result. If it fails the runner's journal still resumes the session on the next turn, so the
   * conversation is not lost; the failure is logged without data.
   */
  private track(write: Promise<unknown>): void {
    const guarded = write.catch(() => this.log("error", "session reference write failed"));
    this.pending = Promise.all([this.pending, guarded]);
  }
}
