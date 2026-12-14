/**
 * The launcher's only way to Docker: a small, typed set of operations over the `docker` CLI, each one an argument
 * array (no shell). There is no generic "run this" entry. Networks are always created `--internal`, and every bot
 * container gets the same fixed flags from `runArgs`: user, limits, read-only root, no capabilities, one network, one
 * volume and the credential file. Nothing secret goes in an argument: the credential is a file mounted read-only.
 */

/** Labels the launcher reads and writes. */
export const Label = {
  scope: "disruptive.scope",
  role: "disruptive.role",
  bot: "disruptive.bot",
  instance: "disruptive.instance",
} as const;

export const Role = {
  proxy: "egress-proxy",
  machine: "bots-machine",
  bot: "bot-runner",
} as const;

/** Fixed limits of every bot container (ADR 0004): 2.5 GB of RAM without swap, 2 vCPU. */
export const BOT_MEMORY_BYTES = 2560 * 1024 * 1024;
export const BOT_NANO_CPUS = 2_000_000_000;
export const BOT_PIDS_LIMIT = 1024;
export const BOT_SHM_BYTES = 512 * 1024 * 1024;
/** Runner image user (apps/runner/Dockerfile): `bot`, uid and gid 10001. */
export const BOT_USER = "10001:10001";
export const BOT_UID = 10001;
export const BOT_HOME = "/home/bot";
export const CREDENTIAL_TARGET = "/run/disruptive/credential";
/** Seconds `docker stop` waits for the runner's SIGTERM before killing it. */
export const STOP_GRACE_SECONDS = 10;

export interface ContainerNetwork {
  readonly ip: string;
  readonly aliases: readonly string[];
}

export interface ContainerMount {
  readonly type: string;
  readonly name?: string;
  readonly source: string;
  readonly destination: string;
  readonly rw: boolean;
}

export interface ContainerInfo {
  readonly id: string;
  readonly name: string;
  readonly image: string;
  readonly running: boolean;
  readonly exitCode: number | undefined;
  /** `healthy`, `unhealthy`, `starting`, or undefined without a healthcheck. */
  readonly health: string | undefined;
  readonly labels: Readonly<Record<string, string>>;
  readonly networks: Readonly<Record<string, ContainerNetwork>>;
  readonly user: string;
  readonly memory: number;
  readonly memorySwap: number;
  readonly nanoCpus: number;
  readonly pidsLimit: number;
  readonly privileged: boolean;
  readonly readonlyRootfs: boolean;
  readonly capAdd: readonly string[];
  readonly capDrop: readonly string[];
  readonly securityOpt: readonly string[];
  readonly networkMode: string;
  readonly pidMode: string;
  readonly ipcMode: string;
  readonly mounts: readonly ContainerMount[];
}

export interface NetworkInfo {
  readonly id: string;
  readonly name: string;
  readonly internal: boolean;
  readonly labels: Readonly<Record<string, string>>;
  /** Containers attached now, by id. */
  readonly containers: readonly string[];
  /** IPAM subnets (CIDR) of the network. */
  readonly subnets: readonly string[];
}

export interface RunSpec {
  readonly name: string;
  readonly image: string;
  readonly network: string;
  readonly volume: string;
  readonly credentialFile: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly env: Readonly<Record<string, string>>;
}

export interface Docker {
  /** Containers (running or not) carrying every label of `labels`. */
  containers(labels: Readonly<Record<string, string>>): Promise<ContainerInfo[]>;
  network(name: string): Promise<NetworkInfo | undefined>;
  networks(labels: Readonly<Record<string, string>>): Promise<NetworkInfo[]>;
  /** Always `--internal`: a bot network never has a route out. */
  createNetwork(name: string, labels: Readonly<Record<string, string>>): Promise<void>;
  removeNetwork(name: string): Promise<void>;
  connect(network: string, containerId: string, alias: string): Promise<void>;
  disconnect(network: string, containerId: string): Promise<void>;
  volumeLabels(name: string): Promise<Readonly<Record<string, string>> | undefined>;
  createVolume(name: string, labels: Readonly<Record<string, string>>): Promise<void>;
  /** Starts a bot container with the fixed flags of `runArgs`. Returns its id. */
  run(spec: RunSpec): Promise<string>;
  /** Stops (SIGTERM, then kill after the grace period) and removes a container. Its volumes stay. */
  remove(containerId: string): Promise<void>;
}

export class DockerError extends Error {
  constructor(readonly op: string) {
    super(`docker ${op} failed`);
    this.name = "DockerError";
  }
}

const NAME = /^[a-z0-9][a-z0-9_.-]{0,127}$/;
const LABEL_KEY = /^[a-z0-9.-]{1,64}$/;
const LABEL_VALUE = /^[A-Za-z0-9._:-]{0,128}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const ENV_VALUE = /^[\x20-\x7e]{0,512}$/;
const PATH = /^\/[A-Za-z0-9._/-]{1,255}$/;
const IMAGE = /^[a-z0-9][a-z0-9._/:@-]{0,254}$/;

function check(ok: boolean, what: string): void {
  if (!ok) throw new DockerError(`invalid ${what}`);
}

function labelArgs(labels: Readonly<Record<string, string>>): string[] {
  const args: string[] = [];
  for (const [key, value] of Object.entries(labels)) {
    check(LABEL_KEY.test(key) && LABEL_VALUE.test(value), "label");
    args.push("--label", `${key}=${value}`);
  }
  return args;
}

function filterArgs(labels: Readonly<Record<string, string>>): string[] {
  const args: string[] = [];
  for (const [key, value] of Object.entries(labels)) {
    check(LABEL_KEY.test(key) && LABEL_VALUE.test(value), "label");
    args.push("--filter", `label=${key}=${value}`);
  }
  return args;
}

/**
 * Arguments of `docker run` for a bot container. Everything except names, labels and environment is fixed here: the
 * caller cannot choose image flags, capabilities, mounts, limits, user or command.
 */
export function runArgs(spec: RunSpec): string[] {
  check(NAME.test(spec.name) && NAME.test(spec.network) && NAME.test(spec.volume), "name");
  check(IMAGE.test(spec.image), "image");
  check(PATH.test(spec.credentialFile) && !spec.credentialFile.includes(".."), "path");
  const env: string[] = [];
  for (const [key, value] of Object.entries(spec.env)) {
    check(ENV_KEY.test(key) && ENV_VALUE.test(value), "env");
    env.push("--env", `${key}=${value}`);
  }
  return [
    "run",
    "--detach",
    "--name",
    spec.name,
    ...labelArgs(spec.labels),
    "--network",
    spec.network,
    "--user",
    BOT_USER,
    "--memory",
    String(BOT_MEMORY_BYTES),
    "--memory-swap",
    String(BOT_MEMORY_BYTES),
    "--cpus",
    "2",
    "--pids-limit",
    String(BOT_PIDS_LIMIT),
    "--shm-size",
    String(BOT_SHM_BYTES),
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges=true",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=512m",
    "--mount",
    `type=volume,src=${spec.volume},dst=${BOT_HOME}`,
    "--mount",
    `type=bind,src=${spec.credentialFile},dst=${CREDENTIAL_TARGET},readonly`,
    "--restart",
    "no",
    "--init",
    "--log-driver",
    "json-file",
    "--log-opt",
    "max-size=10m",
    "--log-opt",
    "max-file=3",
    ...env,
    spec.image,
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// Parsing `docker inspect`

type Json = Record<string, unknown>;

const obj = (value: unknown): Json => (typeof value === "object" && value !== null ? (value as Json) : {});
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const strs = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
const labelsOf = (value: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj(value))) if (typeof v === "string") out[k] = v;
  return out;
};

export function parseContainer(raw: unknown): ContainerInfo {
  const c = obj(raw);
  const state = obj(c.State);
  const config = obj(c.Config);
  const host = obj(c.HostConfig);
  const networks: Record<string, ContainerNetwork> = {};
  for (const [name, value] of Object.entries(obj(obj(c.NetworkSettings).Networks))) {
    const n = obj(value);
    networks[name] = { ip: str(n.IPAddress), aliases: strs(n.Aliases) };
  }
  const health = obj(state.Health).Status;
  const running = state.Running === true;
  return {
    id: str(c.Id),
    name: str(c.Name).replace(/^\//, ""),
    image: str(config.Image),
    running,
    exitCode: running ? undefined : typeof state.ExitCode === "number" ? state.ExitCode : undefined,
    health: typeof health === "string" ? health : undefined,
    labels: labelsOf(config.Labels),
    networks,
    user: str(config.User),
    memory: num(host.Memory),
    memorySwap: num(host.MemorySwap),
    nanoCpus: num(host.NanoCpus),
    pidsLimit: num(host.PidsLimit),
    privileged: host.Privileged === true,
    readonlyRootfs: host.ReadonlyRootfs === true,
    capAdd: strs(host.CapAdd),
    capDrop: strs(host.CapDrop),
    securityOpt: strs(host.SecurityOpt),
    networkMode: str(host.NetworkMode),
    pidMode: str(host.PidMode),
    ipcMode: str(host.IpcMode),
    mounts: (Array.isArray(c.Mounts) ? c.Mounts : []).map((m) => {
      const mount = obj(m);
      const name = str(mount.Name);
      return {
        type: str(mount.Type),
        ...(name ? { name } : {}),
        source: str(mount.Source),
        destination: str(mount.Destination),
        rw: mount.RW === true,
      };
    }),
  };
}

export function parseNetwork(raw: unknown): NetworkInfo {
  const n = obj(raw);
  return {
    id: str(n.Id),
    name: str(n.Name),
    internal: n.Internal === true,
    labels: labelsOf(n.Labels),
    containers: Object.keys(obj(n.Containers)),
    subnets: (Array.isArray(obj(n.IPAM).Config) ? (obj(n.IPAM).Config as unknown[]) : [])
      .map((c) => str(obj(c).Subnet))
      .filter((s) => s.length > 0),
  };
}

const ipv4 = (text: string): number | undefined => {
  const parts = text.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return undefined;
    value = value * 256 + Number(part);
  }
  return value;
};

const inRange = (address: number, base: string, bits: number) => {
  const start = ipv4(base) as number;
  const size = 2 ** (32 - bits);
  return address >= start && address < start + size;
};

/** An IPv4 address in 10/8, 172.16/12 or 192.168/16 (where Docker's default pools live). */
export function isPrivateIpv4(address: string): boolean {
  const value = ipv4(address);
  if (value === undefined) return false;
  return inRange(value, "10.0.0.0", 8) || inRange(value, "172.16.0.0", 12) || inRange(value, "192.168.0.0", 16);
}

/**
 * A bot network's addressing is private (deploy/egress/README.md item 6): at least one subnet, every IPv4 subnet whole
 * inside a private range and every IPv6 subnet inside fc00::/7 (ULA). A public range would be reachable by the proxy.
 */
export function isPrivateAddressing(subnets: readonly string[]): boolean {
  if (subnets.length === 0) return false;
  return subnets.every((subnet) => {
    const [base = "", rawBits = ""] = subnet.split("/");
    const bits = Number(rawBits);
    if (!/^\d{1,3}$/.test(rawBits)) return false;
    if (base.includes(":")) return bits >= 7 && bits <= 128 && /^f[cd][0-9a-f]{0,2}:/i.test(base);
    const start = ipv4(base);
    if (start === undefined || bits < 8 || bits > 32) return false;
    const last = start + 2 ** (32 - bits) - 1;
    const lastText = [24, 16, 8, 0].map((s) => Math.floor(last / 2 ** s) % 256).join(".");
    return sameRange(base, lastText);
  });
}

function sameRange(a: string, b: string): boolean {
  const ranges: Array<[string, number]> = [
    ["10.0.0.0", 8],
    ["172.16.0.0", 12],
    ["192.168.0.0", 16],
  ];
  const va = ipv4(a) as number;
  const vb = ipv4(b) as number;
  return ranges.some(([base, bits]) => inRange(va, base, bits) && inRange(vb, base, bits));
}

// ---------------------------------------------------------------------------------------------------------------
// The CLI implementation

export type Exec = (args: readonly string[]) => Promise<{ exitCode: number; stdout: string }>;

/** Runs `docker` with an argument array. stderr is discarded: it may echo names, never needed in logs. */
export const bunExec =
  (binary = "docker"): Exec =>
  async (args) => {
    const proc = Bun.spawn([binary, ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { exitCode, stdout };
  };

function lines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function parseArray(text: string): unknown[] {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

export class CliDocker implements Docker {
  constructor(private readonly exec: Exec = bunExec()) {}

  private async ok(op: string, args: readonly string[]): Promise<string> {
    const result = await this.exec(args);
    if (result.exitCode !== 0) throw new DockerError(op);
    return result.stdout;
  }

  async containers(labels: Readonly<Record<string, string>>): Promise<ContainerInfo[]> {
    const ids = lines(await this.ok("ps", ["ps", "--all", "--quiet", "--no-trunc", ...filterArgs(labels)]));
    if (ids.length === 0) return [];
    // A container removed between `ps` and `inspect` makes the exit code 1; the others are still printed.
    const result = await this.exec(["inspect", "--type", "container", ...ids]);
    const parsed = parseArray(result.stdout);
    if (result.exitCode !== 0 && parsed.length === 0) throw new DockerError("inspect");
    return parsed.map(parseContainer);
  }

  async network(name: string): Promise<NetworkInfo | undefined> {
    check(NAME.test(name), "name");
    const ids = lines(await this.ok("network ls", ["network", "ls", "--quiet", "--filter", `name=^${name}$`]));
    if (ids.length === 0) return undefined;
    const result = await this.exec(["network", "inspect", name]);
    const [first] = parseArray(result.stdout);
    if (result.exitCode !== 0 || first === undefined) return undefined;
    return parseNetwork(first);
  }

  async networks(labels: Readonly<Record<string, string>>): Promise<NetworkInfo[]> {
    const ids = lines(await this.ok("network ls", ["network", "ls", "--quiet", "--no-trunc", ...filterArgs(labels)]));
    if (ids.length === 0) return [];
    const result = await this.exec(["network", "inspect", ...ids]);
    const parsed = parseArray(result.stdout);
    if (result.exitCode !== 0 && parsed.length === 0) throw new DockerError("network inspect");
    return parsed.map(parseNetwork);
  }

  async createNetwork(name: string, labels: Readonly<Record<string, string>>): Promise<void> {
    check(NAME.test(name), "name");
    await this.ok("network create", [
      "network",
      "create",
      "--internal",
      "--driver",
      "bridge",
      ...labelArgs(labels),
      name,
    ]);
  }

  async removeNetwork(name: string): Promise<void> {
    check(NAME.test(name), "name");
    await this.ok("network rm", ["network", "rm", name]);
  }

  async connect(network: string, containerId: string, alias: string): Promise<void> {
    check(NAME.test(network) && NAME.test(alias) && /^[a-f0-9]{12,64}$/.test(containerId), "name");
    await this.ok("network connect", ["network", "connect", "--alias", alias, network, containerId]);
  }

  async disconnect(network: string, containerId: string): Promise<void> {
    check(NAME.test(network) && /^[a-f0-9]{12,64}$/.test(containerId), "name");
    await this.ok("network disconnect", ["network", "disconnect", "--force", network, containerId]);
  }

  async volumeLabels(name: string): Promise<Readonly<Record<string, string>> | undefined> {
    check(NAME.test(name), "name");
    const names = lines(await this.ok("volume ls", ["volume", "ls", "--quiet", "--filter", `name=^${name}$`]));
    if (!names.includes(name)) return undefined;
    const [first] = parseArray(await this.ok("volume inspect", ["volume", "inspect", name]));
    return labelsOf(obj(first).Labels);
  }

  async createVolume(name: string, labels: Readonly<Record<string, string>>): Promise<void> {
    check(NAME.test(name), "name");
    await this.ok("volume create", ["volume", "create", ...labelArgs(labels), name]);
  }

  async run(spec: RunSpec): Promise<string> {
    const [id] = lines(await this.ok("run", runArgs(spec)));
    if (id === undefined || !/^[a-f0-9]{12,64}$/.test(id)) throw new DockerError("run");
    return id;
  }

  async remove(containerId: string): Promise<void> {
    check(/^[a-f0-9]{12,64}$/.test(containerId), "name");
    // `stop` fails on a container that is already gone; `rm --force` settles both cases.
    await this.exec(["stop", "--time", String(STOP_GRACE_SECONDS), containerId]);
    const result = await this.exec(["rm", "--force", containerId]);
    if (result.exitCode !== 0) {
      const still = await this.exec(["inspect", "--type", "container", "--format", "{{.Id}}", containerId]);
      if (still.exitCode === 0) throw new DockerError("rm");
    }
  }
}
