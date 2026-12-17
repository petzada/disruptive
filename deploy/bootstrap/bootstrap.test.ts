// Testes simulados do bootstrap (issue #156). Rodam o deploy/bootstrap/bootstrap.sh de verdade contra uma
// árvore descartável (DISRUPTIVE_HOST_ROOT), com docker, tailscale e a etapa de ingresso simulados. Nada fala
// com a rede, com a tailnet ou com um Docker real. O teste com imagens reais fica em test/integration.sh.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../..");
const BOOTSTRAP = join(REPO, "deploy/bootstrap/bootstrap.sh");
const LINUX = process.platform === "linux";

function findBash(): string | null {
  if (process.platform === "win32") {
    for (const candidate of ["C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files\\Git\\usr\\bin\\bash.exe"]) {
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }
  return Bun.which("bash");
}

function findPython(): string | null {
  const names = process.platform === "win32" ? ["python", "python3"] : ["python3"];
  for (const name of names) {
    const candidate = Bun.which(name);
    if (!candidate || candidate.toLowerCase().includes("windowsapps")) continue;
    const probe = Bun.spawnSync([candidate, "-c", "print(1)"]);
    if (probe.exitCode === 0 && probe.stdout.toString().trim() === "1") return candidate;
  }
  return null;
}

const BASH = findBash();
const PYTHON = findPython();

const slow = (name: string, fn: () => void): void => {
  test(name, fn, 120_000);
};

const STUBS_SRC = join(import.meta.dir, "test", "stubs");
const DRIVER = join(import.meta.dir, "test", "driver.sh");

const PYTHON_STUB = ["#!/usr/bin/env bash", 'exec "$REAL_PYTHON3" "$@"', ""].join("\n");

type Run = { code: number; out: string; err: string; log: string[]; tty: string };

let dir = "";
let root = "";
let state = "";
let stubs = "";
let ttyIn = "";
let ttyOut = "";
let ownerInput = "";

function put(path: string, content: string | Uint8Array, mode?: number): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, mode === undefined ? undefined : { mode });
}

function readLog(): string[] {
  const file = join(state, "log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

function run(mode: "apply" | "check", env: Record<string, string> = {}): Run {
  if (!BASH) throw new Error("bash indisponível");
  rmSync(join(state, "log"), { force: true });
  rmSync(ttyOut, { force: true });
  const result = Bun.spawnSync([BASH, DRIVER, stubs, BOOTSTRAP, REPO, mode], {
    env: {
      ...process.env,
      STUB_STATE: state,
      DISRUPTIVE_HOST_ROOT: root,
      DISRUPTIVE_VERSION: "test",
      DISRUPTIVE_TTY_IN: ttyIn,
      DISRUPTIVE_TTY_OUT: ttyOut,
      DISRUPTIVE_INGRESS_SCRIPT: join(stubs, "ingress.sh"),
      DISRUPTIVE_OWNER_INPUT_FILE: ownerInput,
      TMPDIR: join(dir, "tmp"),
      REAL_PYTHON3: PYTHON ?? "",
      LC_ALL: "C.UTF-8",
      // systemctl, getent e groupadd simulados (test/stubs): a ordem Vault, proxy, launcher e entrada fica visível.
      DISRUPTIVE_TEST_SYSTEMD: "1",
      DISRUPTIVE_LAUNCHER_WAIT: "1",
      ...env,
    },
  });
  return {
    code: result.exitCode ?? -1,
    out: result.stdout.toString(),
    err: result.stderr.toString(),
    log: readLog(),
    tty: existsSync(ttyOut) ? readFileSync(ttyOut, "utf8") : "",
  };
}

const conf = (...parts: string[]): string => join(root, "etc/disruptive", ...parts);

function keyHex(): string {
  return readFileSync(conf("master.key")).toString("hex");
}

function answerKey(confirmation?: string): void {
  writeFileSync(ttyIn, `PRIVADO\n${confirmation ?? keyHex().slice(-8)}\n`);
}

function snapshot(base: string): Record<string, string> {
  const files: Record<string, string> = {};
  if (!existsSync(base)) return files;
  const walk = (current: string): void => {
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      if (statSync(full).isDirectory()) walk(full);
      else files[relative(base, full).replaceAll("\\", "/")] = readFileSync(full).toString("base64");
    }
  };
  walk(base);
  return files;
}

function modeOf(path: string): string {
  return (statSync(path).mode & 0o777).toString(8);
}

function tailnetRunning(dnsName = "Node-1.Example-Tailnet.ts.net."): void {
  put(join(state, "ts_status.json"), JSON.stringify({ BackendState: "Running", Self: { DNSName: dnsName } }));
}

// Todos os segredos que a instalação conhece. Nenhum pode aparecer em argumento, stdout ou stderr.
function secrets(): string[] {
  const values = ["senha-do-dono-de-teste"];
  if (existsSync(conf("secrets", "postgres-password"))) {
    values.push(readFileSync(conf("secrets", "postgres-password"), "utf8").trim());
  }
  if (existsSync(conf("secrets", "firecrawl.env"))) {
    values.push(readFileSync(conf("secrets", "firecrawl.env"), "utf8").trim().split("=")[1] ?? "");
  }
  return values.filter((value) => value.length >= 8);
}

function expectNoSecrets(result: Run): void {
  const visible = [result.out, result.err, ...result.log].join("\n");
  for (const secret of secrets()) expect(visible.includes(secret)).toBe(false);
  // A chave mestra, nem inteira nem o final que serve de confirmação.
  const key = keyHex();
  expect(visible.includes(key)).toBe(false);
  expect(visible.includes(key.slice(-8))).toBe(false);
}

const isMutation = (line: string): boolean =>
  /^docker (build|pull|run)|^docker compose .* (up|down|rm|create|start|restart)( |$)|^ingress $/.test(line) ||
  /^systemctl (.* )?(start|restart|enable|daemon-reload)( |$)|^groupadd /.test(line) ||
  (/^docker compose .* exec /.test(line) && !/ exec -T bots-server bun bootstrap-owner\.js$/.test(line));

describe.skipIf(!BASH || !PYTHON)("bootstrap (simulado)", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dsr-boot-"));
    root = join(dir, "root");
    state = join(dir, "state");
    stubs = join(dir, "bin");
    ttyIn = join(dir, "tty-in");
    ttyOut = join(dir, "tty-out");
    ownerInput = join(dir, "owner-input");
    for (const d of [join(dir, "tmp"), root, state, stubs]) mkdirSync(d, { recursive: true });
    for (const name of ["docker", "tailscale", "ingress.sh", "systemctl", "getent", "groupadd"]) {
      writeFileSync(join(stubs, name), readFileSync(join(STUBS_SRC, name)), { mode: 0o755 });
    }
    writeFileSync(join(stubs, "python3"), PYTHON_STUB, { mode: 0o755 });
    writeFileSync(ownerInput, "dono@example.com\nsenha-do-dono-de-teste\n", { mode: 0o600 });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  slow("sem terminal: gera a chave uma vez, não a mostra e para antes do compose", () => {
    const result = run("apply");
    expect(result.code).toBe(3);
    expect(readFileSync(conf("master.key")).length).toBe(32);
    if (LINUX) {
      expect(modeOf(conf())).toBe("700");
      expect(modeOf(conf("master.key"))).toBe("600");
    }
    expect(existsSync(conf("master.key.offline-confirmed"))).toBe(false);
    expect(result.out).toContain("cópia offline da chave mestra");
    expect(result.log.some((line) => / up /.test(line) || line.startsWith("docker build"))).toBe(false);
    expect(result.tty).toBe("");
    expectNoSecrets(result);

    // Repetir não troca a chave.
    const before = keyHex();
    expect(run("apply").code).toBe(3);
    expect(keyHex()).toBe(before);
  });

  slow("instala tudo, retoma e na segunda execução não duplica conta nem troca segredos", () => {
    expect(run("apply").code).toBe(3);
    const key = keyHex();
    answerKey();
    tailnetRunning();

    const first = run("apply");
    expect(first.err).toBe("");
    expect(first.code).toBe(0);
    expect(keyHex()).toBe(key);
    expect(existsSync(conf("master.key.offline-confirmed"))).toBe(true);
    // A chave aparece só no terminal do dono, em grupos, e a tela é limpa depois.
    expect(first.tty.replace(/\s/g, "")).toContain(key);
    expect(first.tty).toContain("\u001b[3J");
    expectNoSecrets(first);

    // Segredos do compose: gerados, com os modos que o compose espera.
    const pg = readFileSync(conf("secrets/postgres-password"), "utf8");
    expect(pg).toMatch(/^[0-9a-f]{48}$/);
    expect(readFileSync(conf("secrets/database-url"), "utf8")).toBe(
      `postgres://disruptive:${pg}@postgres:5432/disruptive`,
    );
    expect(readFileSync(conf("secrets/firecrawl.env"), "utf8")).toMatch(/^FIRECRAWL_INTERNAL_PASSWORD=[0-9a-f]{48}\n$/);
    if (LINUX) {
      expect(modeOf(conf("secrets"))).toBe("700");
      expect(modeOf(conf("secrets/postgres-password"))).toBe("644");
      expect(modeOf(conf("secrets/firecrawl.env"))).toBe("600");
      expect(modeOf(conf("compose.env"))).toBe("600");
    }

    // Origem HTTPS do Serve, em minúsculas e sem o ponto final; nunca impressa.
    const env = readFileSync(conf("compose.env"), "utf8");
    expect(env).toContain("BOTS_WEB_ORIGIN=https://node-1.example-tailnet.ts.net\n");
    expect(env).toContain("BOTS_SERVER_IMAGE=disruptive-bots-server:test\n");
    expect(env).not.toContain("PASSWORD");
    expect(first.out).not.toContain("ts.net");

    // Ordem: imagens, compose, conta, ingresso, recriação do bots-server com a origem.
    const at = (pattern: RegExp): number => first.log.findIndex((line) => pattern.test(line));
    expect(at(/^docker build .*apps\/bots-server\/Dockerfile/)).toBeGreaterThanOrEqual(0);
    expect(at(/^docker build .*apps\/runner\/Dockerfile/)).toBeGreaterThanOrEqual(0);
    expect(at(/ up -d --wait --wait-timeout 600$/)).toBeGreaterThan(at(/^docker build .*runner/));
    expect(at(/ exec -T bots-server bun bootstrap-owner\.js$/)).toBeGreaterThan(
      at(/ up -d --wait --wait-timeout 600$/),
    );
    expect(at(/^ingress $/)).toBeGreaterThan(at(/ exec -T bots-server/));
    expect(at(/ up -d --wait --wait-timeout 300 bots-server$/)).toBeGreaterThan(at(/^ingress $/));
    expect(readFileSync(join(state, "owner_count"), "utf8").trim()).toBe("1");
    // O compose roda da cópia em /opt e lê as variáveis dos dois arquivos de /etc/disruptive.
    const up = first.log.find((line) => / up -d --wait --wait-timeout 600$/.test(line)) ?? "";
    expect(up).toContain("-p disruptive");
    expect(up).toContain("compose.env");
    expect(up).toContain("firecrawl.env");
    expect(up).toContain("/opt/disruptive/compose/gate.yaml");
    expect(readFileSync(join(root, "opt/disruptive/ingress/gate.ts"), "utf8")).toBe(
      readFileSync(join(REPO, "deploy/ingress/gate.ts"), "utf8"),
    );
    // Proxy de saída (#325): imagem construída, arquivo copiado e projeto próprio de pé antes do compose principal.
    expect(env).toContain("EGRESS_PROXY_IMAGE=disruptive-egress-proxy:test\n");
    expect(at(/^docker build .*apps\/egress-proxy\/Dockerfile/)).toBeGreaterThanOrEqual(0);
    expect(readFileSync(join(root, "opt/disruptive/egress/compose.egress.yaml"), "utf8")).toBe(
      readFileSync(join(REPO, "deploy/egress/compose.egress.yaml"), "utf8"),
    );
    const egressUp = at(/ -p disruptive-egress .* up -d --wait --wait-timeout 300 egress-proxy$/);
    expect(egressUp).toBeGreaterThan(at(/^docker build .*egress-proxy/));
    expect(egressUp).toBeLessThan(at(/ -p disruptive .* up -d --wait --wait-timeout 600$/));
    const egressLine = first.log[egressUp] ?? "";
    expect(egressLine).toContain("/opt/disruptive/egress/compose.egress.yaml");
    expect(egressLine).toContain("compose.env");
    expect(egressLine).not.toContain("firecrawl.env");
    expect(egressLine).not.toContain("/opt/disruptive/compose.yaml");

    // Launcher e entrada de máquina (#344): imagem da entrada construída do Dockerfile do launcher, binário extraído
    // dela, grupo do socket, launcher.env sem segredos e a ordem Vault, proxy, launcher, compose e entrada.
    expect(
      at(/^docker build .*deploy\/launcher\/Dockerfile .*-t disruptive-bots-machine:test /),
    ).toBeGreaterThanOrEqual(0);
    expect(env).toContain("BOTS_MACHINE_IMAGE=disruptive-bots-machine:test\n");
    expect(env).toContain("LAUNCHER_SOCKET_GID=990\n");
    expect(first.log.filter((line) => line.startsWith("groupadd "))).toEqual(["groupadd --system disruptive-launcher"]);
    const extract = at(
      /^docker run --pull=never --rm --network none --read-only --cap-drop ALL .*--entrypoint \/bin\/cat disruptive-bots-machine:test /,
    );
    expect(extract).toBeGreaterThan(at(/^docker build .*deploy\/launcher\/Dockerfile/));
    expect(readFileSync(join(root, "usr/local/lib/disruptive/disruptive-launcher"), "utf8")).toBe(
      "launcher-sintetico \n",
    );
    const launcherEnv = readFileSync(conf("launcher.env"), "utf8");
    expect(launcherEnv).toContain("LAUNCHER_RUNNER_IMAGE=disruptive-runner:test\n");
    expect(launcherEnv).toContain("LAUNCHER_SOCKET_GID=990\n");
    expect(launcherEnv).not.toMatch(/(TOKEN|PASSWORD|SECRET|CREDENTIAL)=/i);
    expect(readFileSync(join(root, "etc/systemd/system/disruptive-launcher.service"), "utf8")).toBe(
      readFileSync(join(REPO, "deploy/launcher/disruptive-launcher.service"), "utf8"),
    );
    expect(readFileSync(join(root, "opt/disruptive/launcher/compose.launcher.yaml"), "utf8")).toBe(
      readFileSync(join(REPO, "deploy/launcher/compose.launcher.yaml"), "utf8"),
    );
    if (LINUX) {
      expect(modeOf(conf("launcher.env"))).toBe("600");
      expect(modeOf(join(root, "usr/local/lib/disruptive/disruptive-launcher"))).toBe("755");
    }
    const vaultOn = at(/^systemctl enable --now disruptive-vault\.socket$/);
    const launcherOn = at(/^systemctl restart disruptive-launcher$/);
    const mainUp = at(/ -p disruptive .* up -d --wait --wait-timeout 600$/);
    const machineUp = at(/ -p disruptive-egress .* up -d --wait --wait-timeout 300 bots-machine$/);
    expect(vaultOn).toBeGreaterThanOrEqual(0);
    expect(vaultOn).toBeLessThan(egressUp);
    expect(egressUp).toBeLessThan(launcherOn);
    expect(at(/^systemctl enable --quiet disruptive-launcher$/)).toBeLessThan(launcherOn);
    expect(launcherOn).toBeLessThan(mainUp);
    expect(mainUp).toBeLessThan(machineUp);
    expect(first.log[machineUp]).toContain("/opt/disruptive/launcher/compose.launcher.yaml");
    expect(first.log[machineUp]).not.toContain("firecrawl.env");

    // Segunda execução: nada muda, nada é construído e a conta não duplica.
    const before = snapshot(join(root, "etc"));
    const vault = readFileSync(join(root, "etc/systemd/system/disruptive-vault.socket"), "utf8");
    expect(vault).toContain("ListenStream=/run/disruptive-vault/vault.sock");
    expect(vault).toContain("SocketMode=0660");
    expect(vault).toContain("SocketGroup=disruptive-vault");
    expect(readFileSync(join(root, "etc/systemd/system/disruptive-vault@.service"), "utf8")).toContain(
      "ExecStart=/opt/disruptive/vault/bun --no-install /opt/disruptive/vault/host.ts",
    );
    expect(readFileSync(join(root, "opt/disruptive/vault/host.ts"), "utf8")).toBe(
      readFileSync(join(REPO, "deploy/vault/host.ts"), "utf8"),
    );
    const timer = join(root, "etc/systemd/system/disruptive-backup.timer");
    const unit = readFileSync(timer, "utf8");
    expect(unit).toContain("OnCalendar=*-*-* 04:00:00 America/Sao_Paulo");
    expect(unit).toContain("Persistent=true");
    const installed = statSync(timer).mtimeMs;
    const second = run("apply");
    expect(statSync(timer).mtimeMs).toBe(installed);
    expect(readFileSync(timer, "utf8")).toBe(unit);
    expect(readFileSync(join(root, "etc/systemd/system/disruptive-backup.service"), "utf8")).toContain(
      "ExecStart=/bin/bash /opt/disruptive/backup/backup.sh",
    );
    expect(existsSync(join(root, "opt/disruptive/backup/backup.sh"))).toBe(true);
    expect(existsSync(join(root, "opt/disruptive/update/update.sh"))).toBe(true);
    expect(existsSync(join(root, "opt/disruptive/update/trigger.py"))).toBe(true);
    expect(readFileSync(join(root, "etc/systemd/system/disruptive-trigger.socket"), "utf8")).toContain(
      "BindToDevice=tailscale0",
    );
    expect(readFileSync(join(root, "etc/systemd/system/disruptive-trigger@.service"), "utf8")).toContain(
      "ExecStart=/usr/bin/python3 -I /opt/disruptive/update/trigger.py",
    );
    expect(readFileSync(join(root, "etc/systemd/system/disruptive-update@.service"), "utf8")).toContain(
      "ExecStart=/bin/bash /opt/disruptive/update/update.sh %i",
    );
    expect(second.code).toBe(0);
    expect(snapshot(join(root, "etc"))).toEqual(before);
    // O launcher não é reiniciado sem mudança, e o grupo não é recriado.
    expect(second.log).toContain("systemctl start disruptive-launcher");
    expect(second.log.some((line) => /^systemctl restart disruptive-launcher/.test(line))).toBe(false);
    expect(second.log.some((line) => line.startsWith("groupadd "))).toBe(false);
    expect(second.out).toContain("binário do launcher em dia");
    expect(second.out).toContain("launcher.env em dia");
    expect(second.log.some((line) => line.startsWith("docker build"))).toBe(false);
    expect(second.log.some((line) => / up -d --wait --wait-timeout 300 bots-server$/.test(line))).toBe(false);
    expect(second.out).toContain("conta do dono já existe");
    expect(second.out).not.toMatch(/feito {2}gerar/);
    expect(second.tty).toBe("");
    expect(readFileSync(join(state, "owner_count"), "utf8").trim()).toBe("1");
    expectNoSecrets(second);
  });

  slow("sem PRIVADO a chave não aparece; confirmação errada três vezes deixa pendente", () => {
    expect(run("apply").code).toBe(3);
    const key = keyHex();
    writeFileSync(ttyIn, "\n");
    const refused = run("apply");
    expect(refused.code).toBe(3);
    expect(refused.tty.replace(/\s/g, "")).not.toContain(key.slice(0, 16));

    answerKey("00000000\n11111111\n22222222");
    const wrong = run("apply");
    expect(wrong.code).toBe(3);
    expect(wrong.tty).toContain("Não confere");
    expect(wrong.tty).toContain("\u001b[3J");
    expect(existsSync(conf("master.key.offline-confirmed"))).toBe(false);
    expect(keyHex()).toBe(key);
    expect(wrong.log.some((line) => / up /.test(line))).toBe(false);
  });

  slow("chave existente com tamanho errado: para sem sobrescrever", () => {
    put(conf("master.key"), "curta", 0o600);
    const result = run("apply");
    expect(result.code).toBe(1);
    expect(result.err).toContain("não tem 32 bytes");
    expect(readFileSync(conf("master.key"), "utf8")).toBe("curta");
    expect(existsSync(conf("secrets"))).toBe(false);
  });

  slow("volume do banco sem a senha: para sem gerar outra", () => {
    expect(run("apply").code).toBe(3);
    answerKey();
    put(join(state, "volumes/disruptive_pgdata"), "");
    const result = run("apply");
    expect(result.code).toBe(1);
    expect(result.err).toContain("trancados");
    expect(existsSync(conf("secrets/postgres-password"))).toBe(false);
    expect(result.log.some((line) => / up /.test(line))).toBe(false);
  });

  slow("proxy de saída sem saúde ou duplicado: para antes do compose principal e retoma (#325)", () => {
    expect(run("apply").code).toBe(3);
    answerKey();
    tailnetRunning();
    const mainUp = (line: string): boolean => / -p disruptive .* up -d /.test(line);

    put(join(state, "fail_egress_up"), "");
    const sick = run("apply");
    expect(sick.code).toBe(1);
    expect(sick.err).toContain("O proxy de saída não ficou saudável");
    expect(sick.err).toContain('etapa "compose"');
    expect(sick.log.some(mainUp)).toBe(false);
    rmSync(join(state, "fail_egress_up"));

    put(join(state, "foreign_proxy"), "egress\n");
    const duplicated = run("apply");
    expect(duplicated.code).toBe(1);
    expect(duplicated.err).toContain("Há um egress-proxy em outro projeto do Compose (egress)");
    expect(duplicated.log.some((line) => / up -d /.test(line))).toBe(false);
    const check = run("check");
    expect(check.code).toBe(1);
    expect(check.out).toContain("Há um egress-proxy em outro projeto do Compose (egress)");
    rmSync(join(state, "foreign_proxy"));

    const resumed = run("apply");
    expect(resumed.code).toBe(0);
    expect(resumed.log.some(mainUp)).toBe(true);
    // Repetir é seguro: o proxy deste projeto não conta como duplicado e sobe de novo sem erro.
    const again = run("apply");
    expect(again.code).toBe(0);
    expect(again.err).toBe("");
    expect(run("check").out).toContain("ok     proxy de saída saudável");
    expectNoSecrets(again);
  });

  slow("launcher sem ficar ativo, imagem sem binário ou entrada sem saúde: para e retoma (#344)", () => {
    expect(run("apply").code).toBe(3);
    answerKey();
    tailnetRunning();
    const mainUp = (line: string): boolean => / -p disruptive .* up -d /.test(line);
    const machineUp = (line: string): boolean => / up -d .* bots-machine$/.test(line);

    put(join(state, "empty_launcher"), "");
    const empty = run("apply");
    expect(empty.code).toBe(1);
    expect(empty.err).toContain("não tem o binário do launcher");
    expect(empty.log.some(mainUp)).toBe(false);
    expect(existsSync(join(root, "usr/local/lib/disruptive/disruptive-launcher"))).toBe(false);
    expect(readdirSync(join(root, "usr/local/lib/disruptive"))).toEqual([]);
    rmSync(join(state, "empty_launcher"));

    put(join(state, "fail_launcher"), "");
    const inactive = run("apply");
    expect(inactive.code).toBe(1);
    expect(inactive.err).toContain("O launcher não ficou ativo");
    expect(inactive.log.some(mainUp)).toBe(false);
    expect(inactive.log.some(machineUp)).toBe(false);
    rmSync(join(state, "fail_launcher"));

    put(join(state, "fail_machine_up"), "");
    const sick = run("apply");
    expect(sick.code).toBe(1);
    expect(sick.err).toContain("A entrada de máquina (bots-machine) não ficou saudável");
    expect(sick.log.some(mainUp)).toBe(true);
    rmSync(join(state, "fail_machine_up"));

    const resumed = run("apply");
    expect(resumed.code).toBe(0);
    expect(resumed.log.some(machineUp)).toBe(true);
    expect(run("check").out).toContain("ok     entrada de máquina saudável");
    expectNoSecrets(resumed);
  });

  slow("nova versão troca o binário e a imagem do runner no launcher.env e reinicia o launcher (#344)", () => {
    expect(run("apply").code).toBe(3);
    answerKey();
    tailnetRunning();
    expect(run("apply").code).toBe(0);
    put(join(state, "launcher_build"), "v2");
    const next = run("apply", { DISRUPTIVE_VERSION: "test2" });
    expect(next.code).toBe(0);
    expect(next.log.some((line) => /^docker build .*-t disruptive-bots-machine:test2 /.test(line))).toBe(true);
    expect(readFileSync(join(root, "usr/local/lib/disruptive/disruptive-launcher"), "utf8")).toBe(
      "launcher-sintetico v2\n",
    );
    expect(readFileSync(conf("launcher.env"), "utf8")).toContain("LAUNCHER_RUNNER_IMAGE=disruptive-runner:test2\n");
    expect(readFileSync(conf("compose.env"), "utf8")).toContain("BOTS_MACHINE_IMAGE=disruptive-bots-machine:test2\n");
    expect(next.log).toContain("systemctl restart disruptive-launcher");
  });

  slow("falha no compose: sai com erro e a retomada mantém chave e segredos", () => {
    expect(run("apply").code).toBe(3);
    answerKey();
    tailnetRunning();
    put(join(state, "fail_up"), "");
    const failed = run("apply");
    expect(failed.code).toBe(1);
    expect(failed.err).toContain('etapa "compose"');
    const before = snapshot(conf("secrets"));
    const key = keyHex();

    rmSync(join(state, "fail_up"));
    const resumed = run("apply");
    expect(resumed.code).toBe(0);
    expect(snapshot(conf("secrets"))).toEqual(before);
    expect(keyHex()).toBe(key);
    expect(resumed.log.some((line) => line.startsWith("docker build"))).toBe(false);
    expect(readdirSync(conf()).filter((name) => name.startsWith(".tmp"))).toEqual([]);
  });

  slow("tailnet sem autorização: pendente, sem origem; depois de autorizar, grava a origem", () => {
    expect(run("apply").code).toBe(3);
    answerKey();
    put(join(state, "ingress_code"), "3");
    const pending = run("apply");
    expect(pending.code).toBe(3);
    expect(pending.out).toContain("tailnet");
    expect(pending.out).toContain("BOTS_WEB_ORIGIN");
    expect(readFileSync(conf("compose.env"), "utf8")).toContain("BOTS_WEB_ORIGIN=\n");
    expect(readFileSync(join(state, "owner_count"), "utf8").trim()).toBe("1");

    put(join(state, "ingress_code"), "0");
    tailnetRunning();
    const done = run("apply");
    expect(done.code).toBe(0);
    expect(readFileSync(conf("compose.env"), "utf8")).toContain(
      "BOTS_WEB_ORIGIN=https://node-1.example-tailnet.ts.net\n",
    );
  });

  slow("Funnel pendente (4) é pendência; erro do ingresso (1) é erro", () => {
    expect(run("apply").code).toBe(3);
    answerKey();
    tailnetRunning();
    put(join(state, "ingress_code"), "4");
    const pending = run("apply");
    expect(pending.code).toBe(3);
    expect(pending.out).toContain("Funnel");
    put(join(state, "ingress_code"), "1");
    expect(run("apply").code).toBe(1);
  });

  slow("nome do nó fora do formato não vira origem", () => {
    expect(run("apply").code).toBe(3);
    answerKey();
    tailnetRunning("evil.example/../x.");
    const result = run("apply");
    expect(result.code).toBe(3);
    expect(readFileSync(conf("compose.env"), "utf8")).toContain("BOTS_WEB_ORIGIN=\n");
  });

  slow("entrada do dono inválida fica pendente, sem erro", () => {
    expect(run("apply").code).toBe(3);
    answerKey();
    tailnetRunning();
    writeFileSync(ownerInput, "\n");
    const result = run("apply");
    expect(result.code).toBe(3);
    expect(result.out).toContain("conta do dono");
    expect(existsSync(join(state, "owner"))).toBe(false);
  });

  slow("sem terminal e sem arquivo de entrada, a conta fica pendente", () => {
    expect(run("apply").code).toBe(3);
    answerKey();
    tailnetRunning();
    // Com terminal, o bootstrap-owner lê do terminal do dono.
    expect(run("apply", { DISRUPTIVE_OWNER_INPUT_FILE: "" }).code).toBe(0);
    rmSync(join(state, "owner"));
    const result = run("apply", { DISRUPTIVE_OWNER_INPUT_FILE: "", DISRUPTIVE_TTY_IN: join(dir, "sem-terminal") });
    expect(result.code).toBe(3);
    expect(result.out).toContain("conta do dono: rode de novo num terminal interativo");
  });

  slow("--check não escreve nada, antes e depois da instalação", () => {
    const fresh = run("check");
    expect(fresh.code).toBe(0);
    expect(fresh.out).toContain("faria  gerar a chave mestra");
    expect(fresh.out).toContain("faria  criar o grupo disruptive-launcher");
    expect(existsSync(conf())).toBe(false);
    expect(existsSync(join(root, "opt"))).toBe(false);
    expect(fresh.log.filter(isMutation)).toEqual([]);

    expect(run("apply").code).toBe(3);
    answerKey();
    tailnetRunning();
    expect(run("apply").code).toBe(0);
    const before = snapshot(root);
    const check = run("check");
    expect(check.code).toBe(0);
    expect(check.out).toContain("chave mestra (32 bytes, 600)");
    expect(check.out).toContain("conta do dono existe");
    expect(check.out).toContain("ok     launcher ativo");
    expect(check.out).toContain("ok     entrada de máquina saudável");
    expect(check.log.filter(isMutation)).toEqual([]);
    expect(check.log).toContain("ingress --check");
    expect(snapshot(root)).toEqual(before);
    expect(check.tty).toBe("");
    expectNoSecrets(check);
  });

  slow("--check aponta chave inválida como erro", () => {
    put(conf("master.key"), "curta", 0o600);
    const result = run("check");
    expect(result.code).toBe(1);
    expect(result.out).toContain("não tem 32 bytes");
  });

  // Chave ausente com qualquer sinal de instalação anterior: nunca gera outra, na aplicação e no --check.
  const evidence: [string, () => void, string][] = [
    ["marcador vazio", () => put(conf("master.key.offline-confirmed"), "", 0o600), "instalação anterior"],
    ["compose.env", () => put(conf("compose.env"), "DISRUPTIVE_VERSION=test\n", 0o600), "instalação anterior"],
    ["senha do Postgres", () => put(conf("secrets/postgres-password"), "a".repeat(48), 0o644), "instalação anterior"],
    [
      "firecrawl.env",
      () => put(conf("secrets/firecrawl.env"), `FIRECRAWL_INTERNAL_PASSWORD=${"b".repeat(48)}\n`, 0o600),
      "instalação anterior",
    ],
    ["volume do banco", () => put(join(state, "volumes/disruptive_pgdata"), ""), "instalação anterior"],
    ["volume da fila", () => put(join(state, "volumes/disruptive_firecrawl-nuq"), ""), "instalação anterior"],
    ["falha ao listar volumes", () => put(join(state, "fail_volume_ls"), ""), "listar os volumes"],
  ];
  for (const [name, arrange, message] of evidence) {
    slow(`chave ausente e ${name}: não gera outra chave`, () => {
      arrange();
      const before = snapshot(root);
      const check = run("check");
      expect(check.code).toBe(1);
      expect(check.out).toContain(message);
      expect(snapshot(root)).toEqual(before);

      const result = run("apply");
      expect(result.code).toBe(1);
      expect(result.err).toContain(message);
      expect(existsSync(conf("master.key"))).toBe(false);
      expect(snapshot(root)).toEqual(before);
      expect(result.tty).toBe("");
    });
  }

  slow("falha ao listar volumes com a chave já confirmada: para antes dos segredos", () => {
    expect(run("apply").code).toBe(3);
    answerKey();
    tailnetRunning();
    put(join(state, "fail_volume_ls"), "");
    const result = run("apply");
    expect(result.code).toBe(1);
    expect(result.err).toContain("listar os volumes");
    expect(existsSync(conf("secrets/postgres-password"))).toBe(false);
  });

  slow("o marcador guarda só um resumo desta chave; vazio, antigo ou de outra chave é recusado", () => {
    expect(run("apply").code).toBe(3);
    answerKey();
    tailnetRunning();
    expect(run("apply").code).toBe(0);
    const marker = readFileSync(conf("master.key.offline-confirmed"), "utf8");
    expect(marker).toMatch(/^offline-copy v1 [0-9a-f]{64} \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\n$/);
    expect(marker).not.toContain(keyHex());
    expect(marker).not.toContain(keyHex().slice(-8));
    expect(marker).not.toContain(
      createHash("sha256")
        .update(readFileSync(conf("master.key")))
        .digest("hex"),
    );

    const otherDigest = createHash("sha256").update("outra chave").digest("hex");
    const invalid = [
      "",
      "confirmada em 2026-12-14T00:00:00Z\n",
      `offline-copy v1 ${otherDigest} 2026-12-14T00:00:00Z\n`,
      `${marker}${marker}`,
      `${marker}lixo`,
    ];
    for (const content of invalid) {
      rmSync(conf("master.key.offline-confirmed"));
      put(conf("master.key.offline-confirmed"), content, 0o600);
      const check = run("check");
      expect(check.code).toBe(1);
      expect(check.out).toContain("não corresponde");
      const result = run("apply");
      expect(result.code).toBe(1);
      expect(result.err).toContain("não corresponde");
      expect(readFileSync(conf("master.key.offline-confirmed"), "utf8")).toBe(content);
      expect(result.tty).toBe("");
    }
  });

  const brokenSecrets: [string, () => void, string][] = [
    ["senha do Postgres vazia", () => put(conf("secrets/postgres-password"), "", 0o644), "postgres-password"],
    [
      "URL do banco divergente",
      () => {
        put(conf("secrets/postgres-password"), "c".repeat(48), 0o644);
        put(conf("secrets/database-url"), "postgres://disruptive:outra@postgres:5432/disruptive", 0o644);
      },
      "não corresponde à senha",
    ],
    [
      "URL sem a senha",
      () => put(conf("secrets/database-url"), "postgres://x", 0o644),
      "URL do banco existe sem a senha",
    ],
    ["firecrawl.env vazio", () => put(conf("secrets/firecrawl.env"), "", 0o600), "firecrawl.env"],
    [
      "senha do Postgres com segunda linha sem quebra final",
      () => put(conf("secrets/postgres-password"), `${"c".repeat(48)}\nlixo`, 0o644),
      "postgres-password",
    ],
    [
      "firecrawl.env com segunda linha sem quebra final",
      () => put(conf("secrets/firecrawl.env"), `FIRECRAWL_INTERNAL_PASSWORD=${"d".repeat(48)}\nlixo`, 0o600),
      "firecrawl.env",
    ],
  ];
  for (const [name, arrange, message] of brokenSecrets) {
    slow(`segredo existente inválido (${name}): para sem regravar`, () => {
      expect(run("apply").code).toBe(3);
      answerKey();
      tailnetRunning();
      arrange();
      const before = snapshot(conf("secrets"));
      expect(run("check").code).toBe(1);
      const result = run("apply");
      expect(result.code).toBe(1);
      expect(result.err).toContain(message);
      expect(snapshot(conf("secrets"))).toEqual(before);
      expect(result.log.some((line) => / up /.test(line))).toBe(false);
      expectNoSecrets(result);
    });
  }

  // Links e hardlinks: precisam de um sistema de arquivos POSIX (no Windows, o CI Linux cobre).
  const linked: [string, () => void][] = [
    [
      "master.key como link",
      () => {
        mkdirSync(conf(), { recursive: true });
        symlinkSync(join(dir, "fora"), conf("master.key"));
      },
    ],
    [
      "master.key com hardlink",
      () => {
        put(conf("master.key"), Buffer.alloc(32, 7), 0o600);
        linkSync(conf("master.key"), join(dir, "fora-hardlink"));
      },
    ],
    [
      "marcador como link",
      () => {
        put(conf("master.key"), Buffer.alloc(32, 7), 0o600);
        symlinkSync(join(dir, "fora"), conf("master.key.offline-confirmed"));
      },
    ],
    [
      "compose.env como link",
      () => {
        put(conf("master.key"), Buffer.alloc(32, 7), 0o600);
        symlinkSync(join(dir, "fora"), conf("compose.env"));
      },
    ],
    [
      "firecrawl.env com hardlink",
      () => {
        put(conf("secrets/firecrawl.env"), `FIRECRAWL_INTERNAL_PASSWORD=${"d".repeat(48)}\n`, 0o600);
        linkSync(conf("secrets/firecrawl.env"), join(dir, "fora-hardlink"));
      },
    ],
    [
      "pasta de segredos como link",
      () => {
        mkdirSync(conf(), { recursive: true });
        mkdirSync(join(dir, "fora-dir"));
        symlinkSync(join(dir, "fora-dir"), conf("secrets"));
      },
    ],
    [
      "/etc/disruptive como link",
      () => {
        mkdirSync(join(root, "etc"), { recursive: true });
        mkdirSync(join(dir, "fora-dir"));
        symlinkSync(join(dir, "fora-dir"), conf());
      },
    ],
    [
      "gate.ts do deploy como link",
      () => {
        mkdirSync(join(root, "opt/disruptive/ingress"), { recursive: true });
        symlinkSync(join(dir, "fora"), join(root, "opt/disruptive/ingress/gate.ts"));
      },
    ],
  ];
  for (const [name, arrange] of linked) {
    test.skipIf(!LINUX)(
      `recusa ${name} antes de ler, gravar ou mudar permissões`,
      () => {
        writeFileSync(join(dir, "fora"), "intocado", { mode: 0o640 });
        arrange();
        expect(run("check").code).toBe(1);
        const result = run("apply");
        expect(result.code).toBe(1);
        expect(result.err).toMatch(/link simbólico|hardlink/);
        expect(readFileSync(join(dir, "fora"), "utf8")).toBe("intocado");
        expect(modeOf(join(dir, "fora"))).toBe("640");
        expect(result.tty).toBe("");
        expect(result.log.some((line) => / up /.test(line))).toBe(false);
      },
      120_000,
    );
  }

  test.skipIf(!LINUX)(
    "temporários têm nome novo: links em compose.env.tmp e compose.yaml.tmp não são seguidos",
    () => {
      writeFileSync(join(dir, "fora"), "intocado", { mode: 0o640 });
      expect(run("apply").code).toBe(3);
      symlinkSync(join(dir, "fora"), conf("compose.env.tmp"));
      mkdirSync(join(root, "opt/disruptive"), { recursive: true });
      symlinkSync(join(dir, "fora"), join(root, "opt/disruptive/compose.yaml.tmp"));
      answerKey();
      tailnetRunning();
      expect(run("apply").code).toBe(0);
      expect(readFileSync(join(dir, "fora"), "utf8")).toBe("intocado");
      expect(readFileSync(join(root, "opt/disruptive/compose.yaml"), "utf8")).toBe(
        readFileSync(join(REPO, "deploy/compose.yaml"), "utf8"),
      );
    },
    120_000,
  );
});
