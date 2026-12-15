// Testes simulados da etapa de host (issue #153). Rodam o install.sh de verdade, mas contra
// uma árvore de arquivos falsa (DISRUPTIVE_HOST_ROOT) e com todos os comandos que mexem no
// sistema trocados por simulações que só registram a chamada. Nada toca o host real.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../..");
const INSTALL = join(REPO, "install.sh");

const DOCKER_FPR = "9DC858229FC7DD38854AE2D88D81803C0EBFCD88";
const TS_FPR = "2596A99EAAB33821893C0A79458CA832957F5868";

function findBash(): string | null {
  if (process.platform === "win32") {
    // No Windows, "bash" no PATH pode ser o do WSL; só o Git Bash serve aqui.
    for (const candidate of ["C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files\\Git\\usr\\bin\\bash.exe"]) {
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }
  return Bun.which("bash");
}

const BASH = findBash();

// Cada caso roda o bash várias vezes; no Git Bash do Windows isso passa dos 5 s padrão.
const slow = (name: string, fn: () => void): void => {
  test(name, fn, 60_000);
};

// Todo comando externo que poderia alterar ou ler o sistema real passa por aqui.
const STUBBED = [
  "id",
  "uname",
  "df",
  "sshd",
  "systemctl",
  "dpkg-query",
  "dpkg",
  "apt-get",
  "curl",
  "gpg",
  "ufw",
  "docker",
  "snap",
  "tailscale",
];

const STUB_SCRIPT = String.raw`
S=$STUB_STATE
line="$NAME $*"
printf '%s\n' "$line" >>"$S/log"
if [ -f "$S/fail" ]; then
  while IFS= read -r pat; do
    [ -n "$pat" ] || continue
    case $line in $pat) echo "falha simulada: $line" >&2; exit 1 ;; esac
  done <"$S/fail"
fi
last=""
for a in "$@"; do last=$a; done
case $NAME in
  id) cat "$S/uid" 2>/dev/null || echo 0 ;;
  uname) cat "$S/arch" 2>/dev/null || echo x86_64 ;;
  df)
    echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
    echo "/dev/sda1 209715200 0 $(cat "$S/disk_kb" 2>/dev/null || echo 104857600) 1% /"
    ;;
  sshd)
    [ "$1" = -T ] || exit 0
    [ -f "$S/sshd_fail" ] && exit 1
    for p in $(cat "$S/sshd_ports" 2>/dev/null || echo 22); do echo "port $p"; done
    echo "permitrootlogin prohibit-password"
    ;;
  systemctl)
    case $1 in
      show) cat "$S/socket_listen" 2>/dev/null || true ;;
      is-active) [ -f "$S/active/$last" ] ;;
      enable) mkdir -p "$S/active"; touch "$S/active/$last" ;;
      *) ;;
    esac
    ;;
  dpkg-query) [ -f "$S/pkg/$last" ] && printf 'install ok installed' || exit 1 ;;
  dpkg) if [ "$1" != --compare-versions ]; then echo amd64; fi ;;
  apt-get)
    seen=0
    for a in "$@"; do
      if [ $seen = 1 ]; then
        case $a in -*) ;; *) mkdir -p "$S/pkg"; touch "$S/pkg/$(echo "$a" | cut -d= -f1)" ;; esac
      fi
      if [ "$a" = install ]; then seen=1; fi
    done
    ;;
  curl)
    out="" prev=""
    for a in "$@"; do if [ "$prev" = -o ]; then out=$a; fi; prev=$a; done
    printf 'KEY %s\n' "$last" >"$out"
    ;;
  gpg)
    case $(cat "$last") in
      *docker*) fpr=$(cat "$S/docker_fpr" 2>/dev/null || echo ${DOCKER_FPR}) ;;
      *tailscale*) fpr=$(cat "$S/ts_fpr" 2>/dev/null || echo ${TS_FPR}) ;;
      *) exit 2 ;;
    esac
    echo "pub:-:4096:1:0000000000000000:::::::scESC:"
    echo "fpr:::::::::$fpr:"
    ;;
  ufw)
    case $1 in allow | default | --force) mkdir -p "$S/ufw" ;; esac
    case $1 in
      allow) r="ufw allow $2"; grep -qxF "$r" "$S/ufw/rules" 2>/dev/null || echo "$r" >>"$S/ufw/rules" ;;
      default) echo "$2 $3" >>"$S/ufw/defaults" ;;
      --force) touch "$S/ufw/active" ;;
      status) if [ -f "$S/ufw/active" ]; then echo "Status: active"; else echo "Status: inactive"; fi ;;
      show) echo "Added user rules (see 'ufw status' for running firewall):"; cat "$S/ufw/rules" 2>/dev/null || true ;;
      *) ;;
    esac
    ;;
  docker)
    case $1 in
      compose) [ -f "$S/pkg/docker-compose-plugin" ] && echo 2.29.1 || exit 1 ;;
      ps)
        if [ "$2" = -aq ]; then cat "$S/docker_containers" 2>/dev/null || true
        else cat "$S/docker_ps" 2>/dev/null || true; fi
        ;;
      network) printf 'bridge\nhost\nnone\n'; cat "$S/docker_networks" 2>/dev/null || true ;;
    esac
    ;;
  snap) [ -f "$S/snap_docker" ] ;;
  *) ;;
esac
`;

// Converte caminhos do Windows para o Git Bash antes de chamar o install.sh.
const WRAPPER = String.raw`
conv() { if command -v cygpath >/dev/null 2>&1; then cygpath -u "$1"; else printf '%s' "$1"; fi; }
stubs=$(conv "$1"); script=$(conv "$2"); shift 2
STUB_STATE=$(conv "$STUB_STATE"); DISRUPTIVE_HOST_ROOT=$(conv "$DISRUPTIVE_HOST_ROOT"); TMPDIR=$(conv "$TMPDIR")
if [ -n "$REAL_PYTHON3" ]; then REAL_PYTHON3=$(conv "$REAL_PYTHON3"); fi
export STUB_STATE DISRUPTIVE_HOST_ROOT TMPDIR REAL_PYTHON3
PATH="$stubs:$PATH"; export PATH
exec bash "$script" "$@"
`;

// Comandos que alteram o host. Na verificação, nenhum deles pode aparecer.
const MUTATING =
  /^(apt-get .*\b(install|update)\b|curl |ufw (allow|default|--force|reload|enable)|systemctl (enable|restart|start|reload)|tailscale (up|serve|funnel|login))/;

type Run = { code: number; out: string; err: string; log: string[] };

let dir = "";
let root = "";
let state = "";
let stubs = "";

function put(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

function setState(name: string, content: string): void {
  put(join(state, name), content);
}

function installPackage(name: string): void {
  put(join(state, "pkg", name), "");
}

function snapshot(base: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      if (statSync(full).isDirectory()) walk(full);
      else files[relative(base, full).replaceAll("\\", "/")] = readFileSync(full, "utf8");
    }
  };
  walk(base);
  return files;
}

function readLog(): string[] {
  const file = join(state, "log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

function run(args: string[], env: Record<string, string> = {}): Run {
  if (!BASH) throw new Error("bash indisponível");
  rmSync(join(state, "log"), { force: true });
  const result = Bun.spawnSync([BASH, "-c", WRAPPER, "wrapper", stubs, INSTALL, ...args], {
    env: {
      ...process.env,
      STUB_STATE: state,
      DISRUPTIVE_HOST_ROOT: root,
      TMPDIR: join(dir, "tmp"),
      SSH_CONNECTION: "203.0.113.5 50000 198.51.100.7 22",
      REAL_PYTHON3: PYTHON ?? "",
      LC_ALL: "C.UTF-8",
      ...env,
    },
  });
  return {
    code: result.exitCode ?? -1,
    out: result.stdout.toString(),
    err: result.stderr.toString(),
    log: readLog(),
  };
}

// Diretórios temporários que sobraram depois da execução (deveria ser nenhum).
function leftovers(): string[] {
  return readdirSync(join(dir, "tmp"));
}

const TARGET_DAEMON_JSON = {
  ip: "127.0.0.1",
  "default-network-opts": { bridge: { "com.docker.network.bridge.host_binding_ipv4": "127.0.0.1" } },
};

function daemonJson(): unknown {
  return JSON.parse(readFileSync(join(root, "etc/docker/daemon.json"), "utf8"));
}

// O python3 que o script enxerga é simulado: repassa ao Python real desta máquina, ou falha
// quando o teste pede (estado python_broken), como num host sem python3 que funcione.
function findPython(): string | null {
  const names = process.platform === "win32" ? ["python", "python3"] : ["python3"];
  for (const name of names) {
    const candidate = Bun.which(name);
    // O "python" da Microsoft Store no Windows é só um atalho que não executa nada.
    if (!candidate || candidate.toLowerCase().includes("windowsapps")) continue;
    const probe = Bun.spawnSync([candidate, "-c", "print(1)"]);
    if (probe.exitCode === 0 && probe.stdout.toString().trim() === "1") return candidate;
  }
  return null;
}

const PYTHON = findPython();

const PYTHON_STUB = [
  "#!/usr/bin/env bash",
  'if [ -f "$STUB_STATE/python_broken" ] || [ -z "$REAL_PYTHON3" ]; then exit 127; fi',
  'exec "$REAL_PYTHON3" "$@"',
  "",
].join("\n");

// Bytes que a primeira versão desta etapa gravava, e os que a atual grava.
const LEGACY_BYTES = '{\n  "ip": "127.0.0.1"\n}\n';
const TARGET_BYTES = `${JSON.stringify(TARGET_DAEMON_JSON, null, 2)}\n`;

// Docker já instalado e rodando, como na VPS depois da primeira versão desta etapa.
function dockerAlreadyRunning(): void {
  for (const pkg of ["docker-ce", "docker-ce-cli", "containerd.io", "docker-buildx-plugin", "docker-compose-plugin"]) {
    installPackage(pkg);
  }
  setState("active/docker", "");
}

function mutations(log: string[]): string[] {
  return log.filter((line) => MUTATING.test(line));
}

function indexOf(log: string[], pattern: RegExp): number {
  return log.findIndex((line) => pattern.test(line));
}

describe.skipIf(!BASH)("install.sh · etapa de host (simulada)", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dsr-host-"));
    root = join(dir, "root");
    state = join(dir, "state");
    stubs = join(dir, "bin");
    mkdirSync(join(dir, "tmp"), { recursive: true });
    mkdirSync(join(root, "etc/apt/sources.list.d"), { recursive: true });
    mkdirSync(stubs, { recursive: true });
    mkdirSync(state, { recursive: true });
    put(join(root, "etc/os-release"), 'NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\n');
    put(join(root, "etc/default/ufw"), 'IPV6=no\nDEFAULT_INPUT_POLICY="DROP"\n');
    put(join(root, "etc/ssh/sshd_config"), "Port 22\n");
    put(join(root, "etc/disruptive/dados-existentes"), "não apagar\n");
    put(join(stubs, "_stub.sh"), STUB_SCRIPT);
    writeFileSync(join(stubs, "python3"), PYTHON_STUB, { mode: 0o755 });
    for (const name of STUBBED) {
      writeFileSync(join(stubs, name), `#!/usr/bin/env bash\nNAME=${name}\n. "$(dirname "$0")/_stub.sh"\n`, {
        mode: 0o755,
      });
    }
    // Ubuntu de fábrica: SSH ativo, pacotes base presentes, nada do Docker ou do Tailscale.
    for (const pkg of ["ca-certificates", "curl", "gnupg", "ufw"]) installPackage(pkg);
    setState("active/ssh", "");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  slow("--check mostra o plano e não altera nada", () => {
    const before = snapshot(root);
    const result = run(["--check"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("nada será alterado");
    expect(result.out).toContain("faria  liberar SSH em 22/tcp");
    expect(result.out).toContain("faria  instalar do repositório do Docker");
    expect(mutations(result.log)).toEqual([]);
    expect(snapshot(root)).toEqual(before);
    expect(existsSync(join(state, "ufw"))).toBe(false);
    expect(existsSync(join(state, "pkg/docker-ce"))).toBe(false);
  });

  slow("prepara o host: SSH liberado antes de negar a entrada, Docker só em 127.0.0.1", () => {
    const result = run(["--host-only"]);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);

    const allow = indexOf(result.log, /^ufw allow 22\/tcp/);
    const deny = indexOf(result.log, /^ufw default deny incoming/);
    const enable = indexOf(result.log, /^ufw --force enable/);
    expect(result.log.some((line) => /install .*age=\S+ rclone=\S+/.test(line))).toBe(true);
    const docker = indexOf(result.log, /^apt-get .*install.*docker-ce/);
    expect(allow).toBeGreaterThanOrEqual(0);
    expect(allow).toBeLessThan(deny);
    expect(deny).toBeLessThan(enable);
    expect(enable).toBeLessThan(docker);

    // IPv6 ligado no ufw: a mesma regra vale para IPv4 e IPv6.
    expect(readFileSync(join(root, "etc/default/ufw"), "utf8")).toContain("IPV6=yes\n");
    expect(daemonJson()).toEqual(TARGET_DAEMON_JSON);
    expect(readFileSync(join(root, "etc/apt/sources.list.d/docker.list"), "utf8")).toBe(
      "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable\n",
    );
    expect(readFileSync(join(root, "etc/apt/sources.list.d/tailscale.list"), "utf8")).toBe(
      "deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] https://pkgs.tailscale.com/stable/ubuntu noble main\n",
    );
    expect(existsSync(join(root, "etc/apt/keyrings/docker.asc"))).toBe(true);
    expect(existsSync(join(root, "usr/share/keyrings/tailscale-archive-keyring.gpg"))).toBe(true);
    for (const pkg of ["docker-ce", "docker-compose-plugin", "tailscale"]) {
      expect(existsSync(join(state, "pkg", pkg))).toBe(true);
    }
    // Downloads só por HTTPS.
    for (const line of result.log.filter((l) => l.startsWith("curl "))) {
      expect(line).toContain("--proto =https");
      expect(line).toMatch(/ https:\/\//);
    }

    // SSH intocado, sem entrar na tailnet, sem nenhuma porta publicada.
    expect(readFileSync(join(root, "etc/ssh/sshd_config"), "utf8")).toBe("Port 22\n");
    expect(result.log.some((l) => /^systemctl .*\bssh/.test(l) && !/is-active|show/.test(l))).toBe(false);
    expect(result.log.some((l) => /^tailscale (up|serve|funnel|login)/.test(l))).toBe(false);
    expect(result.log.some((l) => /^docker (run|compose up|create)/.test(l))).toBe(false);
    expect(readFileSync(join(root, "etc/disruptive/dados-existentes"), "utf8")).toBe("não apagar\n");
    expect(result.out).toContain("segunda sessão SSH");
  });

  slow("repetir é seguro: nada é baixado, instalado ou duplicado", () => {
    expect(run(["--host-only"]).code).toBe(0);
    const before = snapshot(root);
    const rules = readFileSync(join(state, "ufw/rules"), "utf8");

    const again = run(["--host-only"]);
    expect(again.err).toBe("");
    expect(again.code).toBe(0);
    expect(again.log.some((l) => /^(curl |apt-get )/.test(l))).toBe(false);
    expect(again.log.some((l) => /^ufw allow/.test(l))).toBe(false);
    expect(again.log.some((l) => /^systemctl (enable|restart)/.test(l))).toBe(false);
    expect(readFileSync(join(state, "ufw/rules"), "utf8")).toBe(rules);
    expect(snapshot(root)).toEqual(before);
    expect(again.out).toContain("SSH segue no ar e liberado em: 22");
    // Na repetição as chaves já existem e são conferidas: nenhum diretório temporário pode sobrar.
    expect(again.log.some((l) => l.startsWith("gpg "))).toBe(true);
    expect(leftovers()).toEqual([]);

    const check = run(["--check"]);
    expect(check.code).toBe(0);
    expect(mutations(check.log)).toEqual([]);
    expect(snapshot(root)).toEqual(before);
    expect(leftovers()).toEqual([]);
  });

  slow("atualiza a configuração mínima antiga do daemon.json quando não há containers", () => {
    dockerAlreadyRunning();
    put(join(root, "etc/docker/daemon.json"), '{\n  "ip": "127.0.0.1"\n}\n');

    const before = snapshot(root);
    const check = run(["--check"]);
    expect(check.code).toBe(0);
    expect(check.out).toContain("faria  estender /etc/docker/daemon.json");
    expect(mutations(check.log)).toEqual([]);
    expect(snapshot(root)).toEqual(before);

    const result = run(["--host-only"]);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(daemonJson()).toEqual(TARGET_DAEMON_JSON);
    expect(result.log).toContain("systemctl restart docker");

    const again = run(["--host-only"]);
    expect(again.code).toBe(0);
    expect(again.log).not.toContain("systemctl restart docker");
    expect(leftovers()).toEqual([]);
  });

  slow("não reinicia o Docker de um host que já tem containers", () => {
    dockerAlreadyRunning();
    setState("docker_containers", "0123456789ab\n");
    for (const flag of ["--check", "--host-only"]) {
      const result = run([flag]);
      expect(result.code).toBe(1);
      expect(result.out).toContain("há containers");
      expect(result.log).not.toContain("systemctl restart docker");
      expect(existsSync(join(root, "etc/docker/daemon.json"))).toBe(false);
    }
  });

  slow("sem python3, só os bytes exatos que este script grava são aceitos", () => {
    setState("python_broken", "");
    dockerAlreadyRunning();
    put(join(root, "etc/docker/daemon.json"), LEGACY_BYTES);
    const migrated = run(["--host-only"]);
    expect(migrated.err).toBe("");
    expect(migrated.code).toBe(0);
    expect(readFileSync(join(root, "etc/docker/daemon.json"), "utf8")).toBe(TARGET_BYTES);
    expect(migrated.log).toContain("systemctl restart docker");

    const again = run(["--host-only"]);
    expect(again.code).toBe(0);
    expect(again.log).not.toContain("systemctl restart docker");
  });

  if (PYTHON) {
    slow("com python3, o objeto mínimo exato em outro formato também é atualizado", () => {
      dockerAlreadyRunning();
      put(join(root, "etc/docker/daemon.json"), '{"ip":"127.0.0.1"}');
      const result = run(["--host-only"]);
      expect(result.err).toBe("");
      expect(result.code).toBe(0);
      expect(readFileSync(join(root, "etc/docker/daemon.json"), "utf8")).toBe(TARGET_BYTES);
    });

    slow("daemon.json válido com outras chaves e as duas travas é mantido como está", () => {
      const content = `${JSON.stringify({ ...TARGET_DAEMON_JSON, "log-driver": "local" }, null, 2)}\n`;
      put(join(root, "etc/docker/daemon.json"), content);
      const result = run(["--host-only"]);
      expect(result.code).toBe(0);
      expect(readFileSync(join(root, "etc/docker/daemon.json"), "utf8")).toBe(content);
      expect(result.log).not.toContain("systemctl restart docker");
    });
  }

  slow("falha na instalação do Docker: firewall ativo, Docker preso a 127.0.0.1, nenhuma porta pública", () => {
    setState("fail", "apt-get *install*docker-ce*\n");
    const result = run(["--host-only"]);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('etapa "Docker"');
    expect(result.err).toContain("O SSH não foi alterado");

    expect(existsSync(join(state, "ufw/active"))).toBe(true);
    expect(readFileSync(join(state, "ufw/rules"), "utf8")).toContain("ufw allow 22/tcp");
    expect(readFileSync(join(state, "ufw/defaults"), "utf8")).toContain("deny incoming");
    expect(daemonJson()).toEqual(TARGET_DAEMON_JSON);
    expect(existsSync(join(state, "pkg/docker-ce"))).toBe(false);
    expect(
      result.log.some((l) => /^docker (run|compose up|create)/.test(l) || /^docker .* (-p|--publish) /.test(l)),
    ).toBe(false);
    expect(existsSync(join(state, "pkg/tailscale"))).toBe(false);

    // Retomar depois de corrigir conclui sem refazer o que já estava pronto.
    rmSync(join(state, "fail"));
    const resumed = run(["--host-only"]);
    expect(resumed.code).toBe(0);
    expect(resumed.log.some((l) => /^ufw allow/.test(l))).toBe(false);
    expect(existsSync(join(state, "pkg/docker-ce"))).toBe(true);
  });

  slow("chave com impressão digital errada não é instalada", () => {
    installPackage("age");
    installPackage("rclone");
    setState("docker_fpr", "0000000000000000000000000000000000000000");
    const result = run(["--host-only"]);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("não confere");
    expect(existsSync(join(root, "etc/apt/keyrings/docker.asc"))).toBe(false);
    expect(existsSync(join(root, "etc/apt/sources.list.d/docker.list"))).toBe(false);
    expect(result.log.some((l) => /^apt-get .*install/.test(l))).toBe(false);
  });

  slow("porta SSH própria do sshd e do ssh.socket é liberada", () => {
    setState("sshd_ports", "2222");
    setState("socket_listen", "0.0.0.0:2222 (Stream) [::]:2200 (Stream)");
    const result = run(["--host-only"], { SSH_CONNECTION: "203.0.113.5 50000 198.51.100.7 2222" });
    expect(result.code).toBe(0);
    const rules = readFileSync(join(state, "ufw/rules"), "utf8");
    expect(rules).toContain("ufw allow 2200/tcp");
    expect(rules).toContain("ufw allow 2222/tcp");
    expect(rules).not.toContain("ufw allow 22/tcp");
    expect(indexOf(result.log, /^ufw allow 2222\/tcp/)).toBeLessThan(indexOf(result.log, /^ufw default deny/));
  });

  const blocked: Array<[string, () => void, string, Record<string, string>?]> = [
    [
      "sistema que não é Ubuntu 24.04",
      () => put(join(root, "etc/os-release"), "ID=debian\nVERSION_ID=12\n"),
      "debian 12",
    ],
    ["arquitetura não suportada", () => setState("arch", "riscv64"), "riscv64"],
    ["pouco disco", () => setState("disk_kb", String(5 * 1024 * 1024)), "Pouco disco"],
    ["sshd -T com erro", () => setState("sshd_fail", ""), "sshd -T falhou"],
    [
      "sessão numa porta que o sshd não declara",
      () => setState("sshd_ports", "22"),
      "porta 2222",
      { SSH_CONNECTION: "203.0.113.5 50000 198.51.100.7 2222" },
    ],
    ["pacote conflitante", () => installPackage("docker.io"), "docker.io"],
    ["Docker do snap", () => setState("snap_docker", ""), "snap"],
    ["firewalld ativo", () => setState("active/firewalld", ""), "firewalld"],
    [
      "daemon.json sem ip local",
      () => put(join(root, "etc/docker/daemon.json"), '{ "log-driver": "local" }\n'),
      "daemon.json",
    ],
    [
      "daemon.json com o ip só dentro de outra chave",
      () => put(join(root, "etc/docker/daemon.json"), '{ "log-opts": { "ip": "127.0.0.1" } }\n'),
      "daemon.json",
    ],
    [
      "daemon.json só com ip e outra chave (não é a configuração mínima)",
      () => put(join(root, "etc/docker/daemon.json"), '{ "ip": "127.0.0.1", "debug": true }\n'),
      "daemon.json",
    ],
    ["daemon.json inválido", () => put(join(root, "etc/docker/daemon.json"), '{ "ip": "127.0.0.1",\n'), "daemon.json"],
    [
      "configuração mínima antiga com rede Docker criada antes",
      () => {
        dockerAlreadyRunning();
        put(join(root, "etc/docker/daemon.json"), LEGACY_BYTES);
        setState("docker_networks", "disruptive_default\n");
      },
      "disruptive_default",
    ],
    [
      "configuração mínima antiga com o Docker sem responder",
      () => {
        dockerAlreadyRunning();
        put(join(root, "etc/docker/daemon.json"), LEGACY_BYTES);
        setState("fail", "docker ps -aq\n");
      },
      "não respondeu",
    ],
    [
      "configuração mínima antiga sem conseguir listar as redes",
      () => {
        dockerAlreadyRunning();
        put(join(root, "etc/docker/daemon.json"), LEGACY_BYTES);
        setState("fail", "docker network ls*\n");
      },
      "não listou as redes",
    ],
    [
      "daemon.json com espaço dentro da chave",
      () => put(join(root, "etc/docker/daemon.json"), '{"i p":"127.0.0.1"}\n'),
      "daemon.json",
    ],
    [
      "daemon.json com espaço dentro do valor",
      () => put(join(root, "etc/docker/daemon.json"), '{"ip":"127.0.0. 1"}\n'),
      "daemon.json",
    ],
    [
      "daemon.json com chave repetida igual",
      () => put(join(root, "etc/docker/daemon.json"), '{"ip":"127.0.0.1","ip":"127.0.0.1"}\n'),
      "daemon.json",
    ],
    [
      "daemon.json com chave repetida que esconde 0.0.0.0",
      () =>
        put(
          join(root, "etc/docker/daemon.json"),
          '{"ip":"0.0.0.0","ip":"127.0.0.1","default-network-opts":{"bridge":{"com.docker.network.bridge.host_binding_ipv4":"127.0.0.1"}}}\n',
        ),
      "daemon.json",
    ],
    [
      "daemon.json com chave repetida dentro da trava das redes",
      () =>
        put(
          join(root, "etc/docker/daemon.json"),
          '{"ip":"127.0.0.1","default-network-opts":{"bridge":{"com.docker.network.bridge.host_binding_ipv4":"0.0.0.0","com.docker.network.bridge.host_binding_ipv4":"127.0.0.1"}}}\n',
        ),
      "daemon.json",
    ],
    [
      "objeto mínimo em outro formato sem python3",
      () => {
        setState("python_broken", "");
        put(join(root, "etc/docker/daemon.json"), '{"ip":"127.0.0.1"}\n');
      },
      "python3",
    ],
    [
      "outra fonte do Docker",
      () =>
        put(join(root, "etc/apt/sources.list.d/docker.sources"), "URIs: https://download.docker.com/linux/ubuntu\n"),
      "docker.sources",
    ],
    ["sem root", () => setState("uid", "1000"), "root"],
  ];

  for (const [name, arrange, message, env] of blocked) {
    for (const flag of ["--check", "--host-only"]) {
      slow(`para com diagnóstico e sem alterar nada: ${name} (${flag})`, () => {
        arrange();
        const before = snapshot(root);
        const result = run([flag], env);
        expect(result.code).toBe(1);
        expect(result.out).toContain(message);
        expect(result.out).toContain("Nada foi alterado");
        expect(mutations(result.log)).toEqual([]);
        expect(snapshot(root)).toEqual(before);
        expect(leftovers()).toEqual([]);
      });
    }
  }

  slow("opção desconhecida sai com código 2", () => {
    const result = run(["--qualquer"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("Opção desconhecida");
    expect(result.log).toEqual([]);
  });
});
