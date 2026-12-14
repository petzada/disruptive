#!/usr/bin/env bash
# Teste de integração do deploy/compose.yaml (spec M2-01, issue #154).
# Precisa de Linux com Docker Engine e Compose v2 (2.24 ou mais novo), curl e acesso ao Docker Hub.
# Não toca no compose de produção: usa um projeto próprio, volumes próprios e apaga tudo no fim.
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
project="dsr-compose-it-$$"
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

files=(-f "$deploy_dir/compose.yaml" -f "$here/compose.test.yaml")
if [[ "${FIRECRAWL_REAL:-0}" != "1" ]]; then
  files+=(-f "$here/compose.firecrawl-stub.yaml")
fi

compose() {
  docker compose -p "$project" --project-directory "$deploy_dir" "${files[@]}" "$@"
}

cleanup() {
  local code=$?
  if [[ "${KEEP:-0}" == "1" ]]; then
    printf 'KEEP=1: projeto %s e segredos em %s mantidos\n' "$project" "$secrets_dir"
    return
  fi
  compose --profile runner down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$secrets_dir"
  exit "$code"
}
trap cleanup EXIT

# Segredos sintéticos, gerados aqui e nunca impressos.
random_hex() { od -An -tx1 -N24 /dev/urandom | tr -d ' \n'; }
pg_password="$(random_hex)"
printf '%s' "$pg_password" >"$secrets_dir/postgres-password"
printf 'postgres://disruptive:%s@postgres:5432/disruptive' "$pg_password" >"$secrets_dir/database-url"
# O compose monta arquivos, não a pasta: a pasta fica 0700 e o arquivo legível pelo usuário do container.
chmod 0644 "$secrets_dir/postgres-password" "$secrets_dir/database-url"
unset pg_password

export DISRUPTIVE_VERSION=it
export DISRUPTIVE_SECRETS_DIR="$secrets_dir"
export DISRUPTIVE_HTTP_PORT="$port"
FIRECRAWL_INTERNAL_PASSWORD="$(random_hex)"
export FIRECRAWL_INTERNAL_PASSWORD

# 1. Valida o arquivo.
compose --profile runner config --quiet || fail "compose config"
ok "compose valida"

# 2. Imagens de teste.
compose --profile runner build --quiet >/dev/null || fail "build das imagens de teste"
ok "imagens de teste construídas"

# 3. Sobe e espera os healthchecks.
compose up -d --wait --wait-timeout 300 || {
  compose ps -a >&2 || true
  fail "up --wait"
}
ok "serviços saudáveis"

health="$(curl -fsS "http://127.0.0.1:$port/healthz")" || fail "GET /healthz em 127.0.0.1:$port"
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
    [[ "$(echo "$bindings" | xargs)" == "127.0.0.1:$port->3000/tcp" ]] || fail "bots-server publica '$bindings'"
  else
    [[ -z "${bindings// /}" ]] || fail "$name publica porta: $bindings"
  fi
  mounts="$(docker inspect -f '{{range .Mounts}}{{.Source}}|{{.Destination}} {{end}}' "$id")"
  [[ "$mounts" != *docker.sock* ]] || fail "$name monta o socket do Docker"
  [[ "$mounts" != *master.key* ]] || fail "$name monta a chave mestra"
  privileged="$(docker inspect -f '{{.HostConfig.Privileged}}' "$id")"
  [[ "$privileged" == "false" ]] || fail "$name é privilegiado"
done
ok "só o bots-server publica porta, em 127.0.0.1; sem socket do Docker, chave mestra ou modo privilegiado"

psql() { compose exec -T postgres psql -U disruptive -d disruptive -v ON_ERROR_STOP=1 -qtAX "$@"; }

# 6. Extensão vector e uma linha persistida.
[[ "$(psql -c "select extname from pg_extension where extname = 'vector'")" == "vector" ]] || fail "extensão vector ausente"
dist="$(psql -c "select '[1,2,3]'::vector <-> '[1,2,4]'::vector")"
[[ "$dist" == "1" ]] || fail "distância vetorial inesperada: $dist"
psql -c "create table it_persist (id int primary key, embedding vector(3)); insert into it_persist values (1, '[1,2,3]')" >/dev/null
[[ "$(psql -c 'show server_version_num' | cut -c1-2)" == "17" ]] || fail "Postgres não é 17"
ok "Postgres 17 com vector funcionando"

# 7. Reinício completo (down sem -v, depois up): a linha e o log sobrevivem.
compose down >/dev/null
compose up -d --wait --wait-timeout 300 >/dev/null || fail "up após down"
[[ "$(psql -c 'select embedding::text from it_persist where id = 1')" == "[1,2,3]" ]] || fail "linha não sobreviveu ao reinício"
starts="$(compose exec -T bots-server sh -c 'grep -c "\"msg\":\"start\"" /var/log/disruptive/server.log')"
[[ "$starts" -ge 2 ]] || fail "log não persistiu entre reinícios ($starts inícios)"
ok "banco e logs persistem entre reinícios"

# 8. Isolamento entre redes.
pg_ip="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$(compose ps -q postgres)" | xargs)"
[[ -n "$pg_ip" ]] || fail "sem IP do postgres"
if docker run --rm busybox:1.37 nc -z -w 3 "$pg_ip" 5432 >/dev/null 2>&1; then
  fail "um container fora do projeto alcança o Postgres em $pg_ip:5432"
fi
# Controle positivo: o nc existe e funciona dentro da rede do Firecrawl.
compose exec -T firecrawl-redis sh -c 'nc -z -w 3 127.0.0.1 6379' >/dev/null 2>&1 || fail "nc indisponível no firecrawl-redis"
if compose exec -T firecrawl-redis sh -c 'nc -z -w 3 postgres 5432' >/dev/null 2>&1; then
  fail "a rede do Firecrawl alcança o Postgres"
fi
if compose exec -T firecrawl-redis sh -c 'nc -z -w 3 bots-server 3000' >/dev/null 2>&1; then
  fail "as dependências do Firecrawl alcançam o bots-server"
fi
if compose exec -T firecrawl-redis sh -c 'nc -z -w 3 1.1.1.1 443' >/dev/null 2>&1; then
  fail "o Redis do Firecrawl tem saída para a internet"
fi
ok "Postgres e dependências do Firecrawl isolados"

# 9. Nada responde pelos endereços públicos do host.
public_ips="$(hostname -I 2>/dev/null || true)"
for ip in $public_ips; do
  case "$ip" in 127.* | ::1 | 172.1[6-9].* | 172.2[0-9].* | 172.3[0-1].*) continue ;; esac
  for p in "$port" 3000 3002 5432 5672 6379; do
    if timeout 3 bash -c "exec 3<>/dev/tcp/$ip/$p" 2>/dev/null; then
      fail "porta $p responde em $ip"
    fi
  done
done
ok "nenhuma porta do compose responde nas interfaces do host (${public_ips:-nenhuma})"

printf 'tudo certo\n'
