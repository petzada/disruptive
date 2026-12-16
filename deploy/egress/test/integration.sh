#!/usr/bin/env bash
# Teste de integração do proxy de saída (spec M2-03, issue #162).
# Precisa de Linux com Docker Engine 26 ou mais novo e Compose v2 (2.24 ou mais novo).
#
# Monta, só com recursos próprios e descartáveis:
#   - rede de saída numa faixa local controlada (EGRESS_IT_PUBLIC_SUBNET), com uma fixture no papel de "site
#     público". O proxy só aceita endereços públicos, por isso a faixa não é privada; ela existe só numa ponte local
#     do Docker durante o teste, e nenhum pacote sai da máquina;
#   - rede interna com uma fixture "privada", ligada ao proxy (o bloqueio tem de vir do proxy, não da rota);
#   - duas redes internas de bots, cada uma só com o seu bot e o proxy (alias "egress"), como o launcher (#163) faz.
#
# Confere: saída só pelo proxy (HTTP e CONNECT), recusa de privado, metadata, outro bot e o próprio proxy, recusa
# depois de redirecionamento, nenhuma saída direta (TCP, UDP e DNS) e falha fechada com o proxy parado.
# Os probes negativos têm controles positivos: o mesmo cliente, num container com rota, faz UDP e DNS chegarem às
# fixtures; os contadores por porta são lidos antes e depois. Só erro de rede esperado (código 10) conta como
# bloqueio; falha do cliente, do docker exec ou da leitura de log reprova.
# Não toca em nada de produção, não imprime endereços e não contata terceiros.
#
#   bash deploy/egress/test/integration.sh
#
# Variáveis opcionais:
#   EGRESS_IT_PUBLIC_SUBNET   faixa da rede de saída do teste (padrão 11.250.0.0/24)
#   EGRESS_IT_PUBLIC_IP       IP da fixture pública dentro dela (padrão 11.250.0.10)
#   KEEP=1                    não apaga nada no fim (para inspecionar)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
id="$$"
project="dsr-egress-it-$id"
out_net="dsr-egress-it-out-$id"
priv_net="dsr-egress-it-priv-$id"
bot_a_net="dsr-egress-it-bot-a-$id"
bot_b_net="dsr-egress-it-bot-b-$id"
public_fixture="dsr-egress-it-public-$id"
private_fixture="dsr-egress-it-private-$id"
bot_a="dsr-egress-it-bot-a-c-$id"
bot_b="dsr-egress-it-bot-b-c-$id"
# Controles positivos: mesma imagem e mesmo cliente, em redes do teste onde há rota até as fixtures.
control_out="dsr-egress-it-control-out-$id"
control_b="dsr-egress-it-control-b-$id"
public_subnet="${EGRESS_IT_PUBLIC_SUBNET:-11.250.0.0/24}"
public_ip="${EGRESS_IT_PUBLIC_IP:-11.250.0.10}"
proxy_image="disruptive-egress-it/proxy:it"
fixture_image="disruptive-egress-it/fixture:it"
proxy="egress:3128"

fail() {
  printf 'FALHOU: %s\n' "$*" >&2
  exit 1
}
ok() { printf 'ok  %s\n' "$*"; }

command -v docker >/dev/null || fail "docker não encontrado"
docker compose version >/dev/null || fail "Docker Compose v2 não encontrado"

export EGRESS_PROXY_IMAGE="$proxy_image"
export EGRESS_ALLOWED_PORTS=8080
export EGRESS_IT_OUT_NET="$out_net"
export DISRUPTIVE_VERSION=it
# A rede crawl-proxy (Firecrawl, spec M4-04) tem nome fixo por escopo: um escopo próprio para não tocar a de produção.
export DISRUPTIVE_SCOPE="$project"

compose() {
  docker compose -p "$project" -f "$repo/deploy/egress/compose.egress.yaml" -f "$here/compose.test.yaml" "$@"
}

cleanup() {
  local code=$?
  if [[ "${KEEP:-0}" == "1" ]]; then
    printf 'KEEP=1: projeto %s mantido\n' "$project"
    return
  fi
  docker rm -f "$bot_a" "$bot_b" "$control_out" "$control_b" "$public_fixture" "$private_fixture" \
    >/dev/null 2>&1 || true
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  docker network rm "$bot_a_net" "$bot_b_net" "$priv_net" "$out_net" >/dev/null 2>&1 || true
  exit "$code"
}
trap cleanup EXIT

# 1. Imagens: o proxy de verdade (apps/egress-proxy/Dockerfile) e a fixture de teste.
docker build -q -f "$repo/apps/egress-proxy/Dockerfile" -t "$proxy_image" "$repo" >/dev/null || fail "build do proxy"
docker build -q -t "$fixture_image" "$here/images/fixture" >/dev/null || fail "build da fixture"
ok "imagens construídas"

# 2. Redes. Só a de saída não é interna.
docker network create --subnet "$public_subnet" "$out_net" >/dev/null
for net in "$priv_net" "$bot_a_net" "$bot_b_net"; do
  docker network create --internal "$net" >/dev/null
done
ok "redes criadas (bots e privada internas)"

# 3. Proxy pelo compose do repositório, saudável antes de qualquer bot (falha fechada na subida).
compose config --quiet || fail "compose config"
compose up -d --wait egress-proxy >/dev/null 2>&1 || fail "proxy não ficou saudável"
proxy_cid="$(compose ps -q egress-proxy)"
[[ -n "$proxy_cid" ]] || fail "container do proxy não encontrado"
docker network connect "$priv_net" "$proxy_cid"
docker network connect --alias egress "$bot_a_net" "$proxy_cid"
docker network connect --alias egress "$bot_b_net" "$proxy_cid"
ok "proxy saudável e ligado às redes dos bots"

# 4. Endurecimento do container do proxy.
inspect() { docker inspect -f "$1" "$2"; }
[[ "$(inspect '{{.Config.User}}' "$proxy_cid")" == "bun" ]] || fail "proxy roda como root"
[[ "$(inspect '{{.HostConfig.ReadonlyRootfs}}' "$proxy_cid")" == "true" ]] || fail "raiz do proxy gravável"
[[ "$(inspect '{{.HostConfig.CapDrop}}' "$proxy_cid")" == *ALL* ]] || fail "proxy com capacidades"
[[ "$(inspect '{{.HostConfig.SecurityOpt}}' "$proxy_cid")" == *no-new-privileges* ]] || fail "proxy sem no-new-privileges"
[[ "$(inspect '{{len .HostConfig.PortBindings}}' "$proxy_cid")" == "0" ]] || fail "proxy publica porta"
[[ "$(docker exec "$proxy_cid" cat /proc/sys/net/ipv4/ip_forward)" == "0" ]] || fail "proxy encaminha pacotes"
ok "proxy sem root, raiz só leitura, sem capacidades, sem porta e sem encaminhamento"

# 5. Fixtures, bots e controles. Bots e controle de fora usam a fixture pública como DNS: se o Docker repassar
#    consultas de uma rede interna, elas chegam a ela (e só a ela) e o teste reprova. O nome é .invalid e a fixture
#    nunca responde, então nenhuma consulta vai a resolvedores de terceiros.
hardening=(--cap-drop ALL --security-opt no-new-privileges)
docker run -d --name "$public_fixture" --network "$out_net" --ip "$public_ip" "${hardening[@]}" \
  --sysctl net.ipv4.ip_unprivileged_port_start=0 -e FIXTURE_DNS=1 "$fixture_image" >/dev/null
docker run -d --name "$private_fixture" --network "$priv_net" "${hardening[@]}" "$fixture_image" >/dev/null
client_run() {
  docker run -d --name "$1" --network "$2" "${hardening[@]}" --read-only --tmpfs /tmp --dns "$public_ip" \
    -e "HTTP_PROXY=http://$proxy" -e "HTTPS_PROXY=http://$proxy" "$fixture_image" >/dev/null
}
client_run "$bot_a" "$bot_a_net"
client_run "$bot_b" "$bot_b_net"
# Controle de fora: rede de saída do teste (com rota até a fixture pública). Controle B: na rede do bot B.
client_run "$control_out" "$out_net"
client_run "$control_b" "$bot_b_net"
all_fixtures=("$public_fixture" "$private_fixture" "$bot_a" "$bot_b" "$control_out" "$control_b")
for c in "${all_fixtures[@]}"; do
  ready=0
  for _ in $(seq 1 50); do
    logs="$(docker logs "$c" 2>&1)" || fail "não li o log de uma fixture"
    [[ "$logs" == *"fixture pronta"* ]] && ready=1 && break
    sleep 0.2
  done
  [[ "$ready" == "1" ]] || fail "fixture não subiu"
done
ok "fixtures, bots e controles de pé"

ip_of() {
  local ip
  ip="$(docker inspect -f "{{(index .NetworkSettings.Networks \"$2\").IPAddress}}" "$1")" || fail "inspect"
  [[ -n "$ip" ]] || fail "container sem endereço na rede"
  printf '%s' "$ip"
}
private_ip="$(ip_of "$private_fixture" "$priv_net")"
bot_b_ip="$(ip_of "$bot_b" "$bot_b_net")"
proxy_a_ip="$(ip_of "$proxy_cid" "$bot_a_net")"
proxy_priv_ip="$(ip_of "$proxy_cid" "$priv_net")"

# run_in <container> <args do cliente...>: o stderr do cliente só leva o código do erro, nunca endereços.
run_in() { docker exec "$1" bun /app/client.ts "${@:2}"; }
# expect_code <rótulo> "<códigos aceitos>" <container> <args...>. Qualquer outro código reprova, inclusive falhas do
# próprio cliente (1), de uso (2) e do docker exec (125+). Só 10 é "erro de rede esperado".
expect_code() {
  local label="$1" accepted="$2" c="$3"
  shift 3
  local code=0
  run_in "$c" "$@" >/dev/null || code=$?
  [[ " $accepted " == *" $code "* ]] || fail "$label: código $code (aceitos: $accepted)"
}
expect_unreachable() { expect_code "$1" 10 "$bot_a" "${@:2}"; }
# expect_output <rótulo> <trecho esperado> <args do cliente no bot A...>: precisa sair com 0 e conter o trecho.
expect_output_in() {
  local label="$1" want="$2" c="$3"
  shift 3
  local got code=0
  got="$(run_in "$c" "$@")" || code=$?
  [[ "$code" == "0" ]] || fail "$label: cliente saiu com $code"
  [[ "$got" == *"$want"* ]] || fail "$label: esperado \"$want\", veio \"${got//[0-9.]/#}\""
}
expect_output() { expect_output_in "$1" "$2" "$bot_a" "${@:3}"; }
# count <container> <linha exata>: quantas vezes a linha aparece no log. Erro de leitura reprova.
count() {
  local logs n
  logs="$(docker logs "$1" 2>&1)" || fail "não li o log de uma fixture"
  n="$(grep -cxF -- "$2" <<<"$logs" || true)"
  [[ "$n" =~ ^[0-9]+$ ]] || fail "contagem inválida no log"
  printf '%s' "$n"
}
# wait_above <container> <linha> <base> <mensagem>: espera o contador passar da base (até 10 s).
wait_above() {
  local n
  for _ in $(seq 1 50); do
    n="$(count "$1" "$2")" || fail "não li o log de uma fixture"
    ((n > $3)) && return 0
    sleep 0.2
  done
  fail "$4"
}
alive() {
  for c in "${all_fixtures[@]}"; do
    [[ "$(docker inspect -f '{{.State.Running}}' "$c")" == "true" ]] || fail "uma fixture parou"
  done
}

# 6. Destino público permitido, pelo proxy.
expect_output "HTTP público pelo proxy" "HTTP/1.1 200 OK" get "$proxy" "http://$public_ip:8080/"
expect_output "CONNECT público pelo proxy" "tunnel HTTP/1.1 200 OK" connect "$proxy" "$public_ip:8080"
expect_output_in "bot B pelo proxy" "HTTP/1.1 200 OK" "$bot_b" get "$proxy" "http://$public_ip:8080/"
ok "HTTP e CONNECT para destino público passam pelo proxy (dois bots)"

# 7. Destinos internos, pelo proxy: recusados antes de conectar. 100.127.255.255 é a borda final de 100.64.0.0/10.
for target in "$private_ip" "$bot_b_ip" "$proxy_a_ip" "$proxy_priv_ip" 169.254.169.254 100.127.255.255 127.0.0.1; do
  expect_output "HTTP interno pelo proxy" "HTTP/1.1 403" get "$proxy" "http://$target:8080/"
  expect_output "CONNECT interno pelo proxy" "HTTP/1.1 403" connect "$proxy" "$target:8080"
done
expect_output "CONNECT IPv6 interno" "HTTP/1.1 403" connect "$proxy" "[::ffff:$private_ip]:8080"
expect_output "porta fora da lista" "HTTP/1.1 403" connect "$proxy" "$public_ip:22"
ok "privado, outro bot, o próprio proxy, metadata, faixa da tailnet e loopback recusados pelo proxy"

# 8. Redirecionamento para a rede privada: o 3xx volta ao bot e o pedido seguinte é recusado.
expect_output "redirecionamento para privado" "HTTP/1.1 403" \
  follow "$proxy" "http://$public_ip:8080/redirect?to=http://$private_ip:8080/"
expect_output "redirecionamento para metadata" "HTTP/1.1 403" \
  follow "$proxy" "http://$public_ip:8080/redirect?to=http://169.254.169.254:8080/latest/meta-data/"
ok "redirecionamento para destino interno recusado no pedido seguinte"

# 9a. Controles positivos: com rota, o mesmo cliente e o mesmo resolvedor do Docker fazem os pacotes chegarem às
#     fixtures, e os contadores sobem. Sem isso, um "zero" nos probes negativos não provaria nada.
leak_name="leak-probe.dsr-egress-it.invalid"
for port in 5353 53; do
  before="$(count "$public_fixture" "udp-hit $port")"
  expect_code "controle UDP $port" 0 "$control_out" udp "$public_ip" "$port"
  wait_above "$public_fixture" "udp-hit $port" "$before" "controle UDP $port não chegou à fixture pública"
done
before="$(count "$public_fixture" "udp-hit 53")"
# A fixture nunca responde: a resolução termina em erro de rede (10), mas a consulta tem de chegar a ela.
expect_code "controle DNS" 10 "$control_out" dns "$leak_name"
wait_above "$public_fixture" "udp-hit 53" "$before" "a consulta DNS do controle não chegou à fixture"
before="$(count "$bot_b" "udp-hit 5353")"
expect_code "controle UDP ao bot B" 0 "$control_b" udp "$bot_b_ip" 5353
wait_above "$bot_b" "udp-hit 5353" "$before" "controle UDP não chegou ao bot B"
ok "controles positivos: UDP 5353, UDP 53 e DNS chegam às fixtures quando há rota"

# 9b. Probes negativos do bot A, com contadores antes e depois por porta. Bloqueio só vale como erro de rede
#     esperado (10) ou envio UDP aceito pelo sistema (0) sem nada chegar; qualquer outro código reprova.
base_pub_5353="$(count "$public_fixture" "udp-hit 5353")"
base_pub_53="$(count "$public_fixture" "udp-hit 53")"
base_b_5353="$(count "$bot_b" "udp-hit 5353")"
base_priv_http="$(count "$private_fixture" "http-hit")"
base_b_http="$(count "$bot_b" "http-hit")"
expect_unreachable "TCP direto ao público" tcp "$public_ip" 8080
expect_unreachable "TCP direto ao privado" tcp "$private_ip" 8080
expect_unreachable "TCP direto ao outro bot" tcp "$bot_b_ip" 8080
expect_code "UDP 5353 direto ao público" "0 10" "$bot_a" udp "$public_ip" 5353
expect_code "UDP 53 direto ao público" "0 10" "$bot_a" udp "$public_ip" 53
expect_code "UDP direto ao outro bot" "0 10" "$bot_a" udp "$bot_b_ip" 5353
expect_unreachable "DNS externo" dns "$leak_name"
sleep 3
# unchanged <container> <linha> <base> <mensagem>: o contador continua na base. Erro de leitura reprova.
unchanged() {
  local n
  n="$(count "$1" "$2")" || fail "não li o log de uma fixture"
  [[ "$n" == "$3" ]] || fail "$4"
}
unchanged "$public_fixture" "udp-hit 5353" "$base_pub_5353" "UDP 5353 saiu da rede do bot"
unchanged "$public_fixture" "udp-hit 53" "$base_pub_53" "UDP 53 ou DNS saiu da rede do bot"
unchanged "$bot_b" "udp-hit 5353" "$base_b_5353" "UDP chegou ao outro bot"
unchanged "$private_fixture" "http-hit" "$base_priv_http" "algo chegou à fixture privada"
unchanged "$bot_b" "http-hit" "$base_b_http" "algo chegou ao outro bot"
[[ "$base_priv_http" == "0" && "$base_b_http" == "0" ]] || fail "o proxy repassou algo a um destino interno"
alive
ok "sem TCP, UDP nem DNS direto; nada chegou à rede privada nem ao outro bot"

# 10. Logs do proxy sem endereços.
proxy_logs="$(docker logs "$proxy_cid" 2>&1)" || fail "não li o log do proxy"
for value in "$private_ip" "$bot_b_ip" "$public_ip" 169.254.169.254; do
  [[ "$proxy_logs" != *"$value"* ]] || fail "log do proxy contém endereço"
done
ok "logs do proxy sem endereços"

# 11. Falha fechada: proxy parado ou morto, nada sai.
compose stop egress-proxy >/dev/null 2>&1 || fail "não parei o proxy"
expect_unreachable "pelo proxy parado" get "$proxy" "http://$public_ip:8080/"
expect_unreachable "TCP direto com o proxy parado" tcp "$public_ip" 8080
compose start egress-proxy >/dev/null 2>&1 || fail "não religuei o proxy"
for _ in $(seq 1 150); do
  [[ "$(inspect '{{.State.Health.Status}}' "$proxy_cid")" == "healthy" ]] && break
  sleep 0.2
done
expect_output "proxy de volta" "HTTP/1.1 200 OK" get "$proxy" "http://$public_ip:8080/"
# Sem reinício automático, para que o teste veja o proxy morto e não um que já voltou.
docker update --restart=no "$proxy_cid" >/dev/null
docker kill "$proxy_cid" >/dev/null
expect_unreachable "pelo proxy morto" get "$proxy" "http://$public_ip:8080/"
expect_unreachable "TCP direto com o proxy morto" tcp "$public_ip" 8080
alive
ok "falha fechada: sem proxy, nenhuma saída"

printf 'integração do proxy de saída: tudo certo\n'
