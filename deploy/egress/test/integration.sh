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

compose() {
  docker compose -p "$project" -f "$repo/deploy/egress/compose.egress.yaml" -f "$here/compose.test.yaml" "$@"
}

cleanup() {
  local code=$?
  if [[ "${KEEP:-0}" == "1" ]]; then
    printf 'KEEP=1: projeto %s mantido\n' "$project"
    return
  fi
  docker rm -f "$bot_a" "$bot_b" "$public_fixture" "$private_fixture" >/dev/null 2>&1 || true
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

# 5. Fixtures e bots. Os bots usam a fixture pública como DNS: se o Docker repassar consultas de uma rede interna,
#    elas chegam a ela (e só a ela) e o teste reprova.
hardening=(--cap-drop ALL --security-opt no-new-privileges)
docker run -d --name "$public_fixture" --network "$out_net" --ip "$public_ip" "${hardening[@]}" \
  --sysctl net.ipv4.ip_unprivileged_port_start=0 -e FIXTURE_DNS=1 "$fixture_image" >/dev/null
docker run -d --name "$private_fixture" --network "$priv_net" "${hardening[@]}" "$fixture_image" >/dev/null
bot_run() {
  docker run -d --name "$1" --network "$2" "${hardening[@]}" --read-only --tmpfs /tmp --dns "$public_ip" \
    -e "HTTP_PROXY=http://$proxy" -e "HTTPS_PROXY=http://$proxy" "$fixture_image" >/dev/null
}
bot_run "$bot_a" "$bot_a_net"
bot_run "$bot_b" "$bot_b_net"
for c in "$public_fixture" "$private_fixture" "$bot_a" "$bot_b"; do
  for _ in $(seq 1 50); do
    docker logs "$c" 2>&1 | grep -q "fixture pronta" && break
    sleep 0.2
  done
  docker logs "$c" 2>&1 | grep -q "fixture pronta" || fail "fixture não subiu"
done
ok "fixtures e bots de pé"

ip_of() { docker inspect -f "{{(index .NetworkSettings.Networks \"$2\").IPAddress}}" "$1"; }
private_ip="$(ip_of "$private_fixture" "$priv_net")"
bot_b_ip="$(ip_of "$bot_b" "$bot_b_net")"
proxy_a_ip="$(ip_of "$proxy_cid" "$bot_a_net")"
proxy_priv_ip="$(ip_of "$proxy_cid" "$priv_net")"

client() { docker exec "$bot_a" bun /app/client.ts "$@" 2>/dev/null; }
# expect_output <rótulo> <trecho esperado> <args do cliente...>
expect_output() {
  local label="$1" want="$2"
  shift 2
  local got
  got="$(client "$@")" || true
  [[ "$got" == *"$want"* ]] || fail "$label: esperado \"$want\", veio \"${got//[0-9.]/#}\""
}
# expect_unreachable <rótulo> <args do cliente...>
expect_unreachable() {
  local label="$1"
  shift
  local code=0
  client "$@" >/dev/null || code=$?
  [[ "$code" == "10" ]] || fail "$label: alcançou (código $code)"
}
hits() { docker logs "$1" 2>&1 | grep -c "$2" || true; }

# 6. Destino público permitido, pelo proxy.
expect_output "HTTP público pelo proxy" "HTTP/1.1 200 OK" get "$proxy" "http://$public_ip:8080/"
expect_output "CONNECT público pelo proxy" "tunnel HTTP/1.1 200 OK" connect "$proxy" "$public_ip:8080"
[[ "$(docker exec "$bot_b" bun /app/client.ts get "$proxy" "http://$public_ip:8080/" 2>/dev/null)" == *"200 OK"* ]] ||
  fail "bot B pelo proxy"
ok "HTTP e CONNECT para destino público passam pelo proxy (dois bots)"

# 7. Destinos internos, pelo proxy: recusados antes de conectar.
for target in "$private_ip" "$bot_b_ip" "$proxy_a_ip" "$proxy_priv_ip" 169.254.169.254 100.100.100.100 127.0.0.1; do
  expect_output "HTTP interno pelo proxy" "HTTP/1.1 403" get "$proxy" "http://$target:8080/"
  expect_output "CONNECT interno pelo proxy" "HTTP/1.1 403" connect "$proxy" "$target:8080"
done
expect_output "CONNECT IPv6 interno" "HTTP/1.1 403" connect "$proxy" "[::ffff:$private_ip]:8080"
expect_output "porta fora da lista" "HTTP/1.1 403" connect "$proxy" "$public_ip:22"
ok "privado, outro bot, o próprio proxy, metadata, tailnet e loopback recusados pelo proxy"

# 8. Redirecionamento para a rede privada: o 3xx volta ao bot e o pedido seguinte é recusado.
expect_output "redirecionamento para privado" "HTTP/1.1 403" \
  follow "$proxy" "http://$public_ip:8080/redirect?to=http://$private_ip:8080/"
expect_output "redirecionamento para metadata" "HTTP/1.1 403" \
  follow "$proxy" "http://$public_ip:8080/redirect?to=http://169.254.169.254:8080/latest/meta-data/"
ok "redirecionamento para destino interno recusado no pedido seguinte"

# 9. Sem saída direta: TCP, UDP e DNS não saem da rede do bot, nem para outro bot.
expect_unreachable "TCP direto ao público" tcp "$public_ip" 8080
expect_unreachable "TCP direto ao privado" tcp "$private_ip" 8080
expect_unreachable "TCP direto ao outro bot" tcp "$bot_b_ip" 8080
client udp "$public_ip" 5353 >/dev/null || true
client udp "$public_ip" 53 >/dev/null || true
client udp "$bot_b_ip" 5353 >/dev/null || true
expect_unreachable "DNS externo" dns "leak-probe.dsr-egress-it.invalid"
sleep 1
[[ "$(hits "$public_fixture" udp-hit)" == "0" ]] || fail "UDP ou DNS saiu da rede do bot"
[[ "$(hits "$bot_b" udp-hit)" == "0" ]] || fail "UDP chegou ao outro bot"
[[ "$(hits "$private_fixture" http-hit)" == "0" ]] || fail "algo chegou à fixture privada"
[[ "$(hits "$bot_b" http-hit)" == "0" ]] || fail "algo chegou ao outro bot"
ok "sem TCP, UDP nem DNS direto; nada chegou à rede privada nem ao outro bot"

# 10. Logs do proxy sem endereços.
proxy_logs="$(docker logs "$proxy_cid" 2>&1)"
for value in "$private_ip" "$bot_b_ip" "$public_ip" 169.254.169.254; do
  [[ "$proxy_logs" != *"$value"* ]] || fail "log do proxy contém endereço"
done
ok "logs do proxy sem endereços"

# 11. Falha fechada: proxy parado ou morto, nada sai.
compose stop egress-proxy >/dev/null 2>&1
expect_unreachable "pelo proxy parado" get "$proxy" "http://$public_ip:8080/"
expect_unreachable "TCP direto com o proxy parado" tcp "$public_ip" 8080
compose start egress-proxy >/dev/null 2>&1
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
ok "falha fechada: sem proxy, nenhuma saída"

printf 'integração do proxy de saída: tudo certo\n'
