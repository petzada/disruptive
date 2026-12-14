/**
 * In-memory Docker for the launcher's tests. It behaves like the daemon where it matters: unique container names,
 * `run` builds the container from `runArgs` (so the flags tested are the ones sent), network membership on both sides,
 * volumes that outlive containers, and an `await` at every call so concurrent operations really interleave.
 */
import {
  BOT_HOME,
  type ContainerInfo,
  type ContainerNetwork,
  CREDENTIAL_TARGET,
  type Docker,
  DockerError,
  type NetworkInfo,
  type RunSpec,
  runArgs,
} from "../docker.ts";

type MutableContainer = Omit<{ -readonly [K in keyof ContainerInfo]: ContainerInfo[K] }, "networks"> & {
  networks: Record<string, ContainerNetwork>;
};

let counter = 0;
const newId = () => (++counter).toString(16).padStart(64, "0");

export class FakeDocker implements Docker {
  readonly containerMap = new Map<string, MutableContainer>();
  readonly networkMap = new Map<
    string,
    { id: string; internal: boolean; labels: Record<string, string>; subnets?: string[] }
  >();
  /** Subnets of the networks `createNetwork` makes (a daemon whose pools were changed). */
  subnets: string[] = ["172.30.0.0/16"];
  /** `connect` answers ok but changes nothing (a member that never showed up). */
  dropConnect = false;
  readonly volumeMap = new Map<string, Record<string, string>>();
  /** Files each container sees in its volume, by volume name (to show a bot only reads its own volume). */
  readonly volumeFiles = new Map<string, Map<string, string>>();
  readonly calls: string[] = [];
  runCount = 0;
  /** Changes what `run` creates, to simulate a daemon that ignored a flag. */
  tamper: ((c: MutableContainer) => void) | undefined;
  failNext: string | undefined;

  private async tick(op: string): Promise<void> {
    this.calls.push(op);
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    if (this.failNext === op) {
      this.failNext = undefined;
      throw new DockerError(op);
    }
  }

  /** Adds a service container (proxy or machine entry) as compose would. */
  addService(name: string, labels: Record<string, string>, health: string | undefined = "healthy"): MutableContainer {
    const c: MutableContainer = {
      id: newId(),
      name,
      image: `${name}:test`,
      running: true,
      exitCode: undefined,
      health,
      labels,
      networks: {},
      user: "bun",
      memory: 0,
      memorySwap: 0,
      nanoCpus: 0,
      pidsLimit: 0,
      privileged: false,
      readonlyRootfs: true,
      capAdd: [],
      capDrop: ["ALL"],
      securityOpt: [],
      networkMode: "default",
      pidMode: "",
      ipcMode: "private",
      mounts: [],
    };
    this.containerMap.set(c.id, c);
    return c;
  }

  /** Recreates a service: same labels, new id, no bot networks (what `compose up --force-recreate` does). */
  recreate(c: MutableContainer): MutableContainer {
    this.removeSync(c.id);
    return this.addService(c.name, { ...c.labels }, c.health);
  }

  private matches(labels: Readonly<Record<string, string>>, have: Readonly<Record<string, string>>): boolean {
    return Object.entries(labels).every(([k, v]) => have[k] === v);
  }

  private snapshot(c: MutableContainer): ContainerInfo {
    return structuredClone(c);
  }

  private networkInfo(name: string): NetworkInfo | undefined {
    const n = this.networkMap.get(name);
    if (!n) return undefined;
    const containers = [...this.containerMap.values()].filter((c) => c.running && c.networks[name]).map((c) => c.id);
    return {
      id: n.id,
      name,
      internal: n.internal,
      labels: { ...n.labels },
      containers,
      subnets: [...(n.subnets ?? this.subnets)],
    };
  }

  async containers(labels: Readonly<Record<string, string>>): Promise<ContainerInfo[]> {
    await this.tick("containers");
    return [...this.containerMap.values()].filter((c) => this.matches(labels, c.labels)).map((c) => this.snapshot(c));
  }

  async network(name: string): Promise<NetworkInfo | undefined> {
    await this.tick("network");
    return this.networkInfo(name);
  }

  async networks(labels: Readonly<Record<string, string>>): Promise<NetworkInfo[]> {
    await this.tick("networks");
    return [...this.networkMap.entries()]
      .filter(([, n]) => this.matches(labels, n.labels))
      .map(([name]) => this.networkInfo(name) as NetworkInfo);
  }

  async createNetwork(name: string, labels: Readonly<Record<string, string>>): Promise<void> {
    await this.tick("createNetwork");
    if (this.networkMap.has(name)) throw new DockerError("network create");
    this.networkMap.set(name, { id: newId(), internal: true, labels: { ...labels }, subnets: [...this.subnets] });
  }

  async removeNetwork(name: string): Promise<void> {
    await this.tick("removeNetwork");
    const info = this.networkInfo(name);
    if (!info) throw new DockerError("network rm");
    if (info.containers.length > 0) throw new DockerError("network rm: in use");
    for (const c of this.containerMap.values()) delete c.networks[name];
    this.networkMap.delete(name);
  }

  async connect(network: string, containerId: string, alias: string): Promise<void> {
    await this.tick("connect");
    const c = this.containerMap.get(containerId);
    if (!c || !this.networkMap.has(network) || c.networks[network]) throw new DockerError("network connect");
    if (this.dropConnect) return;
    c.networks[network] = { ip: this.ipFor(network), aliases: [alias, c.id.slice(0, 12)] };
  }

  async disconnect(network: string, containerId: string): Promise<void> {
    await this.tick("disconnect");
    const c = this.containerMap.get(containerId);
    if (c) delete c.networks[network];
  }

  async volumeLabels(name: string): Promise<Readonly<Record<string, string>> | undefined> {
    await this.tick("volumeLabels");
    const labels = this.volumeMap.get(name);
    return labels ? { ...labels } : undefined;
  }

  async createVolume(name: string, labels: Readonly<Record<string, string>>): Promise<void> {
    await this.tick("createVolume");
    if (this.volumeMap.has(name)) throw new DockerError("volume create");
    this.volumeMap.set(name, { ...labels });
    this.volumeFiles.set(name, new Map());
  }

  private ipCounter = 2;
  private ipFor(_network: string): string {
    return `172.30.0.${this.ipCounter++}`;
  }

  /** The `docker run` argv of every run, for assertions. */
  readonly runArgv: string[][] = [];

  async run(spec: RunSpec): Promise<string> {
    const args = runArgs(spec);
    this.runArgv.push(args);
    await this.tick("run");
    this.runCount++;
    if ([...this.containerMap.values()].some((c) => c.name === spec.name)) throw new DockerError("run: name in use");
    if (!this.networkMap.has(spec.network)) throw new DockerError("run: no network");
    if (!this.volumeMap.has(spec.volume)) {
      this.volumeMap.set(spec.volume, {});
      this.volumeFiles.set(spec.volume, new Map());
    }
    const value = (flag: string) => args[args.indexOf(flag) + 1] ?? "";
    const c: MutableContainer = {
      id: newId(),
      name: spec.name,
      image: spec.image,
      running: true,
      exitCode: undefined,
      health: undefined,
      labels: { ...spec.labels },
      networks: { [spec.network]: { ip: this.ipFor(spec.network), aliases: [] } },
      user: value("--user"),
      memory: Number(value("--memory")),
      memorySwap: Number(value("--memory-swap")),
      nanoCpus: Number(value("--cpus")) * 1_000_000_000,
      pidsLimit: Number(value("--pids-limit")),
      privileged: args.includes("--privileged"),
      readonlyRootfs: args.includes("--read-only"),
      capAdd: [],
      capDrop: [value("--cap-drop")],
      securityOpt: [value("--security-opt")],
      networkMode: value("--network"),
      pidMode: "",
      ipcMode: "private",
      mounts: [
        {
          type: "volume",
          name: spec.volume,
          source: `/var/lib/docker/volumes/${spec.volume}`,
          destination: BOT_HOME,
          rw: true,
        },
        { type: "bind", source: spec.credentialFile, destination: CREDENTIAL_TARGET, rw: false },
      ],
    };
    this.tamper?.(c);
    this.containerMap.set(c.id, c);
    return c.id;
  }

  private removeSync(containerId: string): void {
    this.containerMap.delete(containerId);
  }

  async remove(containerId: string): Promise<void> {
    await this.tick("remove");
    this.removeSync(containerId);
  }

  /** Simulates the runner exiting (for example with 2 after a revoked credential). */
  exit(containerId: string, code: number): void {
    const c = this.containerMap.get(containerId);
    if (!c) return;
    c.running = false;
    c.exitCode = code;
    for (const n of Object.values(c.networks)) (n as { ip: string }).ip = "";
  }

  botContainers(botId: string): ContainerInfo[] {
    return [...this.containerMap.values()].filter((c) => c.labels["disruptive.bot"] === botId);
  }
}
