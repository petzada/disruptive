// Regras do compose complementar, da imagem e da unidade systemd do launcher (#163), conferidas sem Docker.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

type Service = {
  image?: string;
  ports?: unknown[];
  expose?: unknown;
  volumes?: Array<{ type?: string; source?: string; target?: string; read_only?: boolean } | string>;
  networks?: string[] | Record<string, unknown>;
  network_mode?: string;
  privileged?: boolean;
  cap_add?: string[];
  cap_drop?: string[];
  security_opt?: string[];
  read_only?: boolean;
  user?: string;
  group_add?: string[];
  sysctls?: Record<string, string>;
  labels?: Record<string, string>;
  environment?: Record<string, string>;
  pid?: string;
  ipc?: string;
  devices?: unknown[];
};
type Compose = { services: Record<string, Service>; networks: Record<string, { internal?: boolean } | null> };

const dir = join(import.meta.dir, "..");
const compose = Bun.YAML.parse(await Bun.file(join(dir, "compose.launcher.yaml")).text()) as Compose;
const machine = compose.services["bots-machine"] as Service;
const dockerfile = await Bun.file(join(dir, "Dockerfile")).text();
const unit = await Bun.file(join(dir, "disruptive-launcher.service")).text();
const envExample = await Bun.file(join(dir, "launcher.env.example")).text();

test("somente API e máquina compartilham o tmpfs privado de controle", async () => {
  const api = Bun.YAML.parse(await Bun.file(join(dir, "../compose.yaml")).text()) as Compose;
  const volume = (file: Compose) => (file as Compose & { volumes: Record<string, unknown> }).volumes["machine-control"];
  expect(volume(compose)).toEqual(volume(api));
  expect(volume(api)).toMatchObject({
    name: `\${DISRUPTIVE_SCOPE:-disruptive}-machine-control`,
    driver_opts: { type: "tmpfs", o: "uid=1000,gid=1000,mode=0700,size=1m,nosuid,nodev,noexec" },
  });
  expect(machine.volumes).toContainEqual({ type: "volume", source: "machine-control", target: "/run/machine" });
  expect(api.services["bots-server"]?.volumes).toContain("machine-control:/run/machine");
  for (const [name, service] of Object.entries({ ...api.services, ...compose.services })) {
    if (["bots-machine", "bots-server"].includes(name))
      expect(service.environment?.MACHINE_CONTROL_SOCKET).toBe("/run/machine/control.sock");
    else expect(JSON.stringify(service)).not.toContain("machine-control");
  }
});

describe("compose.launcher.yaml", () => {
  test("só a entrada de máquina e o rótulo de escopo do proxy", () => {
    expect(Object.keys(compose.services).sort()).toEqual(["bots-machine", "egress-proxy"]);
    expect(Object.keys(compose.services["egress-proxy"] ?? {})).toEqual(["labels"]);
    expect(compose.services["egress-proxy"]?.labels?.["disruptive.scope"]).toMatch(
      /^\$\{DISRUPTIVE_SCOPE:-disruptive\}$/,
    );
  });

  test("nenhum serviço recebe o socket do Docker, porta publicada ou modo privilegiado", () => {
    const text = JSON.stringify(compose);
    expect(text).not.toContain("docker.sock");
    for (const service of Object.values(compose.services)) {
      expect(service.ports ?? []).toEqual([]);
      expect(service.privileged).toBeUndefined();
      expect(service.cap_add).toBeUndefined();
      expect(service.network_mode).toBeUndefined();
      expect(service.pid).toBeUndefined();
      expect(service.devices).toBeUndefined();
    }
  });

  test("entrada sem root, raiz só leitura, sem capacidades, sem encaminhamento", () => {
    expect(machine.user).toBe("bun");
    expect(machine.read_only).toBe(true);
    expect(machine.cap_drop).toEqual(["ALL"]);
    expect(machine.security_opt).toEqual(["no-new-privileges:true"]);
    expect(machine.sysctls).toEqual({ "net.ipv4.ip_forward": "0" });
    expect(machine.labels).toMatchObject({ "disruptive.role": "bots-machine" });
  });

  test("só a pasta do socket do launcher, somente leitura, sem as credenciais", () => {
    expect(machine.volumes).toHaveLength(3);
    const [mount, state] = machine.volumes ?? [];
    expect(state).toEqual({ type: "volume", source: "machine-state", target: "/var/lib/disruptive-machine" });
    expect(mount).toMatchObject({ type: "bind", target: "/run/disruptive-launcher/api", read_only: true });
    expect(typeof mount === "object" ? mount.source : "").toMatch(
      /^\$\{LAUNCHER_API_DIR:-\/run\/disruptive-launcher\/api\}$/,
    );
    expect(JSON.stringify(machine)).not.toContain("credentials");
    expect(machine.group_add).toHaveLength(1);
    expect(machine.group_add?.[0]).toMatch(/^\$\{LAUNCHER_SOCKET_GID:\?.+\}$/);
  });

  test("rede própria interna; o canal só aparece nas redes dos bots", () => {
    expect(machine.networks).toEqual(["machine-home"]);
    expect(compose.networks).toEqual({ "machine-home": { internal: true } });
  });
});

describe("imagem e unidade", () => {
  test("a imagem da entrada roda sem root e só com o código empacotado", () => {
    expect(dockerfile).toContain("USER bun");
    expect(dockerfile).toContain("--frozen-lockfile");
    expect(dockerfile).toMatch(/FROM scratch AS launcher-bin/);
    expect(dockerfile).not.toContain("docker.sock");
  });

  test("o launcher roda no host com o socket numa pasta própria e as credenciais em outra", () => {
    expect(unit).toContain(
      "RuntimeDirectory=disruptive-launcher disruptive-launcher/api disruptive-launcher/credentials",
    );
    expect(unit).toContain("RuntimeDirectoryPreserve=yes");
    expect(unit).toContain("NoNewPrivileges=yes");
    expect(unit).toContain("ProtectSystem=strict");
    expect(unit).toContain("EnvironmentFile=/etc/disruptive/launcher.env");
    expect(unit).not.toMatch(/ExecStart=.*(--|\$)/);
  });

  test("exemplo de ambiente sem segredo e com imagem fixa", () => {
    expect(envExample).not.toMatch(/:latest\b/);
    expect(envExample).toMatch(/^LAUNCHER_RUNNER_IMAGE=\S+:\d+\.\d+\.\d+$/m);
    expect(envExample).not.toMatch(/(TOKEN|PASSWORD|SECRET|CREDENTIAL)=/i);
  });
});
