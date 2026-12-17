// Launcher restrito (spec M2-03, issue #163): concorrência, volume, isolamento, reconciliação e proxy indisponível,
// com um Docker em memória. A integração com Docker de verdade fica em test/integration.sh.
import { beforeEach, describe, expect, test } from "bun:test";

import { memoryCredentialFiles } from "../src/credentials.ts";
import { BOT_MEMORY_BYTES, BOT_NANO_CPUS, isPrivateAddressing, isPrivateIpv4, Label, Role } from "../src/docker.ts";
import {
  BOT_NO_PROXY,
  botContainerName,
  botNetworkName,
  botVolumeName,
  Launcher,
  LauncherFailure,
  MACHINE_ALIAS,
  PROXY_ALIAS,
} from "../src/launcher.ts";
import { FakeDocker } from "../src/testing/fake-docker.ts";

const SCOPE = "disruptive";
const IMAGE = "disruptive-runner:test";
const BOT_A = "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9";
const BOT_B = "0c9e8b7a-1d2e-4f30-8a4b-5c6d7e8f9a0b";
const INSTANCE_1 = "7d3f2a50-6a1e-4c1b-9f0e-2b6f4c1d8a11";
const INSTANCE_2 = "3b1f5e2d-4c6a-4d8e-9f0a-1b2c3d4e5f60";
const INSTANCE_3 = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const SECRET_1 = "s".repeat(43);
const SECRET_2 = "t".repeat(43);

let docker: FakeDocker;
let files: ReturnType<typeof memoryCredentialFiles>;
let logs: string[];
let launcher: Launcher;
let proxy: ReturnType<FakeDocker["addService"]>;
let machine: ReturnType<FakeDocker["addService"]>;

beforeEach(() => {
  docker = new FakeDocker();
  files = memoryCredentialFiles();
  logs = [];
  proxy = docker.addService("egress-proxy", { [Label.scope]: SCOPE, [Label.role]: Role.proxy });
  machine = docker.addService("bots-machine", { [Label.scope]: SCOPE, [Label.role]: Role.machine });
  launcher = new Launcher(docker, files, { scope: SCOPE, runnerImage: IMAGE, machinePort: 3100 }, (l, m, f) =>
    logs.push(JSON.stringify({ l, m, ...f })),
  );
});

const failureOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (error) {
    return error instanceof LauncherFailure ? error.code : "other";
  }
  return "none";
};

describe("start", () => {
  test("um container isolado por bot: rede interna com proxy e canal de máquina, limites fixos e volume próprio", async () => {
    const instance = await launcher.start(BOT_A, INSTANCE_1, SECRET_1);
    expect(instance).toMatchObject({ botId: BOT_A, instanceId: INSTANCE_1, state: "running" });
    expect(instance.address).toMatch(/^172\./);

    const network = await docker.network(botNetworkName(BOT_A));
    expect(network?.internal).toBe(true);
    expect(network?.labels).toEqual({ [Label.scope]: SCOPE, [Label.bot]: BOT_A });
    const [bot] = docker.botContainers(BOT_A);
    expect([...(network?.containers ?? [])].sort()).toEqual([proxy.id, machine.id, bot?.id].sort() as string[]);
    expect(docker.containerMap.get(proxy.id)?.networks[botNetworkName(BOT_A)]?.aliases).toContain(PROXY_ALIAS);
    expect(docker.containerMap.get(machine.id)?.networks[botNetworkName(BOT_A)]?.aliases).toContain(MACHINE_ALIAS);

    expect(bot?.name).toBe(botContainerName(BOT_A));
    expect(bot?.memory).toBe(BOT_MEMORY_BYTES);
    expect(bot?.memorySwap).toBe(BOT_MEMORY_BYTES);
    expect(bot?.nanoCpus).toBe(BOT_NANO_CPUS);
    expect(bot?.user).toBe("10001:10001");
    expect(bot?.privileged).toBe(false);
    expect(bot?.readonlyRootfs).toBe(true);
    expect(Object.keys(bot?.networks ?? {})).toEqual([botNetworkName(BOT_A)]);
    expect(bot?.mounts.find((m) => m.destination === "/home/bot")?.name).toBe(botVolumeName(BOT_A));
    expect(files.files.get(INSTANCE_1)).toBe(SECRET_1);
  });

  test("a credencial nunca vai para argumento, ambiente ou log", async () => {
    await launcher.start(BOT_A, INSTANCE_1, SECRET_1);
    const argv = docker.runArgv.flat().join(" ");
    expect(argv).not.toContain(SECRET_1);
    expect(argv).toContain("DISRUPTIVE_MACHINE_CREDENTIAL_FILE=/run/disruptive/credential");
    expect(argv).toContain("HTTPS_PROXY=http://egress:3128");
    expect(argv).toContain("DISRUPTIVE_MACHINE_URL=ws://machine:3100/api/machines/connect");
    expect(argv).not.toContain("docker.sock");
    expect(argv).not.toContain("--privileged");
    expect(logs.join("\n")).not.toContain(SECRET_1);
  });

  test("NO_PROXY e no_proxy cobrem a entrada e o loopback do container (issue #347)", async () => {
    await launcher.start(BOT_A, INSTANCE_1, SECRET_1);
    const argv = docker.runArgv.flat();
    for (const key of ["NO_PROXY", "no_proxy"]) {
      const entry = argv.find((a) => a.startsWith(`${key}=`));
      expect(entry).toBeDefined();
      const hosts = (entry ?? "").slice(key.length + 1).split(",");
      for (const host of [MACHINE_ALIAS, "localhost", "127.0.0.1", "::1"]) expect(hosts).toContain(host);
      // O proxy de saída nunca entra na lista: todo o resto passa por ele.
      expect(hosts).not.toContain(PROXY_ALIAS);
    }
    expect(BOT_NO_PROXY).toBe("machine,localhost,127.0.0.1,::1");
  });

  test("concorrência: dez pedidos ao mesmo tempo criam um só container", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => launcher.start(BOT_A, INSTANCE_1, SECRET_1)));
    expect(new Set(results.map((r) => r.instanceId))).toEqual(new Set([INSTANCE_1]));
    expect(docker.runCount).toBe(1);
    expect(docker.botContainers(BOT_A)).toHaveLength(1);
    expect((await docker.networks({ [Label.bot]: BOT_A })).length).toBe(1);
  });

  test("concorrência entre instâncias diferentes termina com um container, o da última", async () => {
    await Promise.all([
      launcher.start(BOT_A, INSTANCE_1, SECRET_1),
      launcher.start(BOT_A, INSTANCE_2, SECRET_2),
      launcher.start(BOT_A, INSTANCE_3, SECRET_2),
    ]);
    const bots = docker.botContainers(BOT_A);
    expect(bots).toHaveLength(1);
    expect(bots[0]?.labels[Label.instance]).toBe(INSTANCE_3);
    // A credencial das instâncias substituídas sai junto com o container.
    expect(files.ids()).toEqual([INSTANCE_3]);
  });

  test("Docker recusa um segundo container com o mesmo nome (proteção entre reinícios do launcher)", async () => {
    await launcher.start(BOT_A, INSTANCE_1, SECRET_1);
    const other = new Launcher(docker, files, { scope: SCOPE, runnerImage: IMAGE, machinePort: 3100 });
    // Outro processo do launcher, sem a trava deste: substitui, nunca duplica.
    await Promise.all([other.start(BOT_A, INSTANCE_2, SECRET_2), launcher.start(BOT_A, INSTANCE_3, SECRET_2)]).catch(
      () => {},
    );
    expect(docker.botContainers(BOT_A).length).toBeLessThanOrEqual(1);
  });
});

describe("volume e isolamento entre bots", () => {
  test("parar e retomar preserva o volume; a rede e a credencial saem", async () => {
    await launcher.start(BOT_A, INSTANCE_1, SECRET_1);
    docker.volumeFiles.get(botVolumeName(BOT_A))?.set("repo/README.md", "oi");
    await launcher.stop(BOT_A);
    expect(docker.botContainers(BOT_A)).toHaveLength(0);
    expect(await docker.network(botNetworkName(BOT_A))).toBeUndefined();
    expect(docker.volumeMap.has(botVolumeName(BOT_A))).toBe(true);
    expect(files.ids()).toEqual([]);
    expect(docker.containerMap.get(proxy.id)?.networks[botNetworkName(BOT_A)]).toBeUndefined();

    await launcher.start(BOT_A, INSTANCE_2, SECRET_2);
    const [bot] = docker.botContainers(BOT_A);
    const volume = bot?.mounts.find((m) => m.destination === "/home/bot")?.name ?? "";
    expect(volume).toBe(botVolumeName(BOT_A));
    expect(docker.volumeFiles.get(volume)?.get("repo/README.md")).toBe("oi");
  });

  test("stop é idempotente", async () => {
    await launcher.stop(BOT_A);
    await launcher.start(BOT_A, INSTANCE_1, SECRET_1);
    await launcher.stop(BOT_A);
    await launcher.stop(BOT_A);
    expect(docker.botContainers(BOT_A)).toHaveLength(0);
  });

  test("um bot não monta o volume nem entra na rede do outro", async () => {
    await launcher.start(BOT_A, INSTANCE_1, SECRET_1);
    await launcher.start(BOT_B, INSTANCE_2, SECRET_2);
    const [a] = docker.botContainers(BOT_A);
    const [b] = docker.botContainers(BOT_B);
    expect(a?.mounts.map((m) => m.name ?? m.source)).not.toContain(botVolumeName(BOT_B));
    expect(b?.mounts.map((m) => m.name ?? m.source)).not.toContain(botVolumeName(BOT_A));
    const netA = await docker.network(botNetworkName(BOT_A));
    const netB = await docker.network(botNetworkName(BOT_B));
    expect(netA?.containers).not.toContain(b?.id as string);
    expect(netB?.containers).not.toContain(a?.id as string);
    // Cada container recebe só a própria credencial.
    expect(a?.mounts.find((m) => m.type === "bind")?.source).toEndWith(INSTANCE_1);
    expect(b?.mounts.find((m) => m.type === "bind")?.source).toEndWith(INSTANCE_2);
  });

  test("volume de outro escopo ou de outro bot nunca é montado", async () => {
    docker.volumeMap.set(botVolumeName(BOT_A), { [Label.scope]: "outro", [Label.bot]: BOT_A });
    expect(await failureOf(launcher.start(BOT_A, INSTANCE_1, SECRET_1))).toBe("isolation_failed");
    expect(docker.runCount).toBe(0);
  });
});

describe("falha fechada", () => {
  test("sem proxy, nada sobe", async () => {
    docker.containerMap.delete(proxy.id);
    expect(await failureOf(launcher.start(BOT_A, INSTANCE_1, SECRET_1))).toBe("proxy_unavailable");
    expect(docker.runCount).toBe(0);
    expect(docker.networkMap.size).toBe(0);
    expect(files.ids()).toEqual([]);
  });

  test("proxy sem saúde, parado ou em dobro: nada sobe", async () => {
    for (const setup of [
      () => {
        proxy.health = "unhealthy";
      },
      () => {
        proxy.health = "starting";
      },
      () => {
        proxy.running = false;
      },
      () => {
        docker.addService("egress-proxy-2", { [Label.scope]: SCOPE, [Label.role]: Role.proxy });
      },
    ]) {
      beforeEachReset();
      setup();
      expect(await failureOf(launcher.start(BOT_A, INSTANCE_1, SECRET_1))).toBe("proxy_unavailable");
      expect(docker.runCount).toBe(0);
    }
  });

  test("proxy de outro escopo não conta", async () => {
    proxy.labels = { [Label.scope]: "outro", [Label.role]: Role.proxy };
    expect(await failureOf(launcher.start(BOT_A, INSTANCE_1, SECRET_1))).toBe("proxy_unavailable");
  });

  test("sem o canal de máquina, nada sobe", async () => {
    machine.running = false;
    expect(await failureOf(launcher.start(BOT_A, INSTANCE_1, SECRET_1))).toBe("machine_unavailable");
    expect(docker.runCount).toBe(0);
  });

  test("rede do bot que não é interna é recusada", async () => {
    docker.networkMap.set(botNetworkName(BOT_A), {
      id: "n1",
      internal: false,
      labels: { [Label.scope]: SCOPE, [Label.bot]: BOT_A },
    });
    expect(await failureOf(launcher.start(BOT_A, INSTANCE_1, SECRET_1))).toBe("isolation_failed");
    expect(docker.runCount).toBe(0);
  });

  test("rede com membro estranho é recusada", async () => {
    await docker.createNetwork(botNetworkName(BOT_A), { [Label.scope]: SCOPE, [Label.bot]: BOT_A });
    const intruder = docker.addService("intruso", {});
    await docker.connect(botNetworkName(BOT_A), intruder.id, "x");
    expect(await failureOf(launcher.start(BOT_A, INSTANCE_1, SECRET_1))).toBe("isolation_failed");
    expect(docker.runCount).toBe(0);
  });

  test("container que não ficou como pedido é removido (privilegiado, outra rede, sem limite)", async () => {
    const tampers: Array<(c: Parameters<NonNullable<FakeDocker["tamper"]>>[0]) => void> = [
      (c) => {
        c.privileged = true;
      },
      (c) => {
        c.networks = { ...c.networks, bridge: { ip: "172.17.0.2", aliases: [] } };
      },
      (c) => {
        c.memory = 0;
      },
      (c) => {
        c.nanoCpus = 0;
      },
      (c) => {
        c.readonlyRootfs = false;
      },
      (c) => {
        c.capAdd = ["NET_ADMIN"];
      },
      (c) => {
        c.user = "0";
      },
      (c) => {
        c.mounts = [...c.mounts, { type: "bind", source: "/var/run/docker.sock", destination: "/d", rw: true }];
      },
    ];
    for (const tamper of tampers) {
      beforeEachReset();
      docker.tamper = tamper;
      expect(await failureOf(launcher.start(BOT_A, INSTANCE_1, SECRET_1))).toBe("isolation_failed");
      expect(docker.botContainers(BOT_A)).toHaveLength(0);
      expect(files.ids()).toEqual([]);
    }
  });

  test("erro do Docker no run não deixa credencial para trás", async () => {
    docker.failNext = "run";
    expect(await failureOf(launcher.start(BOT_A, INSTANCE_1, SECRET_1))).toBe("docker_failed");
    expect(files.ids()).toEqual([]);
  });

  test("ids inválidos são recusados antes do Docker", async () => {
    expect(await failureOf(launcher.start("../etc", INSTANCE_1, SECRET_1))).toBe("invalid_request");
    expect(await failureOf(launcher.stop("x"))).toBe("invalid_request");
    expect(docker.calls).toEqual([]);
  });
});

describe("reconciliação", () => {
  test("rede de bot sem bot é removida", async () => {
    await launcher.start(BOT_A, INSTANCE_1, SECRET_1);
    const [bot] = docker.botContainers(BOT_A);
    docker.containerMap.delete(bot?.id as string); // container sumiu com o launcher fora do ar
    await launcher.reconcile();
    expect(await docker.network(botNetworkName(BOT_A))).toBeUndefined();
    expect(files.ids()).toEqual([]);
  });

  test("proxy recriado volta a ser ligado a toda rede de bot", async () => {
    await launcher.start(BOT_A, INSTANCE_1, SECRET_1);
    await launcher.start(BOT_B, INSTANCE_2, SECRET_2);
    const fresh = docker.recreate(proxy);
    expect(fresh.networks[botNetworkName(BOT_A)]).toBeUndefined();
    await launcher.reconcile();
    const now = docker.containerMap.get(fresh.id);
    expect(now?.networks[botNetworkName(BOT_A)]?.aliases).toContain(PROXY_ALIAS);
    expect(now?.networks[botNetworkName(BOT_B)]?.aliases).toContain(PROXY_ALIAS);
  });

  test("canal de máquina recriado também volta às redes", async () => {
    await launcher.start(BOT_A, INSTANCE_1, SECRET_1);
    const fresh = docker.recreate(machine);
    await launcher.reconcile();
    expect(docker.containerMap.get(fresh.id)?.networks[botNetworkName(BOT_A)]?.aliases).toContain(MACHINE_ALIAS);
  });

  test("bot cuja rede sumiu é removido", async () => {
    await launcher.start(BOT_A, INSTANCE_1, SECRET_1);
    docker.networkMap.delete(botNetworkName(BOT_A));
    await launcher.reconcile();
    expect(docker.botContainers(BOT_A)).toHaveLength(0);
  });

  test("bot ligado a outra rede é removido e membro estranho é desligado", async () => {
    await launcher.start(BOT_A, INSTANCE_1, SECRET_1);
    await launcher.start(BOT_B, INSTANCE_2, SECRET_2);
    const [a] = docker.botContainers(BOT_A);
    await docker.connect(botNetworkName(BOT_B), a?.id as string, "x");
    const intruder = docker.addService("intruso", {});
    await docker.connect(botNetworkName(BOT_B), intruder.id, "y");
    await launcher.reconcile();
    expect(docker.botContainers(BOT_A)).toHaveLength(0);
    expect(docker.containerMap.get(intruder.id)?.networks[botNetworkName(BOT_B)]).toBeUndefined();
    expect(docker.botContainers(BOT_B)).toHaveLength(1);
  });

  test("credencial sem container é apagada", async () => {
    files.write(BOT_A, INSTANCE_3, SECRET_2);
    await launcher.reconcile();
    expect(files.ids()).toEqual([]);
  });

  test("não toca em nada de outro escopo", async () => {
    const other = new Launcher(docker, memoryCredentialFiles(), {
      scope: "it-1",
      runnerImage: IMAGE,
      machinePort: 3100,
    });
    docker.addService("p2", { [Label.scope]: "it-1", [Label.role]: Role.proxy });
    docker.addService("m2", { [Label.scope]: "it-1", [Label.role]: Role.machine });
    await launcher.start(BOT_A, INSTANCE_1, SECRET_1);
    await other.reconcile();
    expect(docker.botContainers(BOT_A)).toHaveLength(1);
    expect(await docker.network(botNetworkName(BOT_A))).toBeDefined();
  });

  test("list mostra a instância e o código de saída depois que o runner sai", async () => {
    await launcher.start(BOT_A, INSTANCE_1, SECRET_1);
    const [bot] = docker.botContainers(BOT_A);
    docker.exit(bot?.id as string, 2);
    expect(await launcher.list()).toEqual([{ botId: BOT_A, instanceId: INSTANCE_1, state: "stopped", exitCode: 2 }]);
    // Retomar com outra credencial substitui o container parado e mantém o volume.
    await launcher.start(BOT_A, INSTANCE_2, SECRET_2);
    expect(docker.botContainers(BOT_A)).toHaveLength(1);
    expect((await launcher.list())[0]).toMatchObject({ instanceId: INSTANCE_2, state: "running" });
  });
});

function beforeEachReset(): void {
  docker = new FakeDocker();
  files = memoryCredentialFiles();
  proxy = docker.addService("egress-proxy", { [Label.scope]: SCOPE, [Label.role]: Role.proxy });
  machine = docker.addService("bots-machine", { [Label.scope]: SCOPE, [Label.role]: Role.machine });
  launcher = new Launcher(docker, files, { scope: SCOPE, runnerImage: IMAGE, machinePort: 3100 });
}

describe("correção 1: isolamento estrito e reconciliação sob trava", () => {
  test("reconciliação concorrente com start nunca apaga a credencial recém-escrita", async () => {
    for (let round = 0; round < 5; round++) {
      beforeEachReset();
      const instance = [INSTANCE_1, INSTANCE_2, INSTANCE_3][round % 3] as string;
      await Promise.all([launcher.reconcile(), launcher.start(BOT_A, instance, SECRET_1), launcher.reconcile()]);
      await launcher.reconcile();
      expect(files.ids()).toEqual([instance]);
      expect(docker.botContainers(BOT_A)).toHaveLength(1);
    }
  });

  test("substituição concorrente com reconciliação mantém só a credencial da instância viva", async () => {
    await launcher.start(BOT_A, INSTANCE_1, SECRET_1);
    await Promise.all([launcher.reconcile(), launcher.start(BOT_A, INSTANCE_2, SECRET_2), launcher.reconcile()]);
    expect(files.ids()).toEqual([INSTANCE_2]);
    expect(docker.botContainers(BOT_A)[0]?.labels[Label.instance]).toBe(INSTANCE_2);
  });

  test("membro esperado ausente (proxy ou entrada não ligados) reprova o start", async () => {
    docker.dropConnect = true;
    expect(await failureOf(launcher.start(BOT_A, INSTANCE_1, SECRET_1))).toBe("isolation_failed");
    expect(docker.runCount).toBe(0);
    expect(files.ids()).toEqual([]);
  });

  test("rede do bot com endereçamento público é recusada no start", async () => {
    for (const subnets of [
      ["11.250.0.0/24"],
      ["172.15.0.0/16"],
      ["172.16.0.0/11"],
      [],
      ["10.1.0.0/16", "2001:db8::/64"],
    ]) {
      beforeEachReset();
      docker.subnets = subnets;
      expect(await failureOf(launcher.start(BOT_A, INSTANCE_1, SECRET_1))).toBe("isolation_failed");
      expect(docker.runCount).toBe(0);
    }
  });

  test("reconciliação valida o isolamento do container e da rede já em execução", async () => {
    await launcher.start(BOT_A, INSTANCE_1, SECRET_1);
    await launcher.start(BOT_B, INSTANCE_2, SECRET_2);
    const [a] = docker.botContainers(BOT_A);
    (docker.containerMap.get(a?.id as string) as { privileged: boolean }).privileged = true;
    const netB = docker.networkMap.get(botNetworkName(BOT_B));
    if (netB) netB.subnets = ["11.250.0.0/24"];
    await launcher.reconcile();
    expect(docker.botContainers(BOT_A)).toHaveLength(0);
    expect(docker.botContainers(BOT_B)).toHaveLength(0);
    expect(files.ids()).toEqual([]);
    expect(await docker.network(botNetworkName(BOT_A))).toBeUndefined();
  });

  test("reconciliação remove bot com endereço fora das faixas privadas", async () => {
    await launcher.start(BOT_A, INSTANCE_1, SECRET_1);
    const [a] = docker.botContainers(BOT_A);
    const c = docker.containerMap.get(a?.id as string);
    if (c) c.networks[botNetworkName(BOT_A)] = { ip: "11.250.0.5", aliases: [] };
    await launcher.reconcile();
    expect(docker.botContainers(BOT_A)).toHaveLength(0);
  });

  test("faixas privadas", () => {
    expect(isPrivateAddressing(["172.30.0.0/16"])).toBe(true);
    expect(isPrivateAddressing(["10.0.0.0/8", "fd00:1::/64"])).toBe(true);
    expect(isPrivateAddressing(["192.168.0.0/15"])).toBe(false);
    expect(isPrivateAddressing(["100.64.0.0/10"])).toBe(false);
    expect(isPrivateIpv4("172.31.255.255")).toBe(true);
    expect(isPrivateIpv4("172.32.0.1")).toBe(false);
    expect(isPrivateIpv4("::ffff:10.0.0.1")).toBe(false);
  });
});
