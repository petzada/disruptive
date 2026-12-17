#!/usr/bin/env bash
# A revisão humana decide se os acréscimos são retrocompatíveis.
set -euo pipefail
export LC_ALL=C
# Aprovação v2 (issue #344): três imagens, sempre nesta ordem.
base=$1
server=$2
runner=$3
machine=${4:-}
[[ $server =~ ^sha256:[a-f0-9]{64}$ && $runner =~ ^sha256:[a-f0-9]{64}$ && $machine =~ ^sha256:[a-f0-9]{64}$ ]] ||
  exit 2
git merge-base --is-ancestor "$base" HEAD
directory=apps/bots-server/src/db/migrations
history=$(git ls-tree --name-only "$base:$directory")
current=$(git ls-tree --name-only "HEAD:$directory")
[[ -n $history && ( $current == "$history" || $current == "$history"$'\n'* ) ]] || exit 1
printf 'ghcr.io/petzada/disruptive-bots-server@%s\nghcr.io/petzada/disruptive-runner@%s\nghcr.io/petzada/disruptive-bots-machine@%s\n' \
  "$server" "$runner" "$machine"
while IFS= read -r file; do
  [[ $file =~ ^[0-9]{4}(_[a-z0-9]+)+\.sql$ ]] || exit 1
  if grep -Fxq "$file" <<<"$history"; then
    git diff --quiet "$base" HEAD -- "$directory/$file"
  else
    digest=$(git show "HEAD:$directory/$file" | sha256sum)
    printf 'additive %.64s  %s\n' "$digest" "$file"
  fi
done <<<"$current"
