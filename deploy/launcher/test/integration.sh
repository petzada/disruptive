#!/usr/bin/env bash
# Teste de integração do launcher restrito (spec M2-03, issue #163).
# Precisa de Linux com Docker Engine 26 ou mais novo, Compose v2 (2.24 ou mais novo) e curl. Roda como root ou como
# usuário do grupo docker. Não precisa de Bun no host.
#
# Sobe, só com recursos próprios e descartáveis (escopo e projeto com o PID no nome):
#   - o proxy de saída real (apps/egress-proxy) e a entrada de máquina real (deploy/launcher/Dockerfile) pelo
#     compose do repositório;
#   - o launcher real, compilado (alvo launcher-bin), como processo no host, com socket e credenciais numa pasta
#     temporária;
#   - runners reais (apps/runner/Dockerfile), que fazem hello e ready pelo canal interno.
#
# Confere: falha fechada sem proxy (e start recusado que não sobe depois sozinho), concorrência sem container duplicado, limites reais (cgroup), usuário sem root e
# sem capacidades, volume preservado ao parar e retomar, um bot sem acesso ao volume e à rede do outro, revogação
# (credencial antiga recusada com 4401), reconciliação após queda da entrada de máquina e do launcher, religação do
# proxy recriado e logs sem credencial. Nenhuma chamada externa, login ou navegador.
#
#   bash deploy/launcher/test/integration.sh
#
# Variáveis opcionais:
#   RUNNER_IMAGE   imagem do runner já construída (pula o build, que é pesado)
#   KEEP=1         não apaga nada no fim (para inspecionar)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
id="$$"
scope="it-$id"
project="dsr-launcher-it-$id"
work="$(mktemp -d)"
api="$work/api"
creds="$work/credentials"
proxy_image="disruptive-launcher-it/proxy:it"
machine_image="disruptive-launcher-it/machine:it"
runner_image="${RUNNER_IMAGE:-disruptive-launcher-it/runner:it}"
launcher_pid=""
bot_a="$(cat /proc/sys/kernel/random/uuid)"
bot_b="$(cat /proc/sys/kernel/random/uuid)"
bot_c="$(cat /proc/sys/kernel/random/uuid)"
bot_d="$(cat /proc/sys/kernel/random/uuid)"
bot_e="$(cat /proc/sys/kernel/random/uuid)"

fail() {
  printf 'FALHOU: %s\n' "$*" >&2
  exit 1
}
ok() { printf 'ok  %s\n' "$*"; }
# Grava num arquivo a saída de um comando docker; se o docker falhar, o teste reprova (nunca mascarado por um grep).
capture() {
  local out="$1"
  shift
  "$@" >"$out" 2>&1 || fail "comando falhou: $1 $2"
}

command -v docker >/dev/null || fail "docker não encontrado"
command -v curl >/dev/null || fail "curl não encontrado"
docker compose version >/dev/null || fail "Docker Compose v2 não encontrado"

# Grupo do socket do launcher: um gid próprio como root, o do usuário caso contrário. Nunca o grupo do Docker.
if [[ "$(id -u)" == "0" ]]; then gid="${LAUNCHER_IT_GID:-61163}"; else gid="$(id -g)"; fi

export EGRESS_PROXY_IMAGE="$proxy_image"
export BOTS_MACHINE_IMAGE="$machine_image"
export DISRUPTIVE_VERSION=it
export DISRUPTIVE_SCOPE="$scope"
export LAUNCHER_API_DIR="$api"
export LAUNCHER_SOCKET_GID="$gid"
export MACHINE_RECONCILE_MS=2000
export MACHINE_HEARTBEAT_MS=5000

compose() {
  docker compose -p "$project" -f "$repo/deploy/egress/compose.egress.yaml" -f "$repo/deploy/launcher/compose.launcher.yaml" "$@"
}

stop_launcher() {
  if [[ -n "$launcher_pid" ]]; then
    kill "$1" "$launcher_pid" 2>/dev/null || true
    wait "$launcher_pid" 2>/dev/null || true
    launcher_pid=""
  fi
}

cleanup() {
  local code=$?
  if [[ "${KEEP:-0}" == "1" ]]; then
    printf 'KEEP=1: escopo %s e pasta %s mantidos\n' "$scope" "$work"
    return
  fi
  stop_launcher -TERM
  docker ps -aq --filter "label=disruptive.scope=$scope" --filter "label=disruptive.role=bot-runner" |
    xargs -r docker rm -f >/dev/null 2>&1 || true
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  docker network ls -q --filter "label=disruptive.scope=$scope" | xargs -r docker network rm >/dev/null 2>&1 || true
  docker volume ls -q --filter "label=disruptive.scope=$scope" | xargs -r docker volume rm >/dev/null 2>&1 || true
  rm -rf "$work"
  exit "$code"
}
trap cleanup EXIT

# 1. Imagens e binário.
docker build -q -f "$repo/apps/egress-proxy/Dockerfile" -t "$proxy_image" "$repo" >/dev/null || fail "build do proxy"
docker build -q -f "$repo/deploy/launcher/Dockerfile" -t "$machine_image" "$repo" >/dev/null || fail "build da entrada"
docker build -q -f "$repo/deploy/launcher/Dockerfile" --target launcher-bin --output "type=local,dest=$work/bin" \
  "$repo" >/dev/null || fail "build do launcher"
if [[ -z "${RUNNER_IMAGE:-}" ]]; then
  docker build -q -f "$repo/apps/runner/Dockerfile" -t "$runner_image" "$repo" >/dev/null || fail "build do runner"
fi
ok "imagens e binário do launcher construídos"

# 2. Pastas do launcher: socket numa, credenciais em outra (nunca montada em serviço).
mkdir -p "$api" "$creds"
chgrp "$gid" "$api"
chmod 0750 "$api"
chmod 0700 "$creds"

start_launcher() {
  LAUNCHER_SOCKET="$api/launcher.sock" LAUNCHER_CREDENTIALS_DIR="$creds" LAUNCHER_SCOPE="$scope" \
    LAUNCHER_RUNNER_IMAGE="$runner_image" LAUNCHER_SOCKET_GID="$gid" LAUNCHER_RECONCILE_MS=2000 \
    LAUNCHER_DOCKER="$(command -v docker)" "$work/bin/disruptive-launcher" 2>>"$work/launcher.log" &
  launcher_pid=$!
  for _ in $(seq 1 50); do
    [[ -S "$api/launcher.sock" ]] && return 0
    sleep 0.2
  done
  fail "launcher não abriu o socket"
}
rm -f "$api/launcher.sock"
start_launcher
[[ "$(stat -c '%a %g' "$api/launcher.sock")" == "660 $gid" ]] || fail "socket do launcher sem 0660 e grupo próprio"
ok "launcher no host, socket 0660 do grupo próprio"

# 3. Proxy e entrada de máquina pelo compose do repositório.
compose config --quiet || fail "compose config"
compose up -d --wait egress-proxy bots-machine >/dev/null 2>&1 || fail "proxy ou entrada não ficaram saudáveis"
proxy_cid="$(compose ps -q egress-proxy)"
machine_cid="$(compose ps -q bots-machine)"
[[ -n "$proxy_cid" && -n "$machine_cid" ]] || fail "containers do compose não encontrados"
compose exec -T bots-machine sh -ec 'test "$MACHINE_CONTROL_SOCKET" = /run/machine/control.sock && test "$(stat -c %u:%g:%a /run/machine)" = 1000:1000:700' || fail "diretório de controle da máquina sem isolamento"
[[ "$(docker inspect -f '{{len .HostConfig.PortBindings}}' "$machine_cid")" == "0" ]] || fail "entrada publica porta"
capture "$work/mounts" docker inspect -f '{{range .Mounts}}{{.Source}} {{end}}' "$machine_cid" "$proxy_cid"
if grep -qF 'docker.sock' "$work/mounts"; then fail "serviço com o socket do Docker"; fi
if grep -qF "$creds" "$work/mounts"; then fail "credenciais montadas na entrada"; fi
ok "proxy e entrada de pé, sem porta publicada e sem o socket do Docker"

# --- auxiliares ---------------------------------------------------------------------------------------------------
ctl() { docker exec "$machine_cid" bun /app/ctl.js "$@" || true; }
field() { sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p"; }
bot_container() { docker ps -aq --filter "label=disruptive.scope=$scope" --filter "label=disruptive.bot=$1"; }
count_bot_containers() { bot_container "$1" | grep -c . || true; }
wait_state() {
  local bot="$1" want="$2" state=""
  for _ in $(seq 1 90); do
    state="$(ctl status "$bot" | field state)"
    [[ "$state" == "$want" ]] && return 0
    sleep 1
  done
  fail "bot não chegou a $want (ficou em ${state:-?})"
}
# Espera o estado de saúde; um container que some ou um inspect que falha até o fim do prazo reprova.
wait_health() {
  for _ in $(seq 1 60); do
    [[ "$(docker inspect -f '{{.State.Health.Status}}' "$1" 2>/dev/null || true)" == "$2" ]] && return 0
    sleep 1
  done
  fail "container não ficou $2"
}
# Corpo pela entrada padrão (vem de um printf embutido do bash): a credencial nunca aparece em argumentos de processo.
launcher_call() {
  curl -q -sS --noproxy '*' --unix-socket "$api/launcher.sock" -H 'content-type: application/json' \
    --data-binary @- http://launcher/v1/launcher
}
# Bot sem nada: nenhum container, rede ou credencial no host, e não marcado para rodar.
assert_absent() {
  local bot="$1" why="$2"
  [[ "$(count_bot_containers "$bot")" == "0" ]] || fail "$why: container presente"
  [[ -z "$(docker network ls -q --filter "name=^dsr-bot-$bot$")" ]] || fail "$why: rede presente"
  [[ ! -e "$creds/$bot" ]] || fail "$why: credencial no host"
  [[ "$(ctl status "$bot" | field desired)" == "stopped" ]] || fail "$why: marcado para rodar"
}
# Vários ciclos de reconciliação (entrada e launcher a cada 2 s) sem que os bots apareçam.
assert_absent_for_cycles() {
  local why="$1"
  shift
  for _ in 1 2 3 4 5 6; do
    sleep 2
    for bot in "$@"; do assert_absent "$bot" "$why"; done
  done
}
# Conecta a host:porta de dentro de um container; imprime "aberto" ou "fechado". Nada sai da máquina.
probe_tcp() {
  docker exec "$1" bun -e '
    const [host, port] = process.argv.slice(1);
    const t = setTimeout(() => { console.log("fechado"); process.exit(0); }, 3000);
    Bun.connect({ hostname: host, port: Number(port), socket: {
      open(s) { clearTimeout(t); console.log("aberto"); s.end(); process.exit(0); },
      data() {}, error() { clearTimeout(t); console.log("fechado"); process.exit(0); },
      connectError() { clearTimeout(t); console.log("fechado"); process.exit(0); },
    }}).catch(() => { clearTimeout(t); console.log("fechado"); process.exit(0); });
  ' "$2" "$3"
}

# 4. Falha fechada sem proxy: o bot não sobe, nada é criado.
compose stop egress-proxy >/dev/null 2>&1
out="$(ctl start "$bot_d")"
[[ "$out" == *'"code":"proxy_unavailable"'* ]] || fail "bot subiu sem proxy"
assert_absent "$bot_d" "sem proxy"
[[ -z "$(ls -A "$creds")" ]] || fail "credencial ficou no host sem proxy"
compose start egress-proxy >/dev/null 2>&1
wait_health "$proxy_cid" healthy
# O pedido recusado não fica enfileirado: com o proxy de volta, o bot D continua ausente por vários ciclos.
assert_absent_for_cycles "start recusado subiu depois sozinho" "$bot_d"
ok "sem proxy saudável nada sobe (falha fechada) e o pedido recusado não sobe depois"

# 5. Concorrência: pedidos simultâneos pela entrada e direto no launcher não duplicam container.
pids=()
for _ in 1 2 3 4 5 6; do
  ctl start "$bot_a" >/dev/null &
  pids+=($!)
done
for p in "${pids[@]}"; do wait "$p" || true; done
[[ "$(count_bot_containers "$bot_a")" == "1" ]] || fail "concorrência pela entrada duplicou o container"
pids=()
for _ in 1 2 3 4 5 6; do
  inst="$(cat /proc/sys/kernel/random/uuid)"
  cred="$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')"
  printf '{"v":1,"op":"start","botId":"%s","instanceId":"%s","credential":"%s"}' "$bot_c" "$inst" "$cred" |
    launcher_call >/dev/null &
  pids+=($!)
done
for p in "${pids[@]}"; do wait "$p" || true; done
# O bot C não foi pedido pela entrada (sem registro): a reconciliação dela pode removê-lo a qualquer momento, então
# aqui vale "no máximo um"; o "exatamente um" está no bot A, acima.
[[ "$(count_bot_containers "$bot_c")" -le 1 ]] || fail "concorrência direta no launcher duplicou o container"
[[ "$(docker network ls -q --filter "name=^dsr-bot-$bot_c$" | grep -c . || true)" -le 1 ]] || fail "rede duplicada"
# Sem registro não há autorização: a entrada remove o bot C sozinha, sem adotá-lo.
removed=0
for _ in $(seq 1 30); do
  if [[ "$(count_bot_containers "$bot_c")" == "0" && -z "$(docker network ls -q --filter "name=^dsr-bot-$bot_c$")" ]]; then
    removed=1 && break
  fi
  sleep 1
done
[[ "$removed" == "1" ]] || fail "bot sem registro na entrada foi adotado"
assert_absent "$bot_c" "bot sem registro"
ok "concorrência: um container por bot; bot sem registro na entrada é removido, não adotado"

# 6. Runner real conecta pelo canal interno (hello e ready) e fica isolado com limites reais.
wait_state "$bot_a" connected
a_cid="$(bot_container "$bot_a")"
a_net="dsr-bot-$bot_a"
[[ "$(docker inspect -f '{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.HostConfig.NanoCpus}}' "$a_cid")" == \
  "2684354560 2684354560 2000000000" ]] || fail "limites do container"
[[ "$(docker inspect -f '{{.HostConfig.Privileged}} {{.HostConfig.ReadonlyRootfs}} {{.Config.User}}' "$a_cid")" == \
  "false true 10001:10001" ]] || fail "privilégio, raiz ou usuário do container"
[[ "$(docker inspect -f '{{.HostConfig.CapDrop}}' "$a_cid")" == *ALL* ]] || fail "capacidades do container"
[[ "$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$a_cid")" == "$a_net " ]] ||
  fail "container em outra rede"
[[ "$(docker network inspect -f '{{.Internal}}' "$a_net")" == "true" ]] || fail "rede do bot não é interna"
[[ "$(docker exec "$a_cid" cat /sys/fs/cgroup/memory.max)" == "2684354560" ]] || fail "memória real do cgroup"
[[ "$(docker exec "$a_cid" cat /sys/fs/cgroup/cpu.max)" == "200000 100000" ]] || fail "CPU real do cgroup"
[[ "$(docker exec "$a_cid" id -u)" == "10001" ]] || fail "runner como root"
[[ "$(docker exec "$a_cid" sh -c 'grep CapEff /proc/self/status' | awk '{print $2}')" == "0000000000000000" ]] ||
  fail "runner com capacidades"
[[ "$(docker exec "$a_cid" sh -c 'grep NoNewPrivs /proc/self/status' | awk '{print $2}')" == "1" ]] ||
  fail "runner sem no-new-privileges"
if docker exec "$a_cid" sh -c 'touch /opt/x' 2>/dev/null; then fail "raiz gravável"; fi
[[ "$(docker exec "$a_cid" sh -c 'echo "${DISRUPTIVE_MACHINE_CREDENTIAL:-}"')" == "" ]] || fail "credencial no ambiente"
ok "runner conectado, 2,5 GB e 2 vCPU reais, uid 10001, sem capacidades, raiz só leitura, uma rede interna"

# 7. Volume: parar e retomar preserva /home/bot.
docker exec "$a_cid" sh -c 'echo marca-a > /home/bot/marca'
ctl stop "$bot_a" >/dev/null
[[ "$(count_bot_containers "$bot_a")" == "0" ]] || fail "stop deixou o container"
[[ -z "$(docker network ls -q --filter "name=^$a_net$")" ]] || fail "stop deixou a rede"
docker volume inspect "dsr-bot-$bot_a-home" >/dev/null || fail "stop apagou o volume"
ctl start "$bot_a" >/dev/null
wait_state "$bot_a" connected
a_cid="$(bot_container "$bot_a")"
[[ "$(docker exec "$a_cid" cat /home/bot/marca)" == "marca-a" ]] || fail "volume não foi preservado"
ok "parar e retomar preserva o volume"

# 8. Isolamento entre bots: volume e rede.
ctl start "$bot_b" >/dev/null
wait_state "$bot_b" connected
b_cid="$(bot_container "$bot_b")"
if docker exec "$b_cid" test -e /home/bot/marca; then fail "bot B vê o volume do A"; fi
capture "$work/b-mounts" docker inspect -f '{{range .Mounts}}{{.Name}} {{end}}' "$b_cid"
if grep -qF "dsr-bot-$bot_a-home" "$work/b-mounts"; then fail "bot B monta o volume do A"; fi
docker exec -d "$a_cid" bun -e 'Bun.listen({ hostname: "0.0.0.0", port: 7777, socket: { open(s) { s.end(); }, data() {} } }); setInterval(() => {}, 1e6);'
sleep 1
a_ip="$(docker inspect -f "{{(index .NetworkSettings.Networks \"$a_net\").IPAddress}}" "$a_cid")"
[[ "$(probe_tcp "$a_cid" "$a_ip" 7777)" == "aberto" ]] || fail "controle: A não alcança a si mesmo"
[[ "$(probe_tcp "$b_cid" "$a_ip" 7777)" == "fechado" ]] || fail "bot B alcança o bot A"
[[ "$(probe_tcp "$b_cid" 192.0.2.1 443)" == "fechado" ]] || fail "bot B tem rota direta para fora"
a_sum="$(docker exec "$a_cid" sha256sum /run/disruptive/credential | cut -d' ' -f1)"
b_sum="$(docker exec "$b_cid" sha256sum /run/disruptive/credential | cut -d' ' -f1)"
[[ "$a_sum" != "$b_sum" ]] || fail "bots com a mesma credencial"
ok "um bot não lê o volume nem alcança a rede do outro; sem rota direta para fora"

# 9. Revogação: credencial antiga recusada com 4401, instância trocada, volume mantido.
old_instance="$(docker inspect -f '{{index .Config.Labels "disruptive.instance"}}' "$a_cid")"
# A credencial antiga vai para um arquivo 0600 da pasta temporária: nunca em variável passada a outro processo.
(umask 077 && docker exec "$a_cid" cat /run/disruptive/credential >"$work/old.cred") || fail "credencial não lida"
tr -d '\r\n' <"$work/old.cred" >"$work/old.pat"
[[ -s "$work/old.pat" ]] || fail "credencial vazia"
ctl revoke "$bot_a" >/dev/null
wait_state "$bot_a" connected
a_cid="$(bot_container "$bot_a")"
new_instance="$(docker inspect -f '{{index .Config.Labels "disruptive.instance"}}' "$a_cid")"
[[ "$new_instance" != "$old_instance" ]] || fail "revogação não trocou a instância"
[[ ! -e "$creds/$bot_a/$old_instance" ]] || fail "credencial revogada ficou no host"
[[ "$(docker exec "$a_cid" cat /home/bot/marca)" == "marca-a" ]] || fail "revogação perdeu o volume"
# hello com a credencial antiga, de dentro do novo container (credencial pela entrada padrão, nunca em argumento).
close_code="$(docker exec -i "$a_cid" bun -e '
  const credential = (await Bun.stdin.text()).trim();
  const ws = new WebSocket("ws://machine:3100/api/machines/connect");
  ws.onopen = () => ws.send(JSON.stringify({ v: 1, type: "hello", instanceId: process.argv[1], credential, lastAck: 0 }));
  ws.onclose = (e) => { console.log(e.code); process.exit(0); };
  setTimeout(() => { console.log("timeout"); process.exit(0); }, 8000);
' "$old_instance" <"$work/old.pat")"
[[ "$close_code" == "4401" ]] || fail "credencial revogada não foi recusada com 4401 (veio $close_code)"
ok "revogação: credencial antiga recusada com 4401, instância nova, volume mantido"

# 10. Queda da entrada de máquina: ao voltar, adota os bots com credenciais novas.
a_before="$new_instance"
docker kill "$machine_cid" >/dev/null
docker start "$machine_cid" >/dev/null
wait_health "$machine_cid" healthy
wait_state "$bot_a" connected
wait_state "$bot_b" connected
a_cid="$(bot_container "$bot_a")"
a_after="$(docker inspect -f '{{index .Config.Labels "disruptive.instance"}}' "$a_cid")" || fail "inspect do bot A"
[[ -n "$a_after" && "$a_after" != "$a_before" ]] || fail "bot adotado com a credencial antiga"
[[ "$(docker exec "$a_cid" cat /home/bot/marca)" == "marca-a" ]] || fail "adoção perdeu o volume"
ok "reconciliação após queda da entrada de máquina"

# 11. Queda do launcher com container perdido: rede órfã removida e bot de volta, isolado.
b_before="$(docker inspect -f '{{index .Config.Labels "disruptive.instance"}}' "$(bot_container "$bot_b")")"
stop_launcher -KILL
docker rm -f "$(bot_container "$bot_b")" >/dev/null
start_launcher
replaced=0
for _ in $(seq 1 90); do
  b_cid="$(bot_container "$bot_b")"
  if [[ -n "$b_cid" ]] &&
    [[ "$(docker inspect -f '{{index .Config.Labels "disruptive.instance"}}' "$b_cid" 2>/dev/null)" != "$b_before" ]]; then
    replaced=1 && break
  fi
  sleep 1
done
[[ "$replaced" == "1" ]] || fail "bot B não voltou após queda do launcher"
wait_state "$bot_b" connected
[[ "$(count_bot_containers "$bot_b")" == "1" ]] || fail "bot B duplicado após queda do launcher"
[[ "$(docker network inspect -f '{{.Internal}}' "dsr-bot-$bot_b")" == "true" ]] || fail "rede do B não é interna"
ok "reconciliação após queda do launcher"

# 12. Proxy recriado: o launcher o religa a toda rede de bot.
compose up -d --force-recreate --wait egress-proxy >/dev/null 2>&1 || fail "proxy recriado não ficou saudável"
proxy_cid="$(compose ps -q egress-proxy)"
for net in "dsr-bot-$bot_a" "dsr-bot-$bot_b"; do
  linked=0
  for _ in $(seq 1 30); do
    if docker network inspect -f '{{range $k, $v := .Containers}}{{$k}} {{end}}' "$net" | grep -q "$proxy_cid"; then
      linked=1 && break
    fi
    sleep 1
  done
  [[ "$linked" == "1" ]] || fail "proxy recriado não voltou à rede de um bot"
done
ok "proxy recriado religado às redes dos bots"

# 13. Proxy parado com bots no ar: a saída fecha (sem proxy e sem rota direta) e nenhum bot novo sobe.
compose stop egress-proxy >/dev/null 2>&1
a_cid="$(bot_container "$bot_a")"
[[ "$(probe_tcp "$a_cid" egress 3128)" == "fechado" ]] || fail "proxy parado ainda responde"
[[ "$(probe_tcp "$a_cid" 192.0.2.1 443)" == "fechado" ]] || fail "saída direta com o proxy parado"
# Bot E nunca pedido antes: recusado, sem container nem rede.
out="$(ctl start "$bot_e")"
[[ "$out" == *'"code":"proxy_unavailable"'* ]] || fail "bot novo subiu com o proxy parado"
assert_absent "$bot_e" "bot novo com o proxy parado"
# Bot D, recusado na etapa 4: segue recusado (não ficou "ativo" por conta própria).
out="$(ctl start "$bot_d")"
[[ "$out" == *'"code":"proxy_unavailable"'* ]] || fail "bot recusado antes subiu com o proxy parado"
assert_absent "$bot_d" "bot recusado antes com o proxy parado"
compose start egress-proxy >/dev/null 2>&1
wait_health "$proxy_cid" healthy
assert_absent_for_cycles "start recusado subiu quando o proxy voltou" "$bot_e" "$bot_d"
ok "proxy parado: saída fechada, nenhum bot novo sobe, nem depois que o proxy volta"

# 14. Logs sem credencial.
# Padrão lido do arquivo (grep -f): a credencial não passa por argumento. Falha do docker logs ou inspect reprova.
[[ -f "$work/launcher.log" ]] || fail "log do launcher ausente"
if grep -qFf "$work/old.pat" "$work/launcher.log"; then fail "credencial no log do launcher"; fi
capture "$work/machine.log" docker logs "$machine_cid"
if grep -qFf "$work/old.pat" "$work/machine.log"; then fail "credencial no log da entrada"; fi
for bot in "$bot_a" "$bot_b"; do
  cid="$(bot_container "$bot")"
  [[ -n "$cid" ]] || fail "container do bot sumiu antes da checagem de logs"
  capture "$work/runner.log" docker logs "$cid"
  if grep -qFf "$work/old.pat" "$work/runner.log"; then fail "credencial no log do runner"; fi
  capture "$work/runner.json" docker inspect "$cid"
  if grep -qFf "$work/old.pat" "$work/runner.json"; then fail "credencial no docker inspect"; fi
done
ok "logs e inspect sem credencial"

printf 'tudo certo\n'
