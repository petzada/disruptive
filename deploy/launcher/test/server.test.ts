// API do launcher (contrato em packages/contracts/src/machine/launcher.ts), configuração e argumentos do Docker.
import { describe, expect, test } from "bun:test";

import { ConfigError, loadConfig } from "../src/config.ts";
import { memoryCredentialFiles } from "../src/credentials.ts";
import { CliDocker, DockerError, type Exec, Label, parseContainer, Role, runArgs } from "../src/docker.ts";
import { Launcher } from "../src/launcher.ts";
import { createHandler } from "../src/server.ts";
import { FakeDocker } from "../src/testing/fake-docker.ts";

const BOT = "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9";
const INSTANCE = "7d3f2a50-6a1e-4c1b-9f0e-2b6f4c1d8a11";
const SECRET = "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6";

function setup() {
  const docker = new FakeDocker();
  docker.addService("egress-proxy", { [Label.scope]: "disruptive", [Label.role]: Role.proxy });
  docker.addService("bots-machine", { [Label.scope]: "disruptive", [Label.role]: Role.machine });
  const logs: string[] = [];
  const launcher = new Launcher(docker, memoryCredentialFiles(), {
    scope: "disruptive",
    runnerImage: "disruptive-runner:test",
    machinePort: 3100,
  });
  const handler = createHandler(launcher, (l, m, f) => logs.push(JSON.stringify({ l, m, ...f })));
  const call = (body: unknown, init: RequestInit = {}) =>
    handler(
      new Request("http://launcher/v1/launcher", {
        method: "POST",
        body: typeof body === "string" ? body : JSON.stringify(body),
        ...init,
      }),
    );
  return { docker, logs, call };
}

describe("API do launcher", () => {
  test("start, list, health e stop", async () => {
    const { call, docker } = setup();
    const started = await call({ v: 1, op: "start", botId: BOT, instanceId: INSTANCE, credential: SECRET });
    expect(started.status).toBe(200);
    expect(await started.json()).toMatchObject({ v: 1, ok: true, op: "start", instance: { state: "running" } });
    const list = (await (await call({ v: 1, op: "list" })).json()) as { instances: unknown[] };
    expect(list.instances).toHaveLength(1);
    expect(await (await call({ v: 1, op: "health" })).json()).toEqual({
      v: 1,
      ok: true,
      op: "health",
      proxy: true,
      machine: true,
    });
    expect((await call({ v: 1, op: "stop", botId: BOT })).status).toBe(200);
    expect(docker.botContainers(BOT)).toHaveLength(0);
  });

  test("não aceita escolher imagem, volume, comando, limites ou privilégios", async () => {
    const { call, docker } = setup();
    const base = { v: 1, op: "start", botId: BOT, instanceId: INSTANCE, credential: SECRET };
    for (const extra of [
      { image: "alpine:3" },
      { volume: "/" },
      { cmd: ["sh"] },
      { memory: 1 },
      { privileged: true },
      { network: "host" },
      { binds: ["/var/run/docker.sock:/s"] },
    ]) {
      const res = await call({ ...base, ...extra });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ v: 1, ok: false, code: "invalid_request" });
    }
    expect(docker.calls).toEqual([]);
  });

  test("recusa op desconhecida, versão errada, ids inválidos, credencial fraca, JSON quebrado e outros métodos", async () => {
    const { call, docker } = setup();
    const bad = [
      { v: 1, op: "exec", botId: BOT, cmd: "id" },
      { v: 1, op: "remove-volume", botId: BOT },
      { v: 2, op: "list" },
      { v: 1, op: "stop", botId: "../../etc" },
      { v: 1, op: "start", botId: BOT, instanceId: INSTANCE, credential: "curta" },
      { v: 1, op: "start", botId: BOT, instanceId: INSTANCE, credential: `${"a".repeat(43)} ` },
      "{",
      "[]",
    ];
    for (const body of bad) expect((await call(body)).status).toBe(400);
    expect((await call({ v: 1, op: "list" }, { method: "PUT" })).status).toBe(404);
    expect(docker.calls).toEqual([]);
  });

  test("corpo grande demais é recusado sem ler", async () => {
    const { call } = setup();
    const res = await call(JSON.stringify({ v: 1, op: "list", pad: "x".repeat(20_000) }));
    expect([400, 413]).toContain(res.status);
  });

  test("falha fechada chega como código, sem detalhes; log sem credencial", async () => {
    const { call, docker, logs } = setup();
    for (const c of docker.containerMap.values()) if (c.labels[Label.role] === Role.proxy) c.health = "unhealthy";
    const res = await call({ v: 1, op: "start", botId: BOT, instanceId: INSTANCE, credential: SECRET });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ v: 1, ok: false, code: "proxy_unavailable" });
    expect(logs.join("\n")).not.toContain(SECRET);
  });
});

describe("configuração", () => {
  const env = { LAUNCHER_RUNNER_IMAGE: "ghcr.io/petzada/disruptive-runner:0.2.0" };

  test("padrões", () => {
    expect(loadConfig(env)).toMatchObject({
      socketPath: "/run/disruptive-launcher/api/launcher.sock",
      credentialsDir: "/run/disruptive-launcher/credentials",
      scope: "disruptive",
      machinePort: 3100,
    });
  });

  test("credenciais dentro da pasta do socket são recusadas", () => {
    expect(() => loadConfig({ ...env, LAUNCHER_CREDENTIALS_DIR: "/run/disruptive-launcher/api/creds" })).toThrow(
      ConfigError,
    );
    expect(() => loadConfig({ ...env, LAUNCHER_CREDENTIALS_DIR: "/run/disruptive-launcher/api" })).toThrow(ConfigError);
  });

  test("imagem sem versão, latest ou com espaço é recusada", () => {
    for (const image of ["disruptive-runner", "disruptive-runner:latest", "a b:1", ""]) {
      expect(() => loadConfig({ LAUNCHER_RUNNER_IMAGE: image })).toThrow(ConfigError);
    }
    expect(loadConfig({ LAUNCHER_RUNNER_IMAGE: `r@sha256:${"a".repeat(64)}` }).runnerImage).toContain("sha256");
  });

  test("caminho relativo, escopo e gid inválidos", () => {
    expect(() => loadConfig({ ...env, LAUNCHER_SOCKET: "launcher.sock" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...env, LAUNCHER_SCOPE: "Prod!" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...env, LAUNCHER_SOCKET_GID: "0" })).toThrow(ConfigError);
    expect(loadConfig({ ...env, LAUNCHER_SOCKET_GID: "991" }).socketGroupId).toBe(991);
  });
});

describe("argumentos do Docker", () => {
  const spec = {
    name: `dsr-bot-${BOT}`,
    image: "disruptive-runner:test",
    network: `dsr-bot-${BOT}`,
    volume: `dsr-bot-${BOT}-home`,
    credentialFile: `/run/disruptive-launcher/credentials/${INSTANCE}`,
    labels: { [Label.bot]: BOT },
    env: { DISRUPTIVE_BOT_ID: BOT },
  };

  test("flags fixas de isolamento e limites", () => {
    const args = runArgs(spec);
    const pairs = (flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
    expect(pairs("--memory")).toEqual(["2684354560"]);
    expect(pairs("--memory-swap")).toEqual(["2684354560"]);
    expect(pairs("--cpus")).toEqual(["2"]);
    expect(pairs("--user")).toEqual(["10001:10001"]);
    expect(pairs("--cap-drop")).toEqual(["ALL"]);
    expect(pairs("--security-opt")).toEqual(["no-new-privileges=true"]);
    expect(pairs("--network")).toEqual([spec.network]);
    expect(pairs("--restart")).toEqual(["no"]);
    expect(args).toContain("--read-only");
    expect(pairs("--mount")).toEqual([
      `type=volume,src=${spec.volume},dst=/home/bot`,
      `type=bind,src=${spec.credentialFile},dst=/run/disruptive/credential,readonly`,
    ]);
    expect(args.at(-1)).toBe(spec.image);
    for (const forbidden of ["--privileged", "--cap-add", "--pid", "--ipc", "--volumes-from", "--device", "-v"]) {
      expect(args).not.toContain(forbidden);
    }
  });

  test("valores fora do formato são recusados (sem injeção de flags)", () => {
    expect(() => runArgs({ ...spec, env: { X: "a\nb" } })).toThrow(DockerError);
    expect(() => runArgs({ ...spec, env: { "--privileged": "1" } })).toThrow(DockerError);
    expect(() => runArgs({ ...spec, volume: "/var/run/docker.sock" })).toThrow(DockerError);
    expect(() => runArgs({ ...spec, volume: "a,dst=/x" })).toThrow(DockerError);
    expect(() => runArgs({ ...spec, credentialFile: "/run/../etc/shadow" })).toThrow(DockerError);
    expect(() => runArgs({ ...spec, credentialFile: "/x,dst=/etc" })).toThrow(DockerError);
    expect(() => runArgs({ ...spec, labels: { a: "b c" } })).toThrow(DockerError);
    expect(() => runArgs({ ...spec, image: "--privileged" })).toThrow(DockerError);
  });

  test("CliDocker chama docker com vetor de argumentos e cria rede sempre interna", async () => {
    const seen: string[][] = [];
    const exec: Exec = async (args) => {
      seen.push([...args]);
      return { exitCode: 0, stdout: "" };
    };
    const cli = new CliDocker(exec);
    await cli.createNetwork(`dsr-bot-${BOT}`, { [Label.bot]: BOT });
    expect(seen[0]).toEqual([
      "network",
      "create",
      "--internal",
      "--driver",
      "bridge",
      "--label",
      `${Label.bot}=${BOT}`,
      `dsr-bot-${BOT}`,
    ]);
    await expect(cli.createNetwork("host; rm -rf /", {})).rejects.toThrow(DockerError);
  });

  test("CliDocker lê o docker inspect", async () => {
    const inspect = [
      {
        Id: "a".repeat(64),
        Name: "/dsr-bot-x",
        State: { Running: false, ExitCode: 2, Health: { Status: "healthy" } },
        Config: { Image: "img:1", User: "10001:10001", Labels: { [Label.bot]: BOT } },
        HostConfig: {
          Memory: 2684354560,
          MemorySwap: 2684354560,
          NanoCpus: 2e9,
          PidsLimit: 1024,
          Privileged: false,
          ReadonlyRootfs: true,
          CapDrop: ["ALL"],
          SecurityOpt: ["no-new-privileges=true"],
          NetworkMode: "dsr-bot-x",
        },
        NetworkSettings: { Networks: { "dsr-bot-x": { IPAddress: "172.20.0.3", Aliases: ["a"] } } },
        Mounts: [{ Type: "volume", Name: "v", Source: "/v", Destination: "/home/bot", RW: true }],
      },
    ];
    const exec: Exec = async (args) =>
      args[0] === "ps"
        ? { exitCode: 0, stdout: `${"a".repeat(64)}\n` }
        : { exitCode: 0, stdout: JSON.stringify(inspect) };
    const [c] = await new CliDocker(exec).containers({ [Label.bot]: BOT });
    expect(c).toMatchObject({ running: false, exitCode: 2, memory: 2684354560, user: "10001:10001" });
    expect(parseContainer({}).networks).toEqual({});
  });
});
