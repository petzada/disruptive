/**
 * The restricted launcher (spec m2/03 §Gerenciar containers e credenciais por bot; ADR 0004). Model: the server-side
 * sandbox launcher of DougBot (`packages/adapters/src/sandbox-launcher.ts`): one runner per tenant, started by the
 * server with a secret in a file, never in an argument. Rewritten for one Docker container per bot.
 *
 * Isolation comes first and fails closed (deploy/egress/README.md §Contrato com o launcher):
 * - no healthy egress proxy or no machine entry: nothing starts;
 * - each bot gets its own `--internal` network, shared only with the proxy (alias `egress`) and the machine entry
 *   (alias `machine`); a network that is not internal, belongs to another scope or has a foreign member is refused;
 * - the container is checked after `docker run` (limits, user, read-only root, capabilities, one network, the bot's
 *   own volume): any difference removes it again;
 * - every operation on a bot holds that bot's lock, so concurrent starts never create two containers, and Docker's
 *   unique container name guards across launcher restarts.
 */
import type { LauncherErrorCode, LauncherInstance } from "../../../packages/contracts/src/machine/index.ts";
import type { CredentialFiles } from "./credentials.ts";
import {
  BOT_HOME,
  BOT_MEMORY_BYTES,
  BOT_NANO_CPUS,
  BOT_PIDS_LIMIT,
  BOT_USER,
  type ContainerInfo,
  CREDENTIAL_TARGET,
  type Docker,
  isPrivateAddressing,
  isPrivateIpv4,
  Label,
  type NetworkInfo,
  Role,
} from "./docker.ts";

export interface LauncherSettings {
  /** Value of the `disruptive.scope` label: the launcher never touches anything outside it. */
  readonly scope: string;
  /** The runner image, fixed by the operator. */
  readonly runnerImage: string;
  /** Port of the machine entry on each bot network (`ws://machine:<port>/api/machines/connect`). */
  readonly machinePort: number;
}

export type Logger = (level: "info" | "warn" | "error", msg: string, fields?: Record<string, string | number>) => void;

export class LauncherFailure extends Error {
  constructor(readonly code: LauncherErrorCode) {
    super(`launcher: ${code}`);
    this.name = "LauncherFailure";
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const PROXY_ALIAS = "egress";
export const MACHINE_ALIAS = "machine";
export const PROXY_PORT = 3128;
/**
 * Hosts a bot reaches without the egress proxy: the machine entry and the container's own loopback, where the
 * runner's tool bridge listens (issue #347). Both spellings of the variable carry it: tools read one or the other.
 */
export const BOT_NO_PROXY = [MACHINE_ALIAS, "localhost", "127.0.0.1", "::1"].join(",");

export const botNetworkName = (botId: string) => `dsr-bot-${botId}`;
export const botContainerName = (botId: string) => `dsr-bot-${botId}`;
export const botVolumeName = (botId: string) => `dsr-bot-${botId}-home`;

/** Serializes work per key. */
class KeyedLock {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous.then(work, work);
    const tail = next.catch(() => {});
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }
}

export class Launcher {
  private readonly lock = new KeyedLock();

  constructor(
    private readonly docker: Docker,
    private readonly files: CredentialFiles,
    private readonly settings: LauncherSettings,
    private readonly log: Logger = () => {},
  ) {}

  private scoped(extra: Record<string, string> = {}): Record<string, string> {
    return { [Label.scope]: this.settings.scope, ...extra };
  }

  /** Runs a Docker step, turning any Docker error into `docker_failed`. */
  private async step<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof LauncherFailure) throw error;
      throw new LauncherFailure("docker_failed");
    }
  }

  /** The one healthy egress proxy of this scope, or undefined (none, unhealthy or ambiguous). */
  async proxy(): Promise<ContainerInfo | undefined> {
    const found = await this.step(() => this.docker.containers(this.scoped({ [Label.role]: Role.proxy })));
    const healthy = found.filter((c) => c.running && c.health === "healthy");
    return found.length === 1 && healthy.length === 1 ? healthy[0] : undefined;
  }

  /** The one running machine entry of this scope (healthy, when it has a healthcheck), or undefined. */
  async machine(): Promise<ContainerInfo | undefined> {
    const found = await this.step(() => this.docker.containers(this.scoped({ [Label.role]: Role.machine })));
    const up = found.filter((c) => c.running && (c.health === undefined || c.health === "healthy"));
    return found.length === 1 && up.length === 1 ? up[0] : undefined;
  }

  private botContainers(botId: string): Promise<ContainerInfo[]> {
    return this.step(() => this.docker.containers(this.scoped({ [Label.role]: Role.bot, [Label.bot]: botId })));
  }

  async health(): Promise<{ proxy: boolean; machine: boolean }> {
    const [proxy, machine] = await Promise.all([this.proxy(), this.machine()]);
    return { proxy: proxy !== undefined, machine: machine !== undefined };
  }

  async list(): Promise<LauncherInstance[]> {
    const containers = await this.step(() => this.docker.containers(this.scoped({ [Label.role]: Role.bot })));
    const out: LauncherInstance[] = [];
    for (const c of containers) {
      const instance = this.instanceOf(c);
      if (instance) out.push(instance);
    }
    return out;
  }

  private instanceOf(c: ContainerInfo): LauncherInstance | undefined {
    const botId = c.labels[Label.bot] ?? "";
    const instanceId = c.labels[Label.instance] ?? "";
    if (!UUID.test(botId) || !UUID.test(instanceId)) return undefined;
    const ip = c.networks[botNetworkName(botId)]?.ip ?? "";
    if (c.running && ip) return { botId, instanceId, state: "running", address: ip };
    return {
      botId,
      instanceId,
      state: "stopped",
      ...(c.exitCode === undefined ? {} : { exitCode: c.exitCode }),
    };
  }

  start(botId: string, instanceId: string, credential: string): Promise<LauncherInstance> {
    if (!UUID.test(botId) || !UUID.test(instanceId)) return Promise.reject(new LauncherFailure("invalid_request"));
    return this.lock.run(botId, async () => {
      const proxy = await this.proxy();
      if (!proxy) {
        this.log("warn", "egress proxy unavailable; bot not started", { botId });
        throw new LauncherFailure("proxy_unavailable");
      }
      const machine = await this.machine();
      if (!machine) {
        this.log("warn", "machine entry unavailable; bot not started", { botId });
        throw new LauncherFailure("machine_unavailable");
      }

      const existing = await this.botContainers(botId);
      const same = existing.find((c) => c.labels[Label.instance] === instanceId && c.running);
      if (same && existing.length === 1 && this.isolated(same, botId, instanceId)) {
        const network = await this.step(() => this.docker.network(botNetworkName(botId)));
        if (network && this.networkOk(network, botId, [proxy.id, machine.id, same.id]) && this.addressOk(same, botId)) {
          const instance = this.instanceOf(same);
          if (instance) return instance;
        }
      }
      // Another instance (a new credential), an exited one or a broken one: replaced. The volume stays.
      for (const c of existing) await this.removeContainer(c);

      const network = await this.ensureNetwork(botId);
      await this.attach(network.name, proxy, PROXY_ALIAS);
      await this.attach(network.name, machine, MACHINE_ALIAS);
      const members = await this.step(() => this.docker.network(network.name));
      if (!members || !this.networkOk(members, botId, [proxy.id, machine.id])) {
        this.log("error", "bot network failed the isolation check", { botId });
        throw new LauncherFailure("isolation_failed");
      }
      await this.ensureVolume(botId);

      const credentialFile = this.files.write(botId, instanceId, credential);
      let id: string;
      try {
        id = await this.step(() =>
          this.docker.run({
            name: botContainerName(botId),
            image: this.settings.runnerImage,
            network: network.name,
            volume: botVolumeName(botId),
            credentialFile,
            labels: this.scoped({ [Label.role]: Role.bot, [Label.bot]: botId, [Label.instance]: instanceId }),
            env: this.runnerEnv(botId, instanceId),
          }),
        );
      } catch (error) {
        this.files.remove(botId, instanceId);
        // A failed `run` may still leave a created container behind.
        for (const c of await this.botContainers(botId).catch(() => [])) await this.removeContainer(c).catch(() => {});
        throw error;
      }

      const [started] = (await this.botContainers(botId)).filter((c) => c.id === id);
      const after = await this.step(() => this.docker.network(network.name));
      const expected = started?.running ? [proxy.id, machine.id, started.id] : [proxy.id, machine.id];
      if (
        !started ||
        !this.isolated(started, botId, instanceId) ||
        !after ||
        !this.networkOk(after, botId, expected) ||
        (started.running && !this.addressOk(started, botId))
      ) {
        this.log("error", "bot container failed the isolation check; removed", { botId });
        if (started) await this.removeContainer(started);
        else this.files.remove(botId, instanceId);
        throw new LauncherFailure("isolation_failed");
      }
      const instance = this.instanceOf(started);
      if (!instance) throw new LauncherFailure("docker_failed");
      this.log("info", "bot started", { botId, instanceId, state: instance.state });
      return instance;
    });
  }

  stop(botId: string): Promise<void> {
    if (!UUID.test(botId)) return Promise.reject(new LauncherFailure("invalid_request"));
    return this.lock.run(botId, async () => {
      for (const c of await this.botContainers(botId)) await this.removeContainer(c);
      const network = await this.step(() => this.docker.network(botNetworkName(botId)));
      if (network && network.labels[Label.scope] === this.settings.scope) await this.teardownNetwork(network);
      this.log("info", "bot stopped", { botId });
    });
  }

  /**
   * Brings Docker back in line after a crash of anything (launcher, proxy, machine entry, a container). Every bot is
   * read again and fixed under its own lock, so a start running at the same time is never undone:
   * - a bot network without its bot is removed; a bot whose network is missing, not internal or not private is removed;
   * - a bot container that is not exactly what `start` creates (limits, user, mounts, one network) is removed;
   * - the proxy and the machine entry are attached again to every bot network (a recreated proxy lost them), and a
   *   foreign member is disconnected; a network that still has someone else afterwards loses its bot;
   * - credential files of the bot without a container are deleted.
   */
  async reconcile(): Promise<void> {
    const containers = await this.step(() => this.docker.containers(this.scoped({ [Label.role]: Role.bot })));
    const networks = await this.step(() => this.docker.networks(this.scoped()));
    const botIds = new Set<string>(this.files.bots());
    for (const c of containers) {
      const id = c.labels[Label.bot] ?? "";
      if (UUID.test(id)) botIds.add(id);
    }
    for (const n of networks) {
      const id = n.labels[Label.bot] ?? "";
      if (UUID.test(id) && n.name === botNetworkName(id)) botIds.add(id);
    }
    for (const botId of botIds) {
      await this.lock
        .run(botId, () => this.reconcileBot(botId))
        .catch((error: unknown) => {
          this.log("error", "reconcile of a bot failed", {
            botId,
            code: error instanceof LauncherFailure ? error.code : "unknown",
          });
        });
    }
  }

  private async reconcileBot(botId: string): Promise<void> {
    const proxy = await this.proxy().catch(() => undefined);
    const machine = await this.machine().catch(() => undefined);
    const network = await this.step(() => this.docker.network(botNetworkName(botId)));
    const own = network && network.labels[Label.scope] === this.settings.scope ? network : undefined;
    let bots = await this.botContainers(botId);

    if (bots.length > 0 && (!own || !this.networkIsolated(own, botId))) {
      this.log("warn", "bot without its isolated network; removed", { botId });
      for (const c of bots) await this.removeContainer(c);
      bots = [];
    }
    const kept: ContainerInfo[] = [];
    for (const c of bots) {
      const ok =
        bots.length === 1 &&
        this.isolated(c, botId, c.labels[Label.instance] ?? "") &&
        (!c.running || this.addressOk(c, botId));
      if (ok) kept.push(c);
      else {
        this.log("warn", "bot container outside its isolation; removed", { botId });
        await this.removeContainer(c);
      }
    }
    bots = kept;

    if (bots.length === 0) {
      if (own) await this.teardownNetwork(own);
    } else if (own) {
      if (proxy) await this.attach(own.name, proxy, PROXY_ALIAS);
      if (machine) await this.attach(own.name, machine, MACHINE_ALIAS);
      const allowed = new Set([proxy?.id, machine?.id, ...bots.map((c) => c.id)]);
      const fresh = await this.step(() => this.docker.network(own.name));
      for (const member of fresh?.containers ?? []) {
        if (allowed.has(member)) continue;
        this.log("warn", "foreign container on a bot network; disconnected", { botId });
        await this.step(() => this.docker.disconnect(own.name, member));
      }
      const final = await this.step(() => this.docker.network(own.name));
      if (!final || !this.networkIsolated(final, botId) || final.containers.some((id) => !allowed.has(id))) {
        this.log("warn", "bot network could not be isolated; bot removed", { botId });
        for (const c of bots) await this.removeContainer(c);
        bots = [];
      }
    }

    // Only this bot's files, read under its lock: a file written by a concurrent start is never seen here early.
    const live = new Set(bots.map((c) => c.labels[Label.instance]));
    for (const instanceId of this.files.list(botId)) if (!live.has(instanceId)) this.files.remove(botId, instanceId);
  }

  private runnerEnv(botId: string, instanceId: string): Record<string, string> {
    const proxy = `http://${PROXY_ALIAS}:${PROXY_PORT}`;
    return {
      DISRUPTIVE_MACHINE_URL: `ws://${MACHINE_ALIAS}:${this.settings.machinePort}/api/machines/connect`,
      DISRUPTIVE_INSTANCE_ID: instanceId,
      DISRUPTIVE_BOT_ID: botId,
      DISRUPTIVE_MACHINE_CREDENTIAL_FILE: CREDENTIAL_TARGET,
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      http_proxy: proxy,
      https_proxy: proxy,
      NO_PROXY: BOT_NO_PROXY,
      no_proxy: BOT_NO_PROXY,
    };
  }

  /** The container is exactly what `runArgs` asks for: anything else means it is not isolated. */
  isolated(c: ContainerInfo, botId: string, instanceId: string): boolean {
    const network = botNetworkName(botId);
    const nets = Object.keys(c.networks);
    const volume = c.mounts.filter((m) => m.destination === BOT_HOME);
    const credential = c.mounts.filter((m) => m.destination === CREDENTIAL_TARGET);
    const others = c.mounts.filter((m) => m.destination !== BOT_HOME && m.destination !== CREDENTIAL_TARGET);
    return (
      c.labels[Label.scope] === this.settings.scope &&
      c.labels[Label.bot] === botId &&
      c.labels[Label.instance] === instanceId &&
      c.image === this.settings.runnerImage &&
      c.user === BOT_USER &&
      c.memory === BOT_MEMORY_BYTES &&
      c.memorySwap === BOT_MEMORY_BYTES &&
      c.nanoCpus === BOT_NANO_CPUS &&
      c.pidsLimit === BOT_PIDS_LIMIT &&
      !c.privileged &&
      c.readonlyRootfs &&
      c.capAdd.length === 0 &&
      c.capDrop.includes("ALL") &&
      c.securityOpt.some((o) => /^no-new-privileges(?:[:=]true)?$/.test(o)) &&
      c.networkMode === network &&
      c.pidMode === "" &&
      (c.ipcMode === "" || c.ipcMode === "private" || c.ipcMode === "shareable") &&
      // A running container is on its network only; an exited one shows no network or the same one.
      (nets.length === 0 ? !c.running : nets.length === 1 && nets[0] === network) &&
      volume.length === 1 &&
      volume[0]?.type === "volume" &&
      volume[0]?.name === botVolumeName(botId) &&
      volume[0]?.rw === true &&
      credential.length === 1 &&
      credential[0]?.type === "bind" &&
      credential[0]?.rw === false &&
      others.length === 0
    );
  }

  /** An isolated network of this bot (internal, private addressing, our labels). */
  private networkIsolated(network: NetworkInfo, botId: string): boolean {
    return (
      network.internal &&
      isPrivateAddressing(network.subnets) &&
      network.labels[Label.scope] === this.settings.scope &&
      network.labels[Label.bot] === botId
    );
  }

  /** Isolated, and its members are exactly `expected`: every one present, nobody else. */
  private networkOk(network: NetworkInfo, botId: string, expected: readonly string[]): boolean {
    const want = new Set(expected);
    const have = new Set(network.containers);
    return this.networkIsolated(network, botId) && have.size === want.size && [...want].every((id) => have.has(id));
  }

  /** The running container's address on its network is private. */
  private addressOk(c: ContainerInfo, botId: string): boolean {
    return isPrivateIpv4(c.networks[botNetworkName(botId)]?.ip ?? "");
  }

  private async ensureNetwork(botId: string): Promise<NetworkInfo> {
    const name = botNetworkName(botId);
    let network = await this.step(() => this.docker.network(name));
    if (!network) {
      await this.step(() => this.docker.createNetwork(name, this.scoped({ [Label.bot]: botId })));
      network = await this.step(() => this.docker.network(name));
    }
    if (!network || !this.networkIsolated(network, botId)) {
      this.log("error", "bot network is not an isolated network of this scope", { botId });
      throw new LauncherFailure("isolation_failed");
    }
    return network;
  }

  private async ensureVolume(botId: string): Promise<void> {
    const name = botVolumeName(botId);
    const labels = await this.step(() => this.docker.volumeLabels(name));
    if (labels === undefined) {
      await this.step(() => this.docker.createVolume(name, this.scoped({ [Label.bot]: botId })));
      return;
    }
    // A volume of another scope or bot is never mounted.
    if (labels[Label.scope] !== this.settings.scope || labels[Label.bot] !== botId) {
      this.log("error", "bot volume belongs to someone else", { botId });
      throw new LauncherFailure("isolation_failed");
    }
  }

  private async attach(network: string, container: ContainerInfo, alias: string): Promise<void> {
    if (container.networks[network]?.aliases.includes(alias)) return;
    if (container.networks[network]) await this.step(() => this.docker.disconnect(network, container.id));
    await this.step(() => this.docker.connect(network, container.id, alias));
  }

  private async teardownNetwork(network: NetworkInfo): Promise<void> {
    for (const member of network.containers) await this.step(() => this.docker.disconnect(network.name, member));
    await this.step(() => this.docker.removeNetwork(network.name));
  }

  private async removeContainer(c: ContainerInfo): Promise<void> {
    await this.step(() => this.docker.remove(c.id));
    const botId = c.labels[Label.bot];
    const instanceId = c.labels[Label.instance];
    if (botId && instanceId && UUID.test(botId) && UUID.test(instanceId)) this.files.remove(botId, instanceId);
  }
}
