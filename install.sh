#!/usr/bin/env bash
# Instalador do disruptive na VPS (Ubuntu 24.04). Spec: docs/specs/m2/01-instalador.md
#
#   sudo bash install.sh --check       verifica o host e mostra o plano, sem escrever nada
#   sudo bash install.sh --host-only   prepara só o host (firewall, Docker com Compose v2, Tailscale)
#
# Por enquanto só a etapa de host existe; compose, ingresso e conta entram nas próximas entregas.
# Tudo fica dentro de main, chamada na última linha: um download cortado não roda nada.

main() {
  set -Eeuo pipefail
  local here
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  if [ ! -f "$here/deploy/host/host.sh" ]; then
    printf 'Não achei deploy/host/host.sh ao lado deste install.sh.\n' >&2
    printf 'Rode a partir de uma cópia completa do repositório.\n' >&2
    return 1
  fi
  # shellcheck source=deploy/host/host.sh
  . "$here/deploy/host/host.sh"
  host_main "$@"
}

main "$@"
