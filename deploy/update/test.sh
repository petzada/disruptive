#!/usr/bin/env bash
set -euo pipefail
umask 077
base=$(mktemp -d)
trap 'rm -rf -- "$base"' EXIT
hash=$(printf '%064d' 1)
target="ghcr.io/petzada/disruptive-bots-server@sha256:$hash"
target_runner="ghcr.io/petzada/disruptive-runner@sha256:$hash"
target_machine="ghcr.io/petzada/disruptive-bots-machine@sha256:$hash"

flock() { [[ $scenario != locked && $* == "-n 8" ]]; }
stat() { echo "$EUID:600:1"; }
sleep() { [[ $1 == 5 ]]; SECONDS=$((SECONDS + 900)); }
systemctl() {
  echo "systemctl $*" >>"$root/events"
  # launcherDown: o launcher novo não fica ativo; o antigo, sim.
  [[ $scenario != launcherDown || $1 != is-active || $(cat "$bin") == launcher-old ]]
}
timeout() {
  echo "prazo $1 ${*: -1}" >>"$root/events"
  shift
  "$@"
}
docker() {
  echo "$*" >>"$root/events"
  echo segredo-sintetico >&2
  case "$*" in
    image*) echo "${!#}" ;;
    pull*) echo segredo-sintetico ;;
    run*" /bin/cat "*)
      # Binário do launcher, extraído da imagem aprovada da entrada de máquina.
      [[ $scenario == noLauncherBin ]] || echo "launcher $(printf '%s' "$*" | grep -o 'ghcr[^ ]*machine@sha256:[a-f0-9]*')" ;;
    run*)
      echo "$hash  0001_base.sql"
      if [[ $* == *"$target"* && $scenario == migration* ]]; then echo "$hash  0002_new.sql"; fi ;;
    *" ps -q bots-machine") echo machine-container ;;
    *" ps -q "*) echo container ;;
    "inspect "*" machine-container")
      echo "$(cat "$root/live-machine") healthy" ;;
    inspect*)
      if [[ $scenario == lost && -f $root/dumped ]]; then echo "old unhealthy"; return; fi
      echo "$(cat "$root/live") healthy" ;;
    *" exec -T bots-server "*)
      case "${!#}" in
        pause) touch "$root/paused"; echo paused ;;
        status) if [[ -f $root/paused ]]; then echo paused; else echo open; fi ;;
        idle) if [[ $scenario == busy ]]; then echo busy; else echo idle; fi ;;
        resume) rm "$root/paused"; echo open ;;
      esac ;;
    *"-p disruptive-egress "*" up -d --pull never --wait --wait-timeout 120 egress-proxy")
      [[ ! -f $root/paused && $scenario != egressSick ]] || return 1 ;;
    *"-p disruptive-egress "*" up -d --no-deps --pull never --wait --wait-timeout 120 bots-machine")
      [[ -f $root/paused && -f $root/dumped ]] || return 9
      sed -n 's/^BOTS_MACHINE_IMAGE=//p' "$conf/compose.env" >"$root/live-machine"
      [[ $scenario != machineSick || $(cat "$root/live-machine") == machine ]] || return 124 ;;
    *" up -d --no-deps --pull never --wait --wait-timeout 120 bots-server ingress-gate")
      [[ -f $root/paused && -f $root/dumped ]] || return 9
      sed -n 's/^BOTS_SERVER_IMAGE=//p' "$conf/compose.env" >"$root/live"
      [[ $scenario != broken && ( $scenario != sick || $(cat "$root/live") == old ) ]] || return 124 ;;
    *) return 9 ;;
  esac
}

run_case() {
  local scenario=$1 expected=$2 code=0
  echo "Cenário $scenario"
  root="$base/$scenario"
  export DISRUPTIVE_HOST_ROOT="$root"
  conf="$root/etc/disruptive"
  state="$root/var/lib/disruptive-update"
  bin="$root/usr/local/lib/disruptive/disruptive-launcher"
  mkdir -p "$conf/approved" "$root/opt/disruptive/backup" "$root/opt/disruptive/launcher" "${bin%/*}"
  printf 'DISRUPTIVE_VERSION=v1\nBOTS_SERVER_IMAGE=old\nRUNNER_IMAGE=runner\nEGRESS_PROXY_IMAGE=egress\nBOTS_MACHINE_IMAGE=machine\nLAUNCHER_SOCKET_GID=990\n' >"$conf/compose.env"
  mkdir -p "$root/opt/disruptive/egress"
  echo 'services: {}' >"$root/opt/disruptive/egress/compose.egress.yaml"
  echo 'services: {}' >"$root/opt/disruptive/launcher/compose.launcher.yaml"
  echo launcher-old >"$bin"
  printf 'LAUNCHER_RUNNER_IMAGE=runner\nLAUNCHER_SOCKET_GID=990\n' >"$conf/launcher.env"
  case $scenario in
    noEgress) rm "$root/opt/disruptive/egress/compose.egress.yaml" ;;
    oldEnv) sed -i '/^EGRESS_PROXY_IMAGE=/d' "$conf/compose.env" ;;
    noLauncher) rm "$conf/launcher.env" "$bin" ;;
    noMachine) sed -i '/^BOTS_MACHINE_IMAGE=/d' "$conf/compose.env" ;;
  esac
  echo old >"$root/live"
  echo machine >"$root/live-machine"
  printf '%s\n' "$target" "$target_runner" "$target_machine" >"$conf/approved/v2"
  case $scenario in
    unapproved) rm "$conf/approved/v2" ;;
    tag) echo "latest" >"$conf/approved/v2" ;;
    # Formato anterior à #344 (só servidor e runner): recusado antes de qualquer efeito.
    twoLines) printf '%s\n' "$target" "$target_runner" >"$conf/approved/v2" ;;
    migrationApproved) echo "additive $hash  0002_new.sql" >>"$conf/approved/v2" ;;
  esac
  echo 'touch "$DISRUPTIVE_HOST_ROOT/dumped"' >"$root/opt/disruptive/backup/backup.sh"
  if [[ $scenario == dump || $scenario == lost ]]; then echo "exit 1" >>"$root/opt/disruptive/backup/backup.sh"; fi
  set +e
  (trap - EXIT; source update.sh v2) >"$root/output" 2>&1
  code=$?
  set -e
  if [[ $code != "$expected" ]]; then cat "$root/output"; exit 1; fi
  if grep -q segredo-sintetico "$root/output"; then exit 1; fi
  case $scenario in
    locked|tag|unapproved|twoLines|noEgress|oldEnv|noLauncher|noMachine) [[ ! -f $root/events ]]; return ;;
    egressSick)
      [[ ! -f $root/dumped && ! -f $root/paused && ! -f $state/pending ]]
      ! grep -q 'bots-server' "$root/events" || exit 1
      return ;;
    migration|noLauncherBin)
      [[ ! -f $root/dumped && ! -f $root/paused ]]
      [[ $(cat "$bin") == launcher-old ]]
      return ;;
    broken|lost)
      [[ -f $state/pending && -f $root/paused ]]
      ! grep -q ' resume$' "$root/events" || exit 1
      return ;;
    busy|dump)
      ! grep -q ' up -d .*bots-server' "$root/events" || exit 1
      if [[ $scenario == busy ]]; then [[ ! -f $root/dumped ]]; fi ;;
    sick) [[ $(grep -c 'prazo 120 ingress-gate' "$root/events") == 2 ]] ;;
    machineSick|launcherDown)
      # A reversão sobe de novo o launcher, o servidor e a entrada antigos. Com o launcher novo parado, a troca para
      # antes do servidor e da entrada.
      [[ $(grep -c 'prazo 120 bots-machine' "$root/events") == "$([[ $scenario == machineSick ]] && echo 2 || echo 1)" ]]
      [[ $(grep -c '^systemctl restart disruptive-launcher$' "$root/events") == 2 ]]
      [[ $(cat "$root/live-machine") == machine && $(cat "$root/live") == old ]] ;;
  esac
  [[ ! -f $root/paused && ! -f $state/pending ]]
  # O proxy de saída sobe antes da pausa e da troca do bots-server.
  [[ $(grep -n 'egress-proxy$' "$root/events" | head -1 | cut -d: -f1) -lt \
     $(grep -n ' exec -T bots-server .* pause$' "$root/events" | head -1 | cut -d: -f1) ]]
  if [[ $code == 0 ]]; then
    [[ $(cat "$state/active") == "$(printf '%s\n' v2 "$target" "$target_runner" "$target_machine")" ]]
    grep -Fxq "LAUNCHER_RUNNER_IMAGE=$target_runner" "$conf/launcher.env"
    grep -Fxq "BOTS_MACHINE_IMAGE=$target_machine" "$conf/compose.env"
    grep -Fxq "LAUNCHER_SOCKET_GID=990" "$conf/compose.env"
    [[ $(cat "$bin") == "launcher $target_machine" ]]
    # Ordem da troca: launcher, depois servidor e gate, por fim a entrada de máquina.
    local restart server machine
    restart=$(grep -n '^systemctl restart disruptive-launcher$' "$root/events" | head -1 | cut -d: -f1)
    server=$(grep -n ' up -d --no-deps .* bots-server ingress-gate$' "$root/events" | head -1 | cut -d: -f1)
    machine=$(grep -n ' up -d --no-deps .* bots-machine$' "$root/events" | head -1 | cut -d: -f1)
    [[ $restart -lt $server && $server -lt $machine ]]
    # A extração do launcher usa a imagem aprovada, sem rede e sem baixar nada.
    grep -q "^run --rm --pull never --network none .* --entrypoint /bin/cat $target_machine " "$root/events"
  else
    [[ $(cat "$state/active") == "$(printf '%s\n' v1 old runner machine)" ]]
    cmp "$state/previous" "$conf/compose.env"
    cmp "$state/previous-launcher" "$conf/launcher.env"
    cmp "$state/previous-launcher-bin" "$bin"
    [[ $(cat "$bin") == launcher-old ]]
  fi
}
run_case success 0
run_case locked 3
run_case busy 1
run_case dump 1
run_case sick 1
run_case broken 4
run_case lost 5
run_case tag 1
run_case unapproved 1
run_case twoLines 1
run_case migration 1
run_case migrationApproved 0
run_case noEgress 1
run_case oldEnv 1
run_case noLauncher 1
run_case noMachine 1
run_case noLauncherBin 1
run_case egressSick 1
run_case machineSick 1
run_case launcherDown 1
