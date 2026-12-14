/**
 * Desired state of each bot's container and its instance credential. Model: DougBot's server-side sandbox launcher
 * (`packages/adapters/src/sandbox-launcher.ts`): the server starts the runner with a fresh secret per launch.
 *
 * - `start` issues a pending credential, asks the launcher for the container and activates the credential only when the
 *   launcher confirmed the isolation; on any failure the credential is revoked (fail closed).
 * - `revoke` invalidates the current credential, closes its socket with 4401 and, if the bot should run, replaces the
 *   instance with a new credential (same volume).
 * - `reconcile` (at start and on a timer) compares with what the launcher runs: an instance that exited is replaced, an
 *   instance this process does not know (it restarted and lost its memory) is adopted with a new credential, and a bot
 *   that should run but has no container is started.
 * Every operation on a bot holds that bot's lock, so two calls never start two instances.
 */
import type { LauncherInstance } from "./contracts.ts";
import type { CredentialStore } from "./credentials.ts";
import { type DesiredState, memoryDesiredState } from "./desired.ts";
import { type LauncherApi, type LauncherCallError, LauncherError } from "./launcher-client.ts";

export type MachineLogger = (
  level: "info" | "warn" | "error",
  msg: string,
  fields?: Record<string, string | number | boolean>,
) => void;

export interface SocketControl {
  /** Closes the live socket of an instance, if any. */
  close(instanceId: string, code: number): void;
  connected(instanceId: string): boolean;
}

export type BotState = "stopped" | "running" | "connected";

export interface BotStatus {
  readonly botId: string;
  readonly desired: "running" | "stopped";
  readonly state: BotState;
  readonly instanceId?: string;
}

export class SupervisorError extends Error {
  constructor(readonly code: LauncherCallError | "invalid_bot" | "state_unavailable") {
    super(`supervisor: ${code}`);
    this.name = "SupervisorError";
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** 4401: the credential is no longer valid (contract close code). */
const CLOSE_UNAUTHENTICATED = 4401;

class KeyedLock {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (this.tails.get(key) ?? Promise.resolve()).then(work, work);
    const tail = next.catch(() => {});
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }
}

export class MachineSupervisor {
  private readonly desired: Map<string, boolean>;
  private readonly current = new Map<string, string>();
  private readonly lock = new KeyedLock();
  private reconciledOnce = false;

  /**
   * `desiredState` is read once here. If it cannot be read the supervisor starts with no wishes: bots found running or
   * exited are then adopted, since only an explicit stop removes a container.
   */
  constructor(
    private readonly launcher: LauncherApi,
    private readonly store: CredentialStore,
    private readonly sockets: SocketControl,
    private readonly log: MachineLogger = () => {},
    private readonly desiredState: DesiredState = memoryDesiredState(),
  ) {
    let loaded = new Map<string, boolean>();
    try {
      loaded = desiredState.load();
    } catch {
      log("error", "desired state unreadable; adopting what runs");
    }
    this.desired = loaded;
  }

  /**
   * True once a reconcile reached the launcher. Before that, a `hello` with an unknown credential is a runner of the
   * previous process: it is told to try again (non-final) instead of being refused for good.
   */
  get reconciled(): boolean {
    return this.reconciledOnce;
  }

  /** Records the wish before acting on it; a bot whose wish cannot be recorded is not touched. */
  private wish(botId: string, run: boolean): void {
    if (this.desired.get(botId) === run) return;
    const next = new Map(this.desired);
    next.set(botId, run);
    try {
      this.desiredState.save(next);
    } catch {
      this.log("error", "desired state not saved", { botId });
      throw new SupervisorError("state_unavailable");
    }
    this.desired.set(botId, run);
  }

  private check(botId: string): void {
    if (!UUID.test(botId)) throw new SupervisorError("invalid_bot");
  }

  /** Marks the bot to run and makes sure one isolated instance runs. */
  start(botId: string): Promise<BotStatus> {
    this.check(botId);
    return this.lock.run(botId, async () => {
      this.wish(botId, true);
      const instanceId = this.current.get(botId);
      const record = instanceId ? this.store.get(instanceId) : undefined;
      if (record?.state !== "active") await this.launch(botId);
      return this.statusOf(botId);
    });
  }

  stop(botId: string): Promise<BotStatus> {
    this.check(botId);
    return this.lock.run(botId, async () => {
      this.wish(botId, false);
      this.retire(botId);
      await this.call(() => this.launcher.stop(botId));
      return this.statusOf(botId);
    });
  }

  /** Revokes the current credential now. A bot that should run gets a new instance with a new credential. */
  revoke(botId: string): Promise<BotStatus> {
    this.check(botId);
    return this.lock.run(botId, async () => {
      this.retire(botId);
      if (this.desired.get(botId)) await this.launch(botId);
      else await this.call(() => this.launcher.stop(botId));
      return this.statusOf(botId);
    });
  }

  status(botId: string): BotStatus {
    this.check(botId);
    return this.statusOf(botId);
  }

  /** Returns false when the launcher could not be reached (nothing was decided). */
  async reconcile(): Promise<boolean> {
    let instances: readonly LauncherInstance[];
    try {
      instances = await this.launcher.list();
    } catch (error) {
      this.log("warn", "reconcile: launcher unavailable", { code: codeOf(error) });
      return false;
    }
    const seen = new Map<string, LauncherInstance>();
    for (const instance of instances) seen.set(instance.botId, instance);
    const bots = new Set([...seen.keys(), ...[...this.desired].filter(([, on]) => on).map(([id]) => id)]);
    for (const botId of bots) {
      await this.lock
        .run(botId, async () => {
          let instance = seen.get(botId);
          if (instance?.instanceId !== this.current.get(botId) || instance?.state !== "running") {
            // The list may be older than a start that ran meanwhile: decide on a fresh one.
            instance = (await this.launcher.list()).find((i) => i.botId === botId);
          }
          await this.reconcileBot(botId, instance);
        })
        .catch((error: unknown) => this.log("warn", "reconcile of a bot failed", { botId, code: codeOf(error) }));
    }
    this.reconciledOnce = true;
    return true;
  }

  private async reconcileBot(botId: string, seen: LauncherInstance | undefined): Promise<void> {
    const known = this.current.get(botId);
    if (seen && seen.instanceId === known && seen.state === "running" && this.desired.get(botId)) return;
    if (seen && seen.instanceId !== known && !this.desired.has(botId)) {
      // A container with no recorded wish (the record was lost). Only an explicit stop removes a container, so it was
      // meant to run: adopt it with a new credential, also when its runner already exited (for example with 2, after
      // its credential vanished with the previous process).
      this.log("info", "adopting a bot with a new credential", { botId, state: seen.state });
      this.wish(botId, true);
    }
    if (this.desired.get(botId)) {
      if (seen?.state === "stopped")
        this.log("info", "bot instance exited; replacing", { botId, exit: seen.exitCode ?? -1 });
      await this.launch(botId);
      return;
    }
    if (seen) {
      this.retire(botId);
      await this.call(() => this.launcher.stop(botId));
    }
  }

  /** Revokes the current credential and closes its socket. */
  private retire(botId: string): void {
    for (const instanceId of this.store.revokeBot(botId)) this.sockets.close(instanceId, CLOSE_UNAUTHENTICATED);
    this.current.delete(botId);
  }

  private async launch(botId: string): Promise<void> {
    this.retire(botId);
    const issued = this.store.issue(botId);
    this.current.set(botId, issued.instanceId);
    let instance: LauncherInstance;
    try {
      instance = await this.launcher.start(botId, issued.instanceId, issued.credential);
    } catch (error) {
      this.store.revoke(issued.instanceId);
      this.current.delete(botId);
      this.log("warn", "bot not started", { botId, code: codeOf(error) });
      throw new SupervisorError(codeOf(error));
    }
    if (instance.state !== "running" || instance.address === undefined) {
      // The runner exited right away (bad image or configuration): nothing to release.
      this.store.revoke(issued.instanceId);
      this.log("warn", "bot instance exited at start", { botId, exit: instance.exitCode ?? -1 });
      return;
    }
    this.store.activate(issued.instanceId, instance.address);
    this.log("info", "bot instance released", { botId, instanceId: issued.instanceId });
  }

  private async call(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      throw new SupervisorError(codeOf(error));
    }
  }

  private statusOf(botId: string): BotStatus {
    const instanceId = this.current.get(botId);
    const record = instanceId ? this.store.get(instanceId) : undefined;
    const active = record?.state === "active" && instanceId !== undefined;
    const state: BotState = !active ? "stopped" : this.sockets.connected(instanceId) ? "connected" : "running";
    return {
      botId,
      desired: this.desired.get(botId) ? "running" : "stopped",
      state,
      ...(active ? { instanceId } : {}),
    };
  }
}

function codeOf(error: unknown): LauncherCallError | "state_unavailable" {
  if (error instanceof LauncherError) return error.code;
  if (error instanceof SupervisorError && error.code !== "invalid_bot") return error.code;
  return "launcher_unreachable";
}
