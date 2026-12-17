#!/usr/bin/env bash
# Teste de integração do bootstrap (spec M2-01, issue #156) com as imagens reais do bots-server (M2-02) e do
# runner (M2-03), construídas desta cópia do repositório.
#
# Precisa de Linux com Docker Engine, Compose v2 (2.24 ou mais novo), curl e acesso aos registros das imagens
# base. Não precisa de root: tudo fica numa árvore descartável (DISRUPTIVE_HOST_ROOT) e num projeto próprio do
# compose, apagados no fim. Não usa tailnet nem VPS: o ingresso é pulado e a origem web é sintética.
# Não imprime segredos (chave, senhas, URL do banco), nem em sucesso nem em falha.
#
#   bash deploy/bootstrap/test/integration.sh
#
# Variáveis opcionais:
#   DISRUPTIVE_HTTP_PORT   porta do bots-server de teste no loopback (padrão 3901)
#   DISRUPTIVE_GATE_PORT   porta do gate de teste no loopback (padrão 3911)
#   KEEP=1                 não apaga nada no fim (para inspecionar)
#   KEEP_IMAGES=1          apaga o projeto, mas mantém as imagens construídas (a do runner é grande)
set -euo pipefail
umask 077

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
project="dsr-boot-it-$$"
version="it-boot"
port="${DISRUPTIVE_HTTP_PORT:-3901}"
gate_port="${DISRUPTIVE_GATE_PORT:-3911}"
origin="https://disruptive-it.example"
stub_image="disruptive-it/stub:it"

fail() {
  printf 'FALHOU: %s\n' "$*" >&2
  exit 1
}
ok() { printf 'ok  %s\n' "$*"; }

command -v docker >/dev/null || fail "docker não encontrado"
command -v curl >/dev/null || fail "curl não encontrado"
docker compose version >/dev/null || fail "Docker Compose v2 não encontrado"

work="$(mktemp -d)"
root="$work/root"
mkdir -p "$root"
conf="$root/etc/disruptive"

compose() {
  docker compose -p "$project" --project-directory "$root/opt/disruptive" \
    --env-file "$conf/compose.env" --env-file "$conf/secrets/firecrawl.env" \
    -f "$root/opt/disruptive/compose.yaml" -f "$root/opt/disruptive/compose/gate.yaml" \
    -f "$here/compose.it.yaml" "$@"
}

cleanup() {
  local code=$?
  if [[ "${KEEP:-0}" == "1" ]]; then
    printf 'KEEP=1: projeto %s e pasta de teste mantidos\n' "$project"
    return
  fi
  if [[ -f "$conf/compose.env" && -f "$conf/secrets/firecrawl.env" ]]; then
    compose --profile runner down -v --remove-orphans >/dev/null 2>&1 || true
  fi
  # O proxy de saída (#325) sobe no projeto próprio <projeto>-egress.
  if [[ -f "$conf/compose.env" ]]; then
    docker compose -p "$project-egress" --project-directory "$root/opt/disruptive" --env-file "$conf/compose.env" \
      -f "$root/opt/disruptive/egress/compose.egress.yaml" down -v --remove-orphans >/dev/null 2>&1 || true
  fi
  if [[ "${KEEP_IMAGES:-0}" != "1" ]]; then
    docker image rm "disruptive-bots-server:$version" "disruptive-runner:$version" \
      "disruptive-egress-proxy:$version" "disruptive-bots-machine:$version" >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
  exit "$code"
}
trap cleanup EXIT

show_state() { compose ps -a --format '{{.Service}} {{.State}} {{.Health}}' >&2 || true; }

# Dono sintético, gerado aqui e nunca impresso. Só hex, para caber em JSON sem escape.
random_hex() { od -An -tx1 -N "$1" /dev/urandom | tr -d ' \n'; }
owner_email="dono-$(random_hex 4)@example.com"
owner_password="$(random_hex 16)"
printf '%s\n%s\n' "$owner_email" "$owner_password" >"$work/owner-input"
printf '{"email":"%s","password":"%s"}' "$owner_email" "$owner_password" >"$work/login.json"
printf '{"email":"%s","password":"%s"}' "$owner_email" "errada-$(random_hex 8)" >"$work/login-wrong.json"
unset owner_password

# Roda o bootstrap como o install.sh: num subshell, fora de qualquer "||", para o set -e dele valer.
# O código sai em BOOT_RC.
bootstrap() {
  local tty_in=$1
  set +e
  (
    export DISRUPTIVE_HOST_ROOT="$root"
    export DISRUPTIVE_COMPOSE_PROJECT="$project"
    export DISRUPTIVE_HTTP_PORT="$port"
    export DISRUPTIVE_GATE_PORT="$gate_port"
    export DISRUPTIVE_COMPOSE_OVERRIDE="$here/compose.it.yaml"
    export DISRUPTIVE_TTY_IN="$tty_in"
    export DISRUPTIVE_TTY_OUT="$work/tty-out"
    export DISRUPTIVE_OWNER_INPUT_FILE="$work/owner-input"
    export DISRUPTIVE_SKIP_INGRESS=1
    export DISRUPTIVE_TEST_WEB_ORIGIN="$origin"
    export DISRUPTIVE_VERSION="$version"
    unset BOTS_SERVER_IMAGE RUNNER_IMAGE EGRESS_PROXY_IMAGE BOTS_MACHINE_IMAGE DISRUPTIVE_TEST_SYSTEMD
    # shellcheck source=../bootstrap.sh
    . "$repo/deploy/bootstrap/bootstrap.sh"
    bootstrap_main apply "$repo"
  ) >"$work/run.out" 2>"$work/run.err"
  BOOT_RC=$?
  set -e
}

# Arquivo de padrões com todos os segredos conhecidos, montado só por pipe e arquivo: nenhum valor passa por
# argumento de comando. Linhas vazias saem, porque um padrão vazio casaria com tudo.
build_patterns() {
  {
    if [[ -f "$conf/master.key" ]]; then
      od -An -tx1 -v "$conf/master.key" | tr -d ' \n'
      printf '\n'
      od -An -tx1 -v "$conf/master.key" | tr -d ' \n' | tail -c 8
      printf '\n'
    fi
    if [[ -f "$conf/secrets/postgres-password" ]]; then
      cat "$conf/secrets/postgres-password"
      printf '\n'
    fi
    if [[ -f "$conf/secrets/firecrawl.env" ]]; then sed -n 's/^FIRECRAWL_INTERNAL_PASSWORD=//p' "$conf/secrets/firecrawl.env"; fi
    sed -n 2p "$work/owner-input"
  } | grep -v '^$' >"$work/patterns" || true
}

# Nada do que o bootstrap imprime pode trazer segredo.
assert_quiet() {
  local file
  build_patterns
  [[ -s "$work/patterns" ]] || fail "sem padrões de segredo para conferir"
  for file in "$work/run.out" "$work/run.err"; do
    if grep -qF -f "$work/patterns" "$file"; then fail "um segredo apareceu na saída do bootstrap"; fi
  done
  return 0
}

# Diagnóstico de falha: só as últimas linhas, sem nenhum segredo conhecido e sem linhas com cara de credencial.
# Nunca o run.err bruto.
show_diag() {
  local file
  build_patterns
  for file in "$work/run.out" "$work/run.err"; do
    printf -- '--- %s (últimas linhas, sanitizadas)\n' "$(basename "$file")" >&2
    tail -n 40 "$file" | grep -vF -f "$work/patterns" | grep -viE 'postgres(ql)?://|password|passwd|secret|token|key=' >&2 || true
  done
}

mode_of() { stat -c '%a' "$1"; }

# 0. Imagem leve no lugar do Firecrawl (a mesma do teste do compose).
docker build --quiet -t "$stub_image" "$repo/deploy/compose/test/images/stub" >/dev/null || fail "build da imagem de teste"
ok "imagem de teste do Firecrawl construída"

# 1. Sem terminal: gera a chave, não a mostra e para antes do compose (pendente, 3).
bootstrap "$work/sem-terminal"
rc=$BOOT_RC
[[ "$rc" == 3 ]] || { show_diag; fail "primeira execução sem terminal devia ficar pendente (veio $rc)"; }
[[ "$(wc -c <"$conf/master.key" | tr -d ' ')" == 32 ]] || fail "chave mestra não tem 32 bytes"
[[ "$(mode_of "$conf")" == 700 ]] || fail "/etc/disruptive não é 700"
[[ "$(mode_of "$conf/master.key")" == 600 ]] || fail "master.key não é 600"
[[ ! -e "$conf/secrets" ]] || fail "segredos gerados antes da cópia offline"
assert_quiet
key_sum="$(sha256sum "$conf/master.key" | cut -c1-64)"
ok "chave mestra gerada uma vez (32 bytes, 600, pasta 700); compose espera a cópia offline"

# 2. O dono confirma a cópia (os 8 últimos caracteres). A resposta vai num arquivo, nunca impressa.
{
  printf 'PRIVADO\n'
  od -An -tx1 -v "$conf/master.key" | tr -d ' \n' | tail -c 8
  printf '\n'
} >"$work/tty-in"
bootstrap "$work/tty-in"
rc=$BOOT_RC
[[ "$rc" == 0 ]] || {
  show_state
  show_diag
  fail "instalação completa (código $rc)"
}
assert_quiet
[[ "$(sha256sum "$conf/master.key" | cut -c1-64)" == "$key_sum" ]] || fail "a chave mestra mudou"
[[ -f "$conf/master.key.offline-confirmed" ]] || fail "confirmação da cópia offline não registrada"
grep -Eqx 'offline-copy v1 [0-9a-f]{64} [0-9T:Z-]+' "$conf/master.key.offline-confirmed" ||
  fail "marcador da cópia offline fora do formato"
grep -q $'\033\\[3J' "$work/tty-out" || fail "o terminal não foi limpo depois de mostrar a chave"
ok "cópia offline confirmada no terminal, que foi limpo; instalação concluída"

# 3. Saúde, gate, portas e montagens.
health="$(curl -fsS "http://127.0.0.1:$port/healthz")" || fail "GET /healthz pelo loopback"
[[ "$health" == *'"ready":true'* ]] || fail "/healthz sem ready:true"
gate_headers="$(curl -q --noproxy '*' -sS -o /dev/null -D - "http://127.0.0.1:$gate_port/healthz")" || fail "gate não respondeu"
[[ "$gate_headers" == *" 404"* ]] || fail "gate não respondeu 404"
grep -qi '^x-disruptive-ingress: *gate' <<<"${gate_headers//$'\r'/}" || fail "gate sem a identidade própria"
ok "bots-server saudável e gate recusando com a própria identidade"

[[ -z "$(compose ps -a -q runner)" ]] || fail "container do runner existe"
docker image inspect "disruptive-runner:$version" >/dev/null || fail "imagem real do runner não preparada"
for id in $(compose ps -a -q); do
  name="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$id")"
  bindings="$(docker inspect -f '{{range $p, $b := .NetworkSettings.Ports}}{{range $b}}{{.HostIp}}:{{.HostPort}}->{{$p}} {{end}}{{end}}' "$id")"
  case "$name" in
    bots-server) [[ "$(echo "$bindings" | xargs)" == "127.0.0.1:$port->3000/tcp" ]] || fail "bots-server publica porta fora do esperado" ;;
    ingress-gate)
      [[ "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$id")" == host ]] || fail "gate fora da rede do host"
      [[ "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}} {{.Config.User}}' "$id")" == "true bun" ]] || fail "gate sem raiz só leitura ou como root"
      ;;
    *) [[ -z "${bindings// /}" ]] || fail "$name publica porta" ;;
  esac
  mounts="$(docker inspect -f '{{range .Mounts}}{{.Source}}|{{.Destination}} {{end}}' "$id")"
  [[ "$mounts" != *docker.sock* ]] || fail "$name monta o socket do Docker"
  [[ "$mounts" != *master.key* ]] || fail "$name monta a chave mestra"
  [[ "$(docker inspect -f '{{.HostConfig.Privileged}}' "$id")" == false ]] || fail "$name é privilegiado"
done
ok "runner só como imagem; só o bots-server publica porta, em loopback; sem socket do Docker nem chave mestra"

# 4. Login do dono criado pelo bootstrap-owner, pela origem HTTPS configurada.
login() {
  curl -q --noproxy '*' -sS -o /dev/null -D "$work/headers" -w '%{http_code}' \
    -H "Origin: $1" -H 'Content-Type: application/json' --data-binary "@$2" \
    "http://127.0.0.1:$port/api/v1/session"
}
[[ "$(login "$origin" "$work/login.json")" == 201 ]] || fail "login do dono não deu 201"
grep -qi '^set-cookie: __Host-dsr_session=' "$work/headers" || fail "login sem o cookie de sessão"
[[ "$(login "$origin" "$work/login-wrong.json")" == 401 ]] || fail "senha errada não deu 401"
[[ "$(login "https://outra-origem.example" "$work/login.json")" == 403 ]] || fail "outra origem não deu 403"
rm -f "$work/headers"
ok "login do dono: 201 com cookie; senha errada 401; outra origem 403"

# 5. Segunda execução: nada muda, nada é reconstruído e a conta não duplica.
sums_before="$(cd "$conf" && find . -type f ! -name compose.env -print0 | sort -z | xargs -0 sha256sum)"
bootstrap "$work/sem-terminal"
rc=$BOOT_RC
[[ "$rc" == 0 ]] || { show_diag; fail "segunda execução (código $rc)"; }
assert_quiet
grep -q 'conta do dono já existe' "$work/run.out" || fail "segunda execução não reconheceu o dono"
! grep -q 'construir a imagem' "$work/run.out" || fail "segunda execução reconstruiu imagens"
sums_after="$(cd "$conf" && find . -type f ! -name compose.env -print0 | sort -z | xargs -0 sha256sum)"
[[ "$sums_before" == "$sums_after" ]] || fail "chave ou segredos mudaram na segunda execução"
owners="$(compose exec -T postgres psql -U disruptive -d disruptive -qtAX -c "select count(*) from member where role = 'owner'")"
[[ "$owners" == 1 ]] || fail "número de donos diferente de 1"
[[ "$(login "$origin" "$work/login.json")" == 201 ]] || fail "login depois da segunda execução"
rm -f "$work/headers"
ok "segunda execução sem duplicar conta, sem trocar chave ou segredos e sem rebuild"

# 6. Chave sumiu com a instalação de pé: não gera outra (volume real e segredos são indícios) e retoma depois
# de restaurar o arquivo.
mv "$conf/master.key" "$work/master.key.bak"
bootstrap "$work/sem-terminal"
[[ "$BOOT_RC" == 1 ]] || { show_diag; fail "sem a chave, a instalação devia parar (veio $BOOT_RC)"; }
[[ ! -e "$conf/master.key" ]] || fail "uma chave nova foi gerada"
grep -q 'instalação anterior' "$work/run.err" || fail "sem diagnóstico de instalação anterior"
mv "$work/master.key.bak" "$conf/master.key"
bootstrap "$work/sem-terminal"
[[ "$BOOT_RC" == 0 ]] || { show_diag; fail "não retomou depois de restaurar a chave (veio $BOOT_RC)"; }
[[ "$(sha256sum "$conf/master.key" | cut -c1-64)" == "$key_sum" ]] || fail "a chave restaurada mudou"
ok "sem a chave e com a instalação de pé, não gera outra; restaurada, retoma"

printf 'tudo certo\n'
