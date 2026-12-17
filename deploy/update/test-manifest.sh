#!/usr/bin/env bash
set -euo pipefail
script=$PWD/manifest.sh
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
cd "$root"
git init -q
git config user.name Test
git config user.email test@example.invalid
git config commit.gpgSign false
git config core.autocrlf false
dir=apps/bots-server/src/db/migrations
mkdir -p "$dir"
echo base >"$dir/0001_base.sql"
git add .
git commit -qm base
base=$(git rev-parse HEAD)
hash=$(printf '%064d' 1)
generate() { bash "$script" "$base" "sha256:$hash" "sha256:$hash" "sha256:$hash"; }
printf 'ghcr.io/petzada/disruptive-bots-server@sha256:%s\nghcr.io/petzada/disruptive-runner@sha256:%s\nghcr.io/petzada/disruptive-bots-machine@sha256:%s\n' \
  "$hash" "$hash" "$hash" >expected
generate | cmp expected -
echo new >"$dir/0002_new.sql"
git add "$dir"
git commit -qm new
printf 'additive %.64s  0002_new.sql\n' "$(cd "$dir" && sha256sum 0002_new.sql)" >>expected
generate | cmp expected -
if bash "$script" "$base" latest "sha256:$hash" "sha256:$hash"; then exit 1; fi
# Sem o digest da entrada de máquina (formato anterior à #344), ou com ele inválido: recusado.
if bash "$script" "$base" "sha256:$hash" "sha256:$hash"; then exit 1; fi
if bash "$script" "$base" "sha256:$hash" "sha256:$hash" latest; then exit 1; fi
for scenario in edit delete insert; do
  case $scenario in
    edit) echo changed >"$dir/0001_base.sql" ;;
    delete) rm "$dir/0001_base.sql" ;;
    insert) echo base >"$dir/0001_base.sql"; echo new >"$dir/0000_new.sql" ;;
  esac
  git add "$dir"
  git commit -qm "$scenario"
  if generate >/dev/null; then exit 1; fi
done
