#!/usr/bin/env bash
# Exercita o ramo do host sem executar Docker, criar grupos ou tocar no systemd.
set -euo pipefail
source ../bootstrap/bootstrap.sh
ROOT=""
DEPLOY_DIR=$(mktemp -d)
trap 'rm -rf -- "$DEPLOY_DIR"' EXIT
mkdir "$DEPLOY_DIR/vault"
docker() {
  echo "$1" >>"$DEPLOY_DIR/calls"
  case "$1" in
    image)
      [[ "$1 $2" == "image inspect" ]] || exit 1
      [[ "$3" =~ ^oven/bun:1\.4\.5-slim@sha256:[0-9a-f]{64}$ ]] || exit 1
      printf '%s' "$3" >"$DEPLOY_DIR/image"
      [[ -f "$DEPLOY_DIR/pulled" ]]
      ;;
    pull)
      [[ "$*" == "pull --quiet $(cat "$DEPLOY_DIR/image")" ]] || exit 1
      touch "$DEPLOY_DIR/pulled"
      ;;
    run)
      [[ "$*" == "run --pull=never --rm --network none --entrypoint /bin/cat $(cat "$DEPLOY_DIR/image") /usr/local/bin/bun" ]] || exit 1
      [[ -f "$DEPLOY_DIR/pulled" ]] || exit 1
      printf '#!/usr/bin/env bash\necho 1.4.5\n'
      ;;
    *) exit 1 ;;
  esac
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
[[ "$(cat "$DEPLOY_DIR/calls")" == $'image\npull\nrun' ]]
cd "$DEPLOY_DIR/vault"
sha256sum --check bun.sha256

# Um executável adulterado que reproduz a versão nunca deve ser executado.
printf '#!/usr/bin/env bash\ntouch "%s/executed"\necho 1.4.5\n' "$DEPLOY_DIR" >bun
bs_vault
[[ ! -e "$DEPLOY_DIR/executed" ]]
sha256sum --check bun.sha256
# O mesmo binário com outra origem ou sem o registro também exige nova extração.
sed -i '2c# outra imagem' bun.sha256
bs_vault
rm bun.sha256
bs_vault
sha256sum --check bun.sha256
[[ "$(cat "$DEPLOY_DIR/calls")" == $'image\npull\nrun\nimage\nrun\nimage\nrun\nimage\nrun' ]]
