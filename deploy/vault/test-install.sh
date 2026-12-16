#!/usr/bin/env bash
# Exercita o ramo do host sem executar Docker, criar grupos ou tocar no systemd.
set -euo pipefail
source ../bootstrap/bootstrap.sh
ROOT=""
DEPLOY_DIR=$(mktemp -d)
trap 'rm -rf -- "$DEPLOY_DIR"' EXIT
mkdir "$DEPLOY_DIR/vault"
docker() {
  [[ "$*" == "run --rm --network none --entrypoint /bin/cat oven/bun:1.4.5-slim /usr/local/bin/bun" ]] || exit 1
  echo run >>"$DEPLOY_DIR/calls"
  printf '#!/usr/bin/env bash\necho 1.4.5\n'
}
groupadd() {
  [[ "$*" == "--system disruptive-vault" ]]
  echo disruptive-vault:x:991: >"$DEPLOY_DIR/group"
}
getent() {
  [[ "$*" == "group disruptive-vault" ]] || exit 1
  [[ -f "$DEPLOY_DIR/group" ]] && cat "$DEPLOY_DIR/group"
}
bs_vault
[[ "$BS_VAULT_GID" == 991 ]]
bs_vault
[[ "$(cat "$DEPLOY_DIR/calls")" == run ]]
