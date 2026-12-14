// Ponta a ponta sem Docker: supervisor da entrada de máquina → cliente → API do launcher → launcher → Docker em memória.
// Confere o contrato dos dois lados juntos: revogação troca a instância e mantém o volume, proxy fora fecha, e a
// reconciliação depois de queda do servidor ou do launcher volta ao estado certo.
import { beforeEach, describe, expect, test } from "bun:test";

import { CredentialStore } from "../../../apps/bots-server/src/machine/credentials.ts";
import { memoryDesiredState } from "../../../apps/bots-server/src/machine/desired.ts";
import { LauncherClient } from "../../../apps/bots-server/src/machine/launcher-client.ts";
import { MachineSupervisor } from "../../../apps/bots-server/src/machine/supervisor.ts";
import { memoryCredentialFiles } from "../src/credentials.ts";
import { Label, Role } from "../src/docker.ts";
import { botVolumeName, Launcher } from "../src/launcher.ts";
import { createHandler } from "../src/server.ts";
import { FakeDocker } from "../src/testing/fake-docker.ts";

const BOT = "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9";
const SETTINGS = { scope: "disruptive", runnerImage: "disruptive-runner:test", machinePort: 3100 };

let docker: FakeDocker;
let files: ReturnType<typeof memoryCredentialFiles>;
let launcher: Launcher;
let proxy: ReturnType<FakeDocker["addService"]>;
/** The machine entry's state volume: survives a new supervisor, like the real one. */
let desired: ReturnType<typeof memoryDesiredState>;

const client = () =>
  new LauncherClient(async (body) => {
    const res = await createHandler(launcher)(new Request("http://launcher/v1/launcher", { method: "POST", body }));
    return res.text();
  });

const newSupervisor = (store = new CredentialStore()) => ({
  store,
  supervisor: new MachineSupervisor(client(), store, { close: () => {}, connected: () => false }, () => {}, desired),
});

beforeEach(() => {
  docker = new FakeDocker();
  desired = memoryDesiredState();
  files = memoryCredentialFiles();
  proxy = docker.addService("egress-proxy", { [Label.scope]: "disruptive", [Label.role]: Role.proxy });
  docker.addService("bots-machine", { [Label.scope]: "disruptive", [Label.role]: Role.machine });
  launcher = new Launcher(docker, files, SETTINGS);
});

describe("entrada de máquina + launcher", () => {
  test("a credencial que o container recebe é a que o servidor aceita, e só ela", async () => {
    const { store, supervisor } = newSupervisor();
    const status = await supervisor.start(BOT);
    const instanceId = status.instanceId as string;
    const credential = files.files.get(instanceId) as string;
    expect(store.verify(instanceId, credential).ok).toBe(true);
    const [container] = docker.botContainers(BOT);
    expect(store.get(instanceId)?.address).toBe(container?.networks[`dsr-bot-${BOT}`]?.ip as string);
  });

  test("revogação: credencial antiga recusada, container novo, mesmo volume", async () => {
    const { store, supervisor } = newSupervisor();
    const first = await supervisor.start(BOT);
    const oldCredential = files.files.get(first.instanceId as string) as string;
    docker.volumeFiles.get(botVolumeName(BOT))?.set("marca", "1");
    const second = await supervisor.revoke(BOT);
    expect(store.verify(first.instanceId as string, oldCredential).ok).toBe(false);
    expect(files.files.has(first.instanceId as string)).toBe(false);
    const [container] = docker.botContainers(BOT);
    expect(container?.labels[Label.instance]).toBe(second.instanceId as string);
    expect(docker.volumeFiles.get(botVolumeName(BOT))?.get("marca")).toBe("1");
  });

  test("proxy indisponível: nada sobe e nenhuma credencial fica válida", async () => {
    proxy.health = "unhealthy";
    const { store, supervisor } = newSupervisor();
    await expect(supervisor.start(BOT)).rejects.toMatchObject({ code: "proxy_unavailable" });
    expect(docker.botContainers(BOT)).toHaveLength(0);
    expect(files.ids()).toEqual([]);
    expect(store.revokeBot(BOT)).toEqual([]);
  });

  test("queda da entrada de máquina: a nova adota o bot com credencial nova e a antiga deixa de valer", async () => {
    const first = newSupervisor();
    const before = await first.supervisor.start(BOT);
    const fresh = newSupervisor();
    await fresh.supervisor.reconcile();
    const after = fresh.supervisor.status(BOT);
    expect(after.state).toBe("running");
    expect(after.instanceId).not.toBe(before.instanceId);
    expect(docker.botContainers(BOT)).toHaveLength(1);
    expect(files.ids()).toEqual([after.instanceId as string]);
  });

  test("start recusado sem proxy não fica registrado: proxy de volta e nova entrada não sobem o bot", async () => {
    proxy.health = "unhealthy";
    const first = newSupervisor();
    await expect(first.supervisor.start(BOT)).rejects.toMatchObject({ code: "proxy_unavailable" });
    proxy.health = "healthy";
    for (const s of [first.supervisor, newSupervisor().supervisor]) {
      await s.reconcile();
      await s.reconcile();
    }
    expect(docker.botContainers(BOT)).toHaveLength(0);
    expect(await docker.network(`dsr-bot-${BOT}`)).toBeUndefined();
    expect(files.ids()).toEqual([]);
  });

  test("queda do launcher com container perdido: rede órfã some e o bot volta isolado", async () => {
    const { supervisor } = newSupervisor();
    await supervisor.start(BOT);
    const [container] = docker.botContainers(BOT);
    docker.containerMap.delete(container?.id as string);
    launcher = new Launcher(docker, files, SETTINGS); // launcher reiniciado
    await launcher.reconcile();
    expect(await docker.network(`dsr-bot-${BOT}`)).toBeUndefined();
    await supervisor.reconcile();
    expect(docker.botContainers(BOT)).toHaveLength(1);
    const network = await docker.network(`dsr-bot-${BOT}`);
    expect(network?.internal).toBe(true);
    expect(network?.containers).toContain(proxy.id);
  });
});
