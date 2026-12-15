#!/usr/bin/env bash
# Etapa de host do instalador da VPS (spec M2-01, primeira seção; issue #153).
#
# Prepara um Ubuntu 24.04 para o disruptive sem perder o acesso SSH:
#   1. verifica, sem escrever nada, sistema, arquitetura, disco, porta SSH efetiva,
#      pacotes e configurações que conflitam;
#   2. libera o SSH no firewall (IPv4 e IPv6) antes de negar a entrada por padrão;
#   3. faz o Docker publicar portas só em 127.0.0.1 antes de instalá-lo;
#   4. instala Docker com Compose v2 e Tailscale dos repositórios oficiais, com a
#      impressão digital das chaves conferida antes de qualquer uso.
#
# Não mexe na configuração do sshd, não reinicia o SSH, não entra na tailnet
# (isso é da etapa de ingresso) e não apaga dados. Repetir é seguro.
#
# Uso: sudo bash install.sh [--check] [--host-only]
#
# DISRUPTIVE_HOST_ROOT existe só para os testes: prefixa os arquivos que o script lê e
# escreve, para rodar contra uma árvore falsa com comandos simulados.

host_main() {
  set -Eeuo pipefail

  local ROOT=${DISRUPTIVE_HOST_ROOT:-}
  local MODE=apply
  local HOST_ONLY=0

  # Valores fixos da plataforma suportada.
  local MIN_DISK_KB=$((20 * 1024 * 1024))
  local CODENAME=noble
  # Impressões digitais das chaves de assinatura publicadas pelos dois projetos.
  local DOCKER_KEY_URL=https://download.docker.com/linux/ubuntu/gpg
  local DOCKER_KEY_FPR=9DC858229FC7DD38854AE2D88D81803C0EBFCD88
  local DOCKER_KEY_FILE=/etc/apt/keyrings/docker.asc
  local DOCKER_LIST_FILE=/etc/apt/sources.list.d/docker.list
  local TS_KEY_URL=https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg
  local TS_KEY_FPR=2596A99EAAB33821893C0A79458CA832957F5868
  local TS_KEY_FILE=/usr/share/keyrings/tailscale-archive-keyring.gpg
  local TS_LIST_FILE=/etc/apt/sources.list.d/tailscale.list
  local DOCKER_DAEMON_FILE=/etc/docker/daemon.json
  local UFW_DEFAULTS_FILE=/etc/default/ufw
  local DOCKER_PACKAGES="docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin"
  local CONFLICTING_PACKAGES="docker.io docker-doc docker-compose docker-compose-v2 podman-docker containerd runc"

  local arg
  for arg in "$@"; do
    case $arg in
      --check) MODE=check ;;
      --host-only) HOST_ONLY=1 ;;
      -h | --help)
        host_usage
        return 0
        ;;
      *)
        printf 'Opção desconhecida: %s\n' "$arg" >&2
        host_usage >&2
        return 2
        ;;
    esac
  done

  local BLOCKERS=0
  local SSH_PORTS=""
  local ARCH_DEB=""
  WORK=""
  local CURRENT_STEP="verificação"
  local DOCKER_CONFIG_STATE=absent

  trap 'host_on_error $?' ERR
  trap 'host_cleanup' EXIT

  if [ "$MODE" = check ]; then
    say "disruptive · verificação do host (nada será alterado)"
  else
    say "disruptive · preparação do host"
  fi

  preflight "$@"
  if [ "$BLOCKERS" -gt 0 ]; then
    say ""
    say "Parado: $BLOCKERS problema(s) acima. Nada foi alterado."
    return 1
  fi

  say ""
  if [ "$MODE" = check ]; then
    say "Plano (o que a preparação faria):"
  else
    say "Preparando o host:"
  fi

  CURRENT_STEP="pacotes base"
  step_base_packages
  CURRENT_STEP="firewall"
  step_firewall
  CURRENT_STEP="Docker"
  step_docker_daemon_config
  step_docker
  CURRENT_STEP="Tailscale"
  step_tailscale
  CURRENT_STEP="conferência do SSH"
  verify_ssh_still_open

  say ""
  if [ "$MODE" = check ]; then
    say "Verificação concluída. Para aplicar: sudo bash install.sh --host-only"
    return 0
  fi
  say "Host pronto. Antes de fechar esta sessão, abra uma segunda sessão SSH e confirme que ela entra."
  if [ "$HOST_ONLY" = 0 ]; then
    say "As etapas de compose, ingresso e conta ainda não fazem parte deste instalador; só o host foi preparado."
  fi
  return 0
}

host_usage() {
  cat <<'EOF'
Uso: sudo bash install.sh [opções]

  --check       Verifica o host e mostra o plano. Não escreve nada.
  --host-only   Prepara só o host: firewall, Docker com Compose v2 e Tailscale.
  -h, --help    Mostra esta ajuda.

Requer Ubuntu 24.04 (x86_64 ou aarch64) e root (sudo). Repetir é seguro.
EOF
}

say() { printf '%s\n' "$*"; }
ok() { printf '  ok     %s\n' "$*"; }
warn() { printf '  aviso  %s\n' "$*"; }
block() {
  printf '  erro   %s\n' "$1"
  if [ -n "${2:-}" ]; then printf '         %s\n' "$2"; fi
  BLOCKERS=$((BLOCKERS + 1))
}
plan() { printf '  faria  %s\n' "$*"; }
done_() { printf '  feito  %s\n' "$*"; }

host_on_error() {
  local code=$1
  trap - ERR
  printf '\nFalhou na etapa "%s" (código %s). O SSH não foi alterado.\n' "$CURRENT_STEP" "$code" >&2
  printf 'Corrija o problema acima e rode de novo: o script retoma de onde parou.\n' >&2
}

host_cleanup() {
  if [ -n "${WORK:-}" ] && [ -d "$WORK" ]; then rm -rf "$WORK"; fi
}

# act DESCRIÇÃO COMANDO...: na verificação só descreve; na aplicação roda.
act() {
  local description=$1
  shift
  if [ "$MODE" = check ]; then
    plan "$description"
    return 0
  fi
  "$@"
  done_ "$description"
}

pkg_installed() {
  local status
  status=$(dpkg-query -W -f='${Status}' "$1" 2>/dev/null) || return 1
  [ "$status" = "install ok installed" ]
}

apt_install() {
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y --no-install-recommends "$@"
}

apt_update() {
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 update
}

# ---------------------------------------------------------------------------
# Verificação (somente leitura)
# ---------------------------------------------------------------------------

preflight() {
  say ""
  say "Verificando o host:"

  if [ "$(id -u)" != 0 ]; then
    block "É preciso rodar como root." "Use: sudo bash install.sh $*"
    return 0
  fi
  ok "rodando como root"

  check_os
  check_arch
  check_disk
  check_ssh_ports
  check_conflicts
  check_docker_daemon_config
  check_repo_sources
}

check_os() {
  local file="$ROOT/etc/os-release" id="" version=""
  if [ ! -r "$file" ]; then
    block "Não achei /etc/os-release." "Este instalador atende só o Ubuntu 24.04."
    return 0
  fi
  id=$(sed -n 's/^ID=//p' "$file" | tr -d '"')
  version=$(sed -n 's/^VERSION_ID=//p' "$file" | tr -d '"')
  if [ "$id" = ubuntu ] && [ "$version" = 24.04 ]; then
    ok "Ubuntu 24.04"
  else
    block "Sistema não suportado: ${id:-?} ${version:-?}." "Este instalador atende só o Ubuntu 24.04."
  fi
}

check_arch() {
  local machine
  machine=$(uname -m)
  case $machine in
    x86_64 | amd64) ARCH_DEB=amd64 ;;
    aarch64 | arm64) ARCH_DEB=arm64 ;;
    *)
      block "Arquitetura não suportada: $machine." "Use x86_64 ou aarch64."
      return 0
      ;;
  esac
  ok "arquitetura $machine"
}

check_disk() {
  local avail
  avail=$(df -Pk / | awk 'NR == 2 { print $4 }')
  case $avail in
    '' | *[!0-9]*)
      block "Não consegui ler o espaço livre em /."
      return 0
      ;;
  esac
  local gb=$((avail / 1024 / 1024))
  if [ "$avail" -lt "$MIN_DISK_KB" ]; then
    block "Pouco disco livre em /: ${gb} GB." "São precisos pelo menos 20 GB livres."
  else
    ok "disco livre em /: ${gb} GB"
  fi
}

# A porta SSH efetiva vem do sshd (sshd -T) e, no Ubuntu 24.04, também do ssh.socket,
# que pode escutar em portas próprias. A sessão atual precisa estar entre elas.
check_ssh_ports() {
  local ports="" sshd_out listen port
  if ! command -v sshd >/dev/null 2>&1; then
    block "Não achei o sshd." "O instalador só prepara hosts acessados por SSH."
    return 0
  fi
  if ! sshd_out=$(sshd -T 2>/dev/null); then
    block "O sshd -T falhou: a configuração do SSH tem erro." "Confira com: sudo sshd -t"
    return 0
  fi
  ports=$(printf '%s\n' "$sshd_out" | awk 'tolower($1) == "port" { print $2 }')

  listen=$(systemctl show ssh.socket -p Listen --value 2>/dev/null || true)
  if [ -n "$listen" ]; then
    # Formato: "[::]:22 (Stream)" ou "0.0.0.0:2222 (Stream)", uma ou mais vezes.
    local socket_ports
    socket_ports=$(printf '%s\n' "$listen" | tr ' ' '\n' | sed -n 's/.*:\([0-9][0-9]*\)$/\1/p')
    ports=$(printf '%s\n%s\n' "$ports" "$socket_ports")
  fi

  ports=$(printf '%s\n' "$ports" | awk 'NF && $1 ~ /^[0-9]+$/ && $1 > 0 && $1 < 65536' | sort -n | uniq | tr '\n' ' ')
  ports=${ports% }
  if [ -z "$ports" ]; then
    block "Não consegui descobrir a porta do SSH." "Confira o sshd_config e o ssh.socket e rode de novo."
    return 0
  fi

  # SSH_CONNECTION = "cliente porta_cliente servidor porta_servidor".
  local current=""
  if [ -n "${SSH_CONNECTION:-}" ]; then
    current=$(printf '%s\n' "$SSH_CONNECTION" | awk '{ print $4 }')
  fi
  if [ -n "$current" ]; then
    case " $ports " in
      *" $current "*) ;;
      *)
        block "Esta sessão entrou pela porta $current, que o sshd não declara ($ports)." \
          "Para não cortar o acesso, nada foi alterado. Alinhe sshd_config e ssh.socket e rode de novo."
        return 0
        ;;
    esac
  else
    warn "não vi a porta desta sessão (SSH_CONNECTION); vou liberar as portas do sshd"
  fi

  SSH_PORTS=$ports
  ok "porta SSH efetiva: $ports"
}

check_conflicts() {
  local pkg found=""
  for pkg in $CONFLICTING_PACKAGES; do
    if pkg_installed "$pkg"; then found="$found $pkg"; fi
  done
  if [ -n "$found" ]; then
    block "Pacotes que conflitam com o Docker oficial:$found." \
      "Remova-os (sudo apt-get remove$found) depois de salvar o que precisar, e rode de novo."
  fi
  if command -v snap >/dev/null 2>&1 && snap list docker >/dev/null 2>&1; then
    block "O Docker do snap está instalado." "Remova-o (sudo snap remove docker) e rode de novo."
  fi
  if systemctl is-active --quiet firewalld 2>/dev/null; then
    block "O firewalld está ativo; este instalador usa o ufw." "Desative o firewalld e rode de novo."
  fi
  for pkg in iptables-persistent netfilter-persistent; do
    if pkg_installed "$pkg"; then
      block "O $pkg está instalado e conflita com o ufw." "Remova-o e rode de novo."
    fi
  done
  if [ -z "$found" ]; then ok "nenhum pacote conflitante"; fi

  if command -v docker >/dev/null 2>&1; then
    local public
    public=$(docker ps --format '{{.Names}} {{.Ports}}' 2>/dev/null | grep -E '(0\.0\.0\.0|\[::\]|:::):[0-9]' || true)
    if [ -n "$public" ]; then
      block "Há containers com portas públicas:" "$(printf '%s' "$public" | tr '\n' ';')"
    fi
  fi
}

# O Docker passa por cima do ufw. Toda porta publicada tem de ficar em 127.0.0.1:
#   "ip" cobre a rede bridge padrão;
#   default-network-opts.bridge.com.docker.network.bridge.host_binding_ipv4 cobre as redes
#   que o Docker cria depois, como as do compose.
DAEMON_JSON_TARGET='{
  "ip": "127.0.0.1",
  "default-network-opts": {
    "bridge": {
      "com.docker.network.bridge.host_binding_ipv4": "127.0.0.1"
    }
  }
}'
# A configuração mínima que a primeira versão deste script gravava, byte a byte.
# Só esse objeto exato ({"ip": "127.0.0.1"}) pode ser atualizado.
DAEMON_JSON_LEGACY='{
  "ip": "127.0.0.1"
}'

# file_is_literal ARQUIVO TEXTO: o arquivo é exatamente TEXTO seguido de uma quebra de linha.
file_is_literal() {
  cmp -s "$1" <(printf '%s\n' "$2")
}

# Lê o daemon.json sem alterá-lo e imprime um estado:
#   absent      não existe;
#   ok          objeto JSON com os dois campos em 127.0.0.1 (outras chaves ficam como estão);
#   legacy      exatamente o objeto mínimo antigo {"ip": "127.0.0.1"};
#   invalid     não é um objeto JSON válido, ou tem chave repetida;
#   incomplete  objeto JSON válido sem os dois campos certos;
#   unverified  sem um python3 que funcione, e o arquivo não é byte a byte um dos que
#               este script grava.
# Nada aqui normaliza o texto antes do parser: espaços dentro de strings contam.
docker_config_state() {
  local file="$ROOT$DOCKER_DAEMON_FILE" verdict=""
  if [ ! -e "$file" ]; then
    echo absent
    return 0
  fi
  if file_is_literal "$file" "$DAEMON_JSON_TARGET"; then
    echo ok
    return 0
  fi
  if file_is_literal "$file" "$DAEMON_JSON_LEGACY"; then
    echo legacy
    return 0
  fi
  if command -v python3 >/dev/null 2>&1; then
    verdict=$(python3 -I -c '
import json, sys

class Duplicate(Exception):
    pass

def unique(pairs):
    seen = {}
    for key, value in pairs:
        if key in seen:
            raise Duplicate(key)
        seen[key] = value
    return seen

def reject(value):
    raise ValueError(value)

try:
    with open(sys.argv[1], encoding="utf-8") as f:
        data = json.load(f, object_pairs_hook=unique, parse_constant=reject)
except Exception:
    print("invalid")
    sys.exit(0)
if not isinstance(data, dict):
    print("invalid")
    sys.exit(0)
if list(data.keys()) == ["ip"] and type(data["ip"]) is str and data["ip"] == "127.0.0.1":
    print("legacy")
    sys.exit(0)
opts = data.get("default-network-opts")
bridge = opts.get("bridge") if isinstance(opts, dict) else None
binding = bridge.get("com.docker.network.bridge.host_binding_ipv4") if isinstance(bridge, dict) else None
ip = data.get("ip")
if type(ip) is str and ip == "127.0.0.1" and type(binding) is str and binding == "127.0.0.1":
    print("ok")
else:
    print("incomplete")
' "$file" 2>/dev/null) || verdict=""
  fi
  case $verdict in
    ok | legacy | invalid | incomplete) echo "$verdict" ;;
    *) echo unverified ;;
  esac
}

# Containers que existem (rodando ou parados). Vazio se o Docker não está instalado.
# Devolve 1 se o Docker está instalado e não respondeu.
docker_containers() {
  command -v docker >/dev/null 2>&1 || return 0
  docker ps -aq 2>/dev/null
}

# Redes criadas fora das três padrão: foram feitas antes da trava e não a herdam.
# Devolve 1 se não deu para listar as redes; nesse caso ninguém pode supor "nenhuma".
docker_custom_networks() {
  command -v docker >/dev/null 2>&1 || return 0
  local all
  all=$(docker network ls --format '{{.Name}}' 2>/dev/null) || return 1
  printf '%s\n' "$all" | grep -Ev '^(bridge|host|none)?$' || true
}

check_docker_daemon_config() {
  DOCKER_CONFIG_STATE=$(docker_config_state)
  case $DOCKER_CONFIG_STATE in
    ok)
      ok "Docker publica portas só em 127.0.0.1 (bridge padrão e redes novas)"
      return 0
      ;;
    invalid)
      block "$DOCKER_DAEMON_FILE não é um JSON válido." "Corrija o arquivo e rode de novo. Nada foi sobrescrito."
      return 0
      ;;
    incomplete)
      block "$DOCKER_DAEMON_FILE tem outras configurações e não prende as portas em 127.0.0.1." \
        "Acrescente \"ip\": \"127.0.0.1\" e default-network-opts.bridge.com.docker.network.bridge.host_binding_ipv4 = \"127.0.0.1\", e rode de novo."
      return 0
      ;;
    absent | legacy) ;;
    *)
      block "Não consegui validar $DOCKER_DAEMON_FILE: ele difere do que este script grava e não há python3 que funcione." \
        "Instale o python3 (sudo apt-get install python3) e rode de novo. Nada foi sobrescrito."
      return 0
      ;;
  esac

  # absent ou legacy: este script vai gravar o arquivo. Se o Docker já roda, gravar exige
  # reiniciá-lo; isso só é feito sem nenhum container, para não interromper nada.
  if ! command -v docker >/dev/null 2>&1; then
    return 0
  fi
  local containers networks
  if ! containers=$(docker_containers); then
    block "O Docker está instalado mas não respondeu (docker ps)." \
      "Sem saber se há containers, não altero $DOCKER_DAEMON_FILE. Confira com: sudo systemctl status docker"
    return 0
  fi
  if [ -n "$containers" ]; then
    block "$DOCKER_DAEMON_FILE precisa ser atualizado, mas há containers neste Docker." \
      "Para não interromper nada, aplique a configuração numa janela de manutenção e rode de novo."
    return 0
  fi
  if ! networks=$(docker_custom_networks); then
    block "O Docker não listou as redes (docker network ls)." \
      "Sem saber se há redes criadas antes da trava, não altero $DOCKER_DAEMON_FILE. Confira o Docker e rode de novo."
    return 0
  fi
  if [ -n "$networks" ]; then
    block "Há redes Docker criadas antes da trava em 127.0.0.1: $(printf '%s' "$networks" | tr '\n' ' ')" \
      "Elas não herdam a trava. Remova-as (sudo docker network rm <nome>) e rode de novo."
  fi
}

# Outra entrada para os mesmos repositórios, com outra chave, quebra o apt.
check_repo_sources() {
  local dir="$ROOT/etc/apt/sources.list.d" file
  [ -d "$dir" ] || return 0
  for file in "$dir"/*; do
    [ -f "$file" ] || continue
    case $file in
      "$ROOT$DOCKER_LIST_FILE" | "$ROOT$TS_LIST_FILE") continue ;;
    esac
    if grep -q 'download\.docker\.com' "$file"; then
      block "Outra fonte do Docker em ${file#"$ROOT"}." "Remova-a e rode de novo."
    fi
    if grep -q 'pkgs\.tailscale\.com' "$file"; then
      block "Outra fonte do Tailscale em ${file#"$ROOT"}." "Remova-a e rode de novo."
    fi
  done
}

# ---------------------------------------------------------------------------
# Preparação
# ---------------------------------------------------------------------------

step_base_packages() {
  local missing="" pkg
  for pkg in ca-certificates curl gnupg ufw; do
    if ! pkg_installed "$pkg"; then missing="$missing $pkg"; fi
  done
  # Versões do Ubuntu 24.04 (universe). Preservar atualizações de segurança mais recentes.
  local pin version
  for pin in age=1.1.1-1ubuntu0.24.04.3 rclone=1.60.1+dfsg-3ubuntu0.24.04.6; do
    pkg=${pin%%=*}
    version=$(dpkg-query -W -f='${Version}' "$pkg" 2>/dev/null || true)
    if ! pkg_installed "$pkg" || ! dpkg --compare-versions "$version" ge "${pin#*=}"; then
      missing="$missing $pin"
    fi
  done
  if [ -z "$missing" ]; then
    ok "pacotes base presentes"
    return 0
  fi
  # shellcheck disable=SC2086
  act "instalar do Ubuntu:$missing" install_base $missing
}

install_base() {
  apt_update
  apt_install "$@"
}

ufw_allows_port() {
  ufw show added 2>/dev/null | grep -Eq "^ufw allow ${1}/tcp( |$)"
}

# Ordem: IPv6 ligado, SSH liberado, padrões, ativação. Nunca há instante sem a regra do SSH.
step_firewall() {
  local defaults="$ROOT$UFW_DEFAULTS_FILE" port
  if [ -f "$defaults" ] && grep -q '^IPV6=yes' "$defaults"; then
    ok "ufw com IPv6"
  else
    act "ligar IPv6 no ufw ($UFW_DEFAULTS_FILE)" ufw_enable_ipv6
  fi

  for port in $SSH_PORTS; do
    if ufw_allows_port "$port"; then
      ok "ufw já libera SSH em $port/tcp"
    else
      act "liberar SSH em $port/tcp (IPv4 e IPv6)" ufw allow "$port/tcp" comment "disruptive ssh"
    fi
  done

  act "negar entrada por padrão e permitir saída" ufw_defaults

  if ufw status 2>/dev/null | grep -q '^Status: active'; then
    act "recarregar o ufw" ufw reload
  else
    act "ativar o ufw" ufw --force enable
  fi
}

ufw_enable_ipv6() {
  local file="$ROOT$UFW_DEFAULTS_FILE"
  mkdir -p "$(dirname "$file")"
  if [ -f "$file" ] && grep -q '^IPV6=' "$file"; then
    sed -i 's/^IPV6=.*/IPV6=yes/' "$file"
  else
    printf 'IPV6=yes\n' >>"$file"
  fi
}

ufw_defaults() {
  ufw default deny incoming
  ufw default allow outgoing
}

step_docker_daemon_config() {
  case $DOCKER_CONFIG_STATE in
    absent)
      act "publicar portas do Docker só em 127.0.0.1 ($DOCKER_DAEMON_FILE)" write_docker_daemon_config
      ;;
    legacy)
      act "estender $DOCKER_DAEMON_FILE às redes novas (host_binding_ipv4 = 127.0.0.1)" write_docker_daemon_config
      ;;
    *) ;;
  esac
}

# Só chega aqui com o arquivo ausente ou igual à configuração mínima antiga, e sem
# containers (conferido na verificação). Reiniciar o Docker não interrompe nada.
write_docker_daemon_config() {
  local file="$ROOT$DOCKER_DAEMON_FILE"
  mkdir -p "$(dirname "$file")"
  chmod 0755 "$(dirname "$file")"
  printf '%s\n' "$DAEMON_JSON_TARGET" >"$file.tmp"
  chmod 0644 "$file.tmp"
  mv "$file.tmp" "$file"
  DOCKER_CONFIG_STATE=ok
  if command -v docker >/dev/null 2>&1 && systemctl is-active --quiet docker 2>/dev/null; then
    systemctl restart docker
  fi
}

# work_dir: o diretório temporário único da execução, apagado na saída (host_cleanup).
# Tem de rodar na shell principal: dentro de $(...) a variável WORK se perderia e o
# diretório ficaria para trás em /tmp.
work_dir() {
  if [ -z "$WORK" ]; then
    WORK=$(mktemp -d "${TMPDIR:-/tmp}/disruptive-host.XXXXXX")
    mkdir "$WORK/gnupg"
    chmod 0700 "$WORK/gnupg"
  fi
}

# key_fingerprint ARQUIVO: imprime a impressão digital da única chave primária do arquivo.
# Roda em subshell ($(...)); quem chama garante work_dir antes.
key_fingerprint() {
  [ -n "$WORK" ] && [ -d "$WORK/gnupg" ] || return 1
  GNUPGHOME="$WORK/gnupg" gpg --batch --show-keys --with-colons "$1" 2>/dev/null |
    awk -F: '$1 == "pub" { pubs++ } $1 == "fpr" && !seen { print $10; seen = 1 } END { if (pubs != 1) exit 1 }'
}

# install_key URL FPR DESTINO: baixa por HTTPS, confere a impressão digital e só então instala.
install_key() {
  local url=$1 expected=$2 dest="$ROOT$3" tmp fpr
  work_dir
  tmp="$WORK/$(basename "$3")"
  curl -fsSL --proto '=https' --tlsv1.2 -o "$tmp" "$url"
  if ! fpr=$(key_fingerprint "$tmp") || [ "$fpr" != "$expected" ]; then
    printf 'A chave de %s não confere (esperada %s, veio %s).\n' "$url" "$expected" "${fpr:-nenhuma}" >&2
    return 1
  fi
  mkdir -p "$(dirname "$dest")"
  chmod 0755 "$(dirname "$dest")"
  chmod 0644 "$tmp"
  mv "$tmp" "$dest"
}

# ensure_key NOME URL FPR DESTINO: chave instalada e conferida; outra chave no lugar bloqueia.
ensure_key() {
  local name=$1 url=$2 expected=$3 dest=$4 fpr
  if [ -f "$ROOT$dest" ]; then
    work_dir
    if fpr=$(key_fingerprint "$ROOT$dest") && [ "$fpr" = "$expected" ]; then
      ok "chave do $name conferida"
      return 0
    fi
    printf '%s tem outra chave (%s). Remova-o e rode de novo.\n' "$dest" "${fpr:-ilegível}" >&2
    return 1
  fi
  act "baixar e conferir a chave do $name ($expected)" install_key "$url" "$expected" "$dest"
}

# ensure_source NOME ARQUIVO LINHA: a fonte do apt com exatamente essa linha.
ensure_source() {
  local name=$1 dest=$2 line=$3
  if [ -f "$ROOT$dest" ] && [ "$(cat "$ROOT$dest")" = "$line" ]; then
    ok "fonte do $name configurada"
    return 0
  fi
  act "configurar a fonte do $name ($dest)" write_source "$dest" "$line"
}

write_source() {
  local dest="$ROOT$1"
  mkdir -p "$(dirname "$dest")"
  printf '%s\n' "$2" >"$dest.tmp"
  chmod 0644 "$dest.tmp"
  mv "$dest.tmp" "$dest"
  SOURCES_CHANGED=1
}

SOURCES_CHANGED=0

step_docker() {
  local arch=${ARCH_DEB:-amd64} missing="" pkg
  ensure_key Docker "$DOCKER_KEY_URL" "$DOCKER_KEY_FPR" "$DOCKER_KEY_FILE"
  ensure_source Docker "$DOCKER_LIST_FILE" \
    "deb [arch=$arch signed-by=$DOCKER_KEY_FILE] https://download.docker.com/linux/ubuntu $CODENAME stable"

  for pkg in $DOCKER_PACKAGES; do
    if ! pkg_installed "$pkg"; then missing="$missing $pkg"; fi
  done
  if [ -n "$missing" ]; then
    # shellcheck disable=SC2086
    act "instalar do repositório do Docker:$missing" install_from_repo $missing
  else
    ok "Docker instalado"
  fi

  if systemctl is-active --quiet docker 2>/dev/null; then
    ok "serviço docker ativo"
  else
    act "ativar o serviço docker" systemctl enable --now docker
  fi

  if [ "$MODE" = apply ]; then
    local version
    version=$(docker compose version --short 2>/dev/null || true)
    case $version in
      v2.* | 2.* | v[3-9].* | [3-9].*) ok "Docker Compose $version" ;;
      *)
        printf 'O Docker Compose v2 não respondeu (docker compose version).\n' >&2
        return 1
        ;;
    esac
  fi
}

install_from_repo() {
  if [ "$SOURCES_CHANGED" = 1 ] || [ "${APT_UPDATED:-0}" = 0 ]; then
    apt_update
    APT_UPDATED=1
    SOURCES_CHANGED=0
  fi
  apt_install "$@"
}

step_tailscale() {
  ensure_key Tailscale "$TS_KEY_URL" "$TS_KEY_FPR" "$TS_KEY_FILE"
  ensure_source Tailscale "$TS_LIST_FILE" \
    "deb [signed-by=$TS_KEY_FILE] https://pkgs.tailscale.com/stable/ubuntu $CODENAME main"

  if pkg_installed tailscale; then
    ok "Tailscale instalado"
  else
    act "instalar do repositório do Tailscale: tailscale" install_from_repo tailscale
  fi

  if systemctl is-active --quiet tailscaled 2>/dev/null; then
    ok "serviço tailscaled ativo (a entrada na tailnet fica para a etapa de ingresso)"
  else
    act "ativar o serviço tailscaled (sem entrar na tailnet)" systemctl enable --now tailscaled
  fi
}

# Depois do firewall, o SSH tem de seguir liberado e no ar. Se não, avisa alto e falha.
verify_ssh_still_open() {
  [ "$MODE" = apply ] || return 0
  local port status
  status=$(ufw status 2>/dev/null || true)
  for port in $SSH_PORTS; do
    if ! ufw_allows_port "$port"; then
      printf 'ATENÇÃO: o ufw não mostra a liberação de %s/tcp. Não feche esta sessão; rode: sudo ufw allow %s/tcp\n' \
        "$port" "$port" >&2
      return 1
    fi
  done
  if ! printf '%s\n' "$status" | grep -q '^Status: active'; then
    printf 'O ufw não ficou ativo.\n' >&2
    return 1
  fi
  if systemctl is-active --quiet ssh 2>/dev/null || systemctl is-active --quiet ssh.socket 2>/dev/null; then
    ok "SSH segue no ar e liberado em: $SSH_PORTS"
  else
    printf 'ATENÇÃO: o serviço ssh não aparece ativo. Não feche esta sessão.\n' >&2
    return 1
  fi
}
