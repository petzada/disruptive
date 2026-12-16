#!/usr/bin/env bash
# Teste de integração do deploy/compose.yaml (spec M2-01, issue #154).
# Precisa de Linux com Docker Engine e Compose v2 (2.24 ou mais novo), curl e acesso aos registros das imagens.
# Não toca no compose de produção: usa um projeto próprio, volumes e redes próprios e apaga tudo no fim.
# Não imprime segredos nem endereços do host ou das redes, nem em sucesso nem em falha.
# Os testes de isolamento só miram alvos criados aqui (nenhum endereço de terceiros).
# O proxy de saída (deploy/egress/compose.egress.yaml, imagem construída de apps/egress-proxy) sobe no mesmo projeto:
# o Firecrawl só sai por ele (rede crawl-proxy, alias "egress", spec M4-04).
#
#   bash deploy/compose/test/integration.sh
#
# Variáveis opcionais:
#   FIRECRAWL_REAL=1        sobe o Firecrawl de verdade (imagens grandes) em vez da imagem de teste
#   DISRUPTIVE_HTTP_PORT    porta do host para o bots-server de teste (padrão 3900, para não colidir com a real)
#   KEEP=1                  não apaga nada no fim (para inspecionar)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
deploy_dir="$(cd "$here/../.." && pwd)"
repo_dir="$(cd "$deploy_dir/.." && pwd)"
project="dsr-compose-it-$$"
export DISRUPTIVE_SCOPE="$project"
outside_net="dsr-compose-it-outside-$$"
target="dsr-compose-it-target-$$"
client_image="disruptive-it/stub:it"
proxy_image="disruptive-it/egress-proxy:it"
port="${DISRUPTIVE_HTTP_PORT:-3900}"

fail() {
  printf 'FALHOU: %s\n' "$*" >&2
  exit 1
}
ok() { printf 'ok  %s\n' "$*"; }

command -v docker >/dev/null || fail "docker não encontrado"
command -v curl >/dev/null || fail "curl não encontrado"
docker compose version >/dev/null || fail "Docker Compose v2 não encontrado"

secrets_dir="$(mktemp -d)"
chmod 0700 "$secrets_dir"

files=(-f "$deploy_dir/compose.yaml" -f "$deploy_dir/egress/compose.egress.yaml" -f "$here/compose.test.yaml")
if [[ "${FIRECRAWL_REAL:-0}" != "1" ]]; then
  files+=(-f "$here/compose.firecrawl-stub.yaml")
fi

compose() {
  docker compose -p "$project" --project-directory "$deploy_dir" "${files[@]}" "$@"
}

cleanup() {
  local code=$?
  if [[ "${KEEP:-0}" == "1" ]]; then
    printf 'KEEP=1: projeto %s mantido\n' "$project"
    return
  fi
  docker rm -f "$target" >/dev/null 2>&1 || true
  docker network rm "$outside_net" >/dev/null 2>&1 || true
  compose --profile runner down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$secrets_dir"
  exit "$code"
}
trap cleanup EXIT

# Estado resumido, sem as colunas de portas e endereços.
show_state() { compose ps -a --format '{{.Service}} {{.State}} {{.Health}}' >&2 || true; }

# Segredos sintéticos, gerados aqui e nunca impressos.
random_hex() { od -An -tx1 -N24 /dev/urandom | tr -d ' \n'; }
pg_password="$(random_hex)"
printf '%s' "$pg_password" >"$secrets_dir/postgres-password"
printf 'postgres://disruptive:%s@postgres:5432/disruptive' "$pg_password" >"$secrets_dir/database-url"
printf '01%s' "$(od -An -tx1 -N31 /dev/urandom | tr -d ' \n')" >"$secrets_dir/vapid-private-key"
# O compose monta arquivos, não a pasta: a pasta fica 0700 e o arquivo legível pelo usuário do container.
chmod 0644 "$secrets_dir/postgres-password" "$secrets_dir/database-url" "$secrets_dir/vapid-private-key"
unset pg_password

export DISRUPTIVE_VERSION=it
export DISRUPTIVE_SECRETS_DIR="$secrets_dir"
export DISRUPTIVE_HTTP_PORT="$port"
export EGRESS_PROXY_IMAGE="$proxy_image"
FIRECRAWL_INTERNAL_PASSWORD="$(random_hex)"
export FIRECRAWL_INTERNAL_PASSWORD

# 1. Valida o arquivo.
compose --profile runner config --quiet || fail "compose config"
ok "compose valida"

# 2. Imagens de teste. A genérica também é o cliente TCP dos testes de isolamento.
compose --profile runner build --quiet >/dev/null || fail "build das imagens de teste"
docker build --quiet -t "$client_image" "$here/images/stub" >/dev/null || fail "build da imagem do cliente de teste"
docker build --quiet -f "$repo_dir/apps/egress-proxy/Dockerfile" -t "$proxy_image" "$repo_dir" >/dev/null ||
  fail "build do proxy de saída"
ok "imagens de teste construídas"

# 3. Sobe e espera os healthchecks.
compose up -d --wait --wait-timeout 300 >/dev/null || {
  show_state
  fail "up --wait"
}
ok "serviços saudáveis"

health="$(curl -fsS "http://127.0.0.1:$port/healthz")" || fail "GET /healthz pelo loopback"
[[ "$health" == *'"ready":true'* ]] || fail "/healthz sem ready:true"
ok "GET /healthz responde ready:true pelo loopback"

# 4. O runner é só imagem: nenhum container dele.
[[ -z "$(compose ps -a -q runner)" ]] || fail "container do runner existe"
docker image inspect disruptive-it/runner:it >/dev/null || fail "imagem do runner não preparada"
ok "runner preparado sem container"

# 5. Portas e montagens de todos os containers do projeto.
containers="$(compose ps -a -q)"
[[ -n "$containers" ]] || fail "nenhum container"
for id in $containers; do
  name="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$id")"
  bindings="$(docker inspect -f '{{range $p, $b := .NetworkSettings.Ports}}{{range $b}}{{.HostIp}}:{{.HostPort}}->{{$p}} {{end}}{{end}}' "$id")"
  if [[ "$name" == "bots-server" ]]; then
    [[ "$(echo "$bindings" | xargs)" == "127.0.0.1:$port->3000/tcp" ]] || fail "bots-server publica porta fora do esperado"
  else
    [[ -z "${bindings// /}" ]] || fail "$name publica porta"
  fi
  mounts="$(docker inspect -f '{{range .Mounts}}{{.Source}}|{{.Destination}} {{end}}' "$id")"
  [[ "$mounts" != *docker.sock* ]] || fail "$name monta o socket do Docker"
  [[ "$mounts" != *master.key* ]] || fail "$name monta a chave mestra"
  privileged="$(docker inspect -f '{{.HostConfig.Privileged}}' "$id")"
  [[ "$privileged" == "false" ]] || fail "$name é privilegiado"
done
ok "só o bots-server publica porta, em loopback; sem socket do Docker, chave mestra ou modo privilegiado"

psql() { compose exec -T postgres psql -U disruptive -d disruptive -v ON_ERROR_STOP=1 -qtAX "$@"; }

# 6. Extensão vector e uma linha persistida.
[[ "$(psql -c "select extname from pg_extension where extname = 'vector'")" == "vector" ]] || fail "extensão vector ausente"
dist="$(psql -c "select '[1,2,3]'::vector <-> '[1,2,4]'::vector")"
[[ "$dist" == "1" ]] || fail "distância vetorial inesperada"
psql -c "create table it_persist (id int primary key, embedding vector(3)); insert into it_persist values (1, '[1,2,3]')" >/dev/null
[[ "$(psql -c 'show server_version_num' | cut -c1-2)" == "17" ]] || fail "Postgres não é 17"
ok "Postgres 17 com vector funcionando"

# 6b. Com o Firecrawl real: a fila (NUQ) iniciou no banco postgres, com pg_cron, separada do banco da aplicação.
if [[ "${FIRECRAWL_REAL:-0}" == "1" ]]; then
  nuq_cron="$(compose exec -T firecrawl-nuq psql -U postgres -d postgres -v ON_ERROR_STOP=1 -qtAX \
    -c "select extname from pg_extension where extname = 'pg_cron'")" || fail "consulta ao Postgres da fila do Firecrawl"
  [[ "$nuq_cron" == "pg_cron" ]] || fail "pg_cron ausente no Postgres da fila do Firecrawl"
  [[ -z "$(psql -c "select extname from pg_extension where extname = 'pg_cron'")" ]] ||
    fail "pg_cron apareceu no banco da aplicação"
  ok "fila do Firecrawl iniciada no próprio Postgres, separada do banco da aplicação"
fi

# 7. Reinício completo (down sem -v, depois up): a linha e o log sobrevivem.
compose down >/dev/null 2>&1
compose up -d --wait --wait-timeout 300 >/dev/null 2>&1 || {
  show_state
  fail "up após down"
}
[[ "$(psql -c 'select embedding::text from it_persist where id = 1')" == "[1,2,3]" ]] || fail "linha não sobreviveu ao reinício"
compose exec -T bots-server sh -ec 'test "$MACHINE_CONTROL_SOCKET" = /run/machine/control.sock && test "$(stat -c %u:%g:%a /run/machine)" = 1000:1000:700' || fail "diretório de controle sem isolamento"
starts="$(compose exec -T bots-server sh -c 'grep -c "\"msg\":\"start\"" /var/log/disruptive/server.log')"
[[ "$starts" -ge 2 ]] || fail "log não persistiu entre reinícios"
ok "banco e logs persistem entre reinícios"

# 8. Isolamento entre redes, sempre com o mesmo cliente (probe.ts) e o mesmo comando.
# probe.ts sai com 0 quando conecta e 10 quando não conecta. Qualquer outro código (imagem ausente, rede
# inexistente, erro do Docker) é falha do próprio teste, nunca confundida com isolamento.
probe() {
  local net="$1" host="$2" p="$3" rc=0
  docker run --rm --pull never --network "$net" "$client_image" bun probe.ts "$host" "$p" >/dev/null 2>&1 || rc=$?
  return "$rc"
}
expect_reach() {
  local label="$1" rc=0
  shift
  probe "$@" || rc=$?
  [[ "$rc" -eq 0 ]] || fail "controle positivo não conectou ($label, código $rc): erro do teste, não isolamento"
}
expect_blocked() {
  local label="$1" rc=0
  shift
  probe "$@" || rc=$?
  case "$rc" in
    10) ;;
    0) fail "isolamento quebrado: $label" ;;
    *) fail "erro do teste ao checar $label (código $rc)" ;;
  esac
}
ip_of() {
  docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$1" | awk '{print $1}'
}

# Alvo controlado fora do projeto, numa rede comum com saída: faz o papel de "outro endereço" e de "internet".
docker network create "$outside_net" >/dev/null || fail "criar rede de teste"
docker run -d --name "$target" --network "$outside_net" -e PORT=8080 "$client_image" >/dev/null ||
  fail "subir alvo de teste"
target_ip="$(ip_of "$target")"
pg_ip="$(ip_of "$(compose ps -q postgres)")"
[[ -n "$target_ip" && -n "$pg_ip" ]] || fail "endereços dos containers não encontrados"
for _ in $(seq 1 20); do
  probe "$outside_net" "$target" 8080 && break
  sleep 0.5
done

net() { printf '%s_%s' "$project" "$1"; }

# Fora do projeto: alcança o próprio alvo, não alcança o Postgres.
expect_reach "fora do projeto → alvo de teste" "$outside_net" "$target" 8080
expect_blocked "fora do projeto → Postgres" "$outside_net" "$pg_ip" 5432

# Rede data (bots-server ↔ Postgres): Postgres sim, saída não.
expect_reach "data → Postgres" "$(net data)" postgres 5432
expect_blocked "data → fora (sem saída)" "$(net data)" "$target_ip" 8080

# Rede crawl (bots-server ↔ Firecrawl): Firecrawl sim, Postgres e saída não.
expect_reach "crawl → Firecrawl" "$(net crawl)" firecrawl-api 3002
expect_blocked "crawl → Postgres por nome" "$(net crawl)" postgres 5432
expect_blocked "crawl → Postgres por endereço" "$(net crawl)" "$pg_ip" 5432
expect_blocked "crawl → fora (sem saída)" "$(net crawl)" "$target_ip" 8080

# Rede crawl-deps (dependências do Firecrawl): Redis sim; Postgres, bots-server e saída não.
expect_reach "crawl-deps → Redis do Firecrawl" "$(net crawl-deps)" firecrawl-redis 6379
expect_blocked "crawl-deps → Postgres por nome" "$(net crawl-deps)" postgres 5432
expect_blocked "crawl-deps → Postgres por endereço" "$(net crawl-deps)" "$pg_ip" 5432
expect_blocked "crawl-deps → bots-server" "$(net crawl-deps)" bots-server 3000
expect_blocked "crawl-deps → fora (sem saída)" "$(net crawl-deps)" "$target_ip" 8080

# Rede crawl-proxy (Firecrawl ↔ proxy de saída, spec M4-04): o proxy sim; Postgres, bots-server e saída direta não.
crawl_proxy_net="$project-crawl-proxy"
expect_reach "crawl-proxy → proxy de saída" "$crawl_proxy_net" egress 3128
expect_blocked "crawl-proxy → fora (sem saída direta)" "$crawl_proxy_net" "$target_ip" 8080
expect_blocked "crawl-proxy → Postgres por nome" "$crawl_proxy_net" postgres 5432
expect_blocked "crawl-proxy → Postgres por endereço" "$crawl_proxy_net" "$pg_ip" 5432
expect_blocked "crawl-proxy → bots-server" "$crawl_proxy_net" bots-server 3000
expect_blocked "crawl-proxy → Redis do Firecrawl" "$crawl_proxy_net" firecrawl-redis 6379

# Rede machines (futuros containers dos bots): bots-server sim; Postgres, Firecrawl e saída não.
expect_reach "machines → bots-server" "$(net machines)" bots-server 3000
expect_blocked "machines → Postgres por nome" "$(net machines)" postgres 5432
expect_blocked "machines → Postgres por endereço" "$(net machines)" "$pg_ip" 5432
expect_blocked "machines → Firecrawl" "$(net machines)" firecrawl-api 3002
expect_blocked "machines → fora (sem saída)" "$(net machines)" "$target_ip" 8080
ok "redes isoladas (controles positivos e negativos com o mesmo cliente)"

# 8b. Firecrawl e Playwright só em redes internas: nenhuma rota direta para fora, a saída é o proxy.
for service in firecrawl-api firecrawl-playwright; do
  cid="$(compose ps -q "$service")"
  [[ -n "$cid" ]] || fail "container de $service não encontrado"
  nets="$(docker inspect -f '{{range $n, $_ := .NetworkSettings.Networks}}{{$n}} {{end}}' "$cid")"
  [[ " $nets " == *" $crawl_proxy_net "* ]] || fail "$service fora da rede do proxy"
  for n in $nets; do
    [[ "$(docker network inspect -f '{{.Internal}}' "$n")" == "true" ]] || fail "$service numa rede com saída"
  done
  env_proxy="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$cid" | grep -c '^HTTPS_PROXY=http://egress:3128$' || true)"
  [[ "$env_proxy" == "1" ]] || fail "$service sem HTTPS_PROXY apontando para o proxy"
done
ok "Firecrawl e Playwright só em redes internas, com o proxy de saída configurado"

# 8c. Pelo proxy, a partir da rede do Firecrawl, destinos internos são recusados (403) e o próprio proxy não vira
#     ponte para o Postgres. proxyget.ts: 0 = 2xx, 11 = recusado pelo proxy, 10 = sem conexão; o resto é erro do teste.
proxyget() {
  local rc=0
  docker run --rm --pull never --network "$crawl_proxy_net" "$client_image" bun proxyget.ts \
    "http://egress:3128" "$1" >/dev/null 2>&1 || rc=$?
  return "$rc"
}
expect_refused_by_proxy() {
  local label="$1" rc=0
  proxyget "$2" || rc=$?
  case "$rc" in
    11) ;;
    0) fail "proxy deixou passar: $label" ;;
    *) fail "erro do teste ao checar $label pelo proxy (código $rc)" ;;
  esac
}
# Porta 80 (aceita pelo proxy): a recusa vem do endereço, não da porta.
expect_refused_by_proxy "rede do Docker (alvo de teste)" "http://$target_ip/"
expect_refused_by_proxy "Postgres por endereço" "http://$pg_ip/"
expect_refused_by_proxy "nome de serviço do compose" "http://bots-server/healthz"
expect_refused_by_proxy "loopback" "http://127.0.0.1/"
ok "proxy recusa destinos internos vindos da rede do Firecrawl"

# 9. Nas interfaces do host só o loopback responde, com o mesmo cliente na rede do host.
expect_reach "host → bots-server pelo loopback" host 127.0.0.1 "$port"
host_ips="$(hostname -I 2>/dev/null || true)"
checked=0
for ip in $host_ips; do
  case "$ip" in 127.* | ::1) continue ;; esac
  for p in "$port" 3000 3002 5432 5672 6379; do
    expect_blocked "porta $p numa interface do host" host "$ip" "$p"
  done
  checked=$((checked + 1))
done
ok "nenhuma porta do compose responde nas interfaces do host ($checked interfaces conferidas)"

printf 'tudo certo\n'
