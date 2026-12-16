/**
 * Liga os quadros `usage` recebidos pelo `SessionCoordinator` (vindos do `MachineChannel`) ao registro
 * persistente em `usage_event` (spec M2-12, issue #188).
 */
import type { SqlClient } from "../db/client.ts";
import { errorCode, log } from "../log.ts";
import type { SessionCoordinator, TurnEvent } from "../sessions/coordinator.ts";
import { recordUsage, type UsagePricer, unknownCostPricer } from "./store.ts";

export interface UsageRecorderOptions {
  readonly pricer?: UsagePricer;
  readonly now?: () => Date;
}

export class UsageRecorder {
  private readonly pricer: UsagePricer;
  private readonly now: () => Date;
  private queue: Promise<void> = Promise.resolve();
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly client: SqlClient,
    opts: UsageRecorderOptions = {},
  ) {
    this.pricer = opts.pricer ?? unknownCostPricer;
    this.now = opts.now ?? (() => new Date());
  }

  attach(coordinator: Pick<SessionCoordinator, "subscribe">): void {
    this.unsubscribe?.();
    this.unsubscribe = coordinator.subscribe((event) => this.onTurnEvent(event));
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  settled(): Promise<void> {
    return this.queue;
  }

  private onTurnEvent(event: TurnEvent): void {
    if (event.type !== "usage") return;
    const projectId = event.projectId;
    if (projectId === undefined) return;

    const cost = this.pricer({
      model: event.model,
      inputTokens: event.inputTokens,
      outputTokens: event.outputTokens,
    });
    const recordedAt = this.now();

    this.queue = this.queue
      .then(async () => {
        await recordUsage(this.client, {
          workspaceId: event.workspaceId,
          botId: event.botId,
          projectId,
          runId: event.runId,
          frameId: event.frameId,
          model: event.model,
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          cost,
          recordedAt,
        });
      })
      .catch((err) => {
        log("error", "falha ao registrar uso do modelo", { code: errorCode(err) });
      });
  }
}
