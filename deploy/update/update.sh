#!/usr/bin/env bash
{ set +x; } 2>/dev/null
set -euo pipefail
umask 077
export LC_ALL=C
root=${DISRUPTIVE_HOST_ROOT:-}
conf="$root/etc/disruptive"
deploy="$root/opt/disruptive"
state="$root/var/lib/disruptive-update"
envfile="$conf/compose.env"
launcher="$conf/launcher.env"
launcher_bin="$root/usr/local/lib/disruptive/disruptive-launcher"
version=${1:-}
[[ $version =~ ^v[0-9][a-zA-Z0-9._-]{0,100}$ ]] || exit 2
approval="$conf/approved/$version"
mkdir -p "$state"
exec 8>"$state/lock"
flock -n 8 || { echo "Já há uma atualização em curso."; exit 3; }
# Só mensagens fixas chegam ao journal.
exec 7>&2 2>/dev/null
fail() { echo "$1" >&7; exit 1; }
[[ ! -e $state/pending ]] || fail "Recuperação pendente. Consulte o README do atualizador."
[[ -f $approval && ! -L $approval && $(stat -c '%u:%a:%h' "$approval") == "$EUID:600:1" ]] ||
  fail "Versão sem aprovação local."
mapfile -t release <"$approval"
# Aprovação v2 (issue #344): servidor, runner e entrada de máquina, nessa ordem. A de 2 linhas é recusada.
server=${release[0]:-}
runner=${release[1]:-}
machine=${release[2]:-}
[[ $server =~ ^ghcr\.io/petzada/disruptive-bots-server@sha256:[a-f0-9]{64}$ &&
   $runner =~ ^ghcr\.io/petzada/disruptive-runner@sha256:[a-f0-9]{64}$ &&
   $machine =~ ^ghcr\.io/petzada/disruptive-bots-machine@sha256:[a-f0-9]{64}$ ]] ||
  fail "Imagens sem digest aprovado."

unset BOTS_SERVER_IMAGE RUNNER_IMAGE EGRESS_PROXY_IMAGE BOTS_MACHINE_IMAGE LAUNCHER_SOCKET_GID DISRUPTIVE_VERSION
compose=(docker compose -p disruptive --project-directory "$deploy" --env-file "$envfile"
  --env-file "$conf/secrets/firecrawl.env" -f "$deploy/compose.yaml" -f "$deploy/compose/gate.yaml")
# Proxy de saída (#325) e entrada de máquina (#344), em projeto próprio e só com o compose.env. O Firecrawl só sai
# pelo proxy (rede crawl-proxy).
egress_file="$deploy/egress/compose.egress.yaml"
machine_file="$deploy/launcher/compose.launcher.yaml"
egress=(docker compose -p disruptive-egress --project-directory "$deploy" --env-file "$envfile" -f "$egress_file"
  -f "$machine_file")
control() {
  timeout "${2:-5}" "${compose[@]}" exec -T bots-server bun -e \
    'const r=await fetch("http://localhost/"+process.argv.at(-1),{unix:"/tmp/disruptive-update.sock"});console.log(await r.text())' "$1"
}
image_id() { docker image inspect --format '{{.Id}}' "$1"; }
# healthy ID_SERVIDOR ID_ENTRADA: launcher ativo; servidor, gate e entrada de máquina saudáveis com essas imagens.
healthy() {
  local service id actual
  systemctl is-active --quiet disruptive-launcher || return 1
  for service in bots-server ingress-gate; do
    id=$("${compose[@]}" ps -q "$service") || return 1
    actual=$(docker inspect --format '{{.Image}} {{.State.Health.Status}}' "$id") || return 1
    [[ $actual == "$1 healthy" ]] || return 1
  done
  id=$("${egress[@]}" ps -q bots-machine) || return 1
  actual=$(docker inspect --format '{{.Image}} {{.State.Health.Status}}' "$id") || return 1
  [[ $actual == "$2 healthy" ]]
}
# Compara o histórico inteiro com o prefixo anterior e o sufixo aditivo revisado.
manifest() {
  docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    --entrypoint /bin/sh "$1" -ec 'cd /app/migrations; LC_ALL=C; export LC_ALL; sha256sum -- *.sql'
}

# Antes de pausar ou trocar qualquer coisa: o proxy de saída de pé e saudável, com a imagem fixada pelo install.sh.
# Repetir é seguro: sem mudança na imagem ou no arquivo, o container fica como está.
[[ -f $egress_file && ! -L $egress_file ]] && grep -q '^EGRESS_PROXY_IMAGE=.' "$envfile" ||
  fail "Proxy de saída não instalado. Rode o install.sh de novo."
# Launcher e entrada de máquina instalados pelo install.sh (#344). Sem eles, nada é trocado.
[[ -f $machine_file && ! -L $machine_file && -f $launcher && ! -L $launcher && -f $launcher_bin &&
   ! -L $launcher_bin ]] && grep -q '^BOTS_MACHINE_IMAGE=.' "$envfile" &&
  grep -q '^LAUNCHER_SOCKET_GID=.' "$envfile" && [[ $(grep -c '^LAUNCHER_RUNNER_IMAGE=' "$launcher") == 1 ]] ||
  fail "Launcher não instalado. Rode o install.sh de novo."
timeout 120 "${egress[@]}" up -d --pull never --wait --wait-timeout 120 egress-proxy >/dev/null ||
  fail "Proxy de saída sem saúde. Nada trocado."
old_server=$(sed -n 's/^BOTS_SERVER_IMAGE=//p' "$envfile")
old_runner=$(sed -n 's/^RUNNER_IMAGE=//p' "$envfile")
old_machine=$(sed -n 's/^BOTS_MACHINE_IMAGE=//p' "$envfile")
old_version=$(sed -n 's/^DISRUPTIVE_VERSION=//p' "$envfile")
old_id=$(image_id "$old_server")
old_runner_id=$(image_id "$old_runner")
old_machine_id=$(image_id "$old_machine")
healthy "$old_id" "$old_machine_id" && [[ $(control status) == open ]] || fail "Instalação sem saúde ou já pausada."
cp "$envfile" "$state/previous"
cp "$launcher" "$state/previous-launcher"
cp "$launcher_bin" "$state/previous-launcher-bin"
record() {
  printf '%s\n' "$@" >"$state/active.tmp" && mv -T "$state/active.tmp" "$state/active"
}
record "$old_version" "$old_id" "$old_runner_id" "$old_machine_id"
docker pull "$server" >/dev/null && docker pull "$runner" >/dev/null && docker pull "$machine" >/dev/null ||
  fail "Falha ao baixar imagens."
new_id=$(image_id "$server")
new_runner_id=$(image_id "$runner")
new_machine_id=$(image_id "$machine")
# O launcher do host vem da imagem aprovada da entrada de máquina: os dois sempre na mesma versão.
docker run --rm --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --entrypoint /bin/cat "$machine" /opt/disruptive-launcher/disruptive-launcher >"$state/next-launcher-bin" &&
  [[ -s $state/next-launcher-bin ]] || fail "Imagem da entrada sem o launcher."
manifest "$old_id" >"$state/expected"
for line in "${release[@]:3}"; do
  [[ $line =~ ^additive\ ([a-f0-9]{64}\ \ [0-9]{4}(_[a-z0-9]+)+\.sql)$ ]] ||
    fail "Aprovação de migração inválida."
  printf '%s\n' "${BASH_REMATCH[1]}" >>"$state/expected"
done
manifest "$new_id" >"$state/candidate"
[[ -s $state/expected ]] && cmp -s "$state/expected" "$state/candidate" ||
  fail "Histórico alterado ou migração sem aprovação aditiva."

replace() {
  cp "$1" "$2.next" && mv -T "$2.next" "$2"
}
replace_bin() {
  install -m 0755 "$1" "$2.next" && mv -T "$2.next" "$2"
}
# activate ID_SERVIDOR ID_ENTRADA: launcher, depois servidor e gate, por fim a entrada de máquina.
activate() {
  systemctl restart disruptive-launcher >/dev/null && systemctl is-active --quiet disruptive-launcher || return 1
  timeout 120 "${compose[@]}" up -d --no-deps --pull never --wait --wait-timeout 120 bots-server ingress-gate >/dev/null &&
    timeout 120 "${egress[@]}" up -d --no-deps --pull never --wait --wait-timeout 120 bots-machine >/dev/null &&
    healthy "$1" "$2" && [[ $(control status) == paused ]]
}
rollback() {
  replace "$state/previous" "$envfile" && replace "$state/previous-launcher" "$launcher" &&
    replace_bin "$state/previous-launcher-bin" "$launcher_bin" || return 1
  [[ $(image_id "$old_server") == "$old_id" && $(image_id "$old_runner") == "$old_runner_id" &&
     $(image_id "$old_machine") == "$old_machine_id" ]] &&
    activate "$old_id" "$old_machine_id" && record "$old_version" "$old_id" "$old_runner_id" "$old_machine_id"
}
swapping=0
finish() {
  local code=$?
  trap - EXIT
  if (( swapping && code == 0 )) && ! healthy "$new_id" "$new_machine_id"; then code=1; fi
  if (( swapping && code != 0 )); then
    if ! rollback; then
      echo "Reversão falhou. Fila bloqueada. Recupere previous conforme o README do atualizador." >&7
      exit 4
    fi
    echo "Versão anterior restaurada." >&7
  fi
  if { (( !swapping )) && ! healthy "$old_id" "$old_machine_id"; } || [[ $(control resume) != open ]]; then
    echo "Fila não liberada. Confira a saúde e o README do atualizador." >&7
    exit 5
  fi
  rm "$state/pending"
  exit "$code"
}
echo "$version" >"$state/pending"
trap finish EXIT
trap 'exit 1' INT TERM
[[ $(control pause) == paused ]] || fail "Não foi possível bloquear a fila."
deadline=$((SECONDS + 900))
while :; do
  remaining=$((deadline - SECONDS))
  (( remaining > 0 )) || fail "Ainda ocupado após 15 minutos. Nada trocado."
  status=$(control idle "$((remaining < 5 ? remaining : 5))") || fail "Sem resposta da fila."
  (( SECONDS < deadline )) || fail "Ainda ocupado após 15 minutos. Nada trocado."
  [[ $status != idle ]] || break
  [[ $status == busy ]] || fail "Ociosidade desconhecida."
  remaining=$((deadline - SECONDS))
  if (( remaining > 0 )); then sleep "$((remaining < 5 ? remaining : 5))"; fi
done
bash "$deploy/backup/backup.sh" >/dev/null || fail "Backup falhou. Nada trocado."
sed -e "s|^BOTS_SERVER_IMAGE=.*|BOTS_SERVER_IMAGE=$server|" \
    -e "s|^RUNNER_IMAGE=.*|RUNNER_IMAGE=$runner|" \
    -e "s|^BOTS_MACHINE_IMAGE=.*|BOTS_MACHINE_IMAGE=$machine|" \
    -e "s|^DISRUPTIVE_VERSION=.*|DISRUPTIVE_VERSION=$version|" "$state/previous" >"$state/next"
sed "s|^LAUNCHER_RUNNER_IMAGE=.*|LAUNCHER_RUNNER_IMAGE=$runner|" "$state/previous-launcher" >"$state/next-launcher"
swapping=1
replace "$state/next" "$envfile" && replace "$state/next-launcher" "$launcher" &&
  replace_bin "$state/next-launcher-bin" "$launcher_bin" || fail "Falha ao trocar a configuração. Revertendo."
activate "$new_id" "$new_machine_id" || fail "Falha na troca ou no prazo de saúde. Revertendo."
record "$version" "$new_id" "$new_runner_id" "$new_machine_id"
