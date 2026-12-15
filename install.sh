#!/usr/bin/env bash
# Instalador do disruptive na VPS (Ubuntu 24.04). Spec: docs/specs/m2/01-instalador.md
#
#   sudo bash install.sh               instala tudo: host, chave mestra, compose, conta do dono e ingresso
#   sudo bash install.sh --check       verifica o host e o bootstrap e mostra o plano, sem escrever nada
#   sudo bash install.sh --host-only   prepara só o host (firewall, Docker com Compose v2, Tailscale)
#
# Saída: 0 pronto; 1 erro (nada sobrescrito); 2 uso; 3 falta ação do dono (cópia offline da chave,
# conta, autorização da tailnet ou Funnel). Rodar de novo retoma de onde parou.
# Tudo fica dentro de main, chamada na última linha: um download cortado não roda nada.

install_usage() {
  cat <<'EOF'
Uso: sudo bash install.sh [opções]

  (sem opção)   Instala tudo: host, chave mestra, compose, conta do dono e ingresso.
  --check       Verifica tudo e mostra o plano. Não escreve nada.
  --host-only   Prepara só o host: firewall, Docker com Compose v2 e Tailscale.
  -h, --help    Mostra esta ajuda.

Requer Ubuntu 24.04 (x86_64 ou aarch64), root (sudo) e um terminal interativo (ssh -t) para
a cópia offline da chave mestra, a conta do dono e a auth key da Tailscale. Repetir é seguro.
EOF
}

main() {
  { set +x; } 2>/dev/null
  set -Eeuo pipefail
  local here arg check=0 host_only=0 code=0
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

  for arg in "$@"; do
    case $arg in
      --check) check=1 ;;
      --host-only) host_only=1 ;;
      -h | --help)
        install_usage
        return 0
        ;;
      *)
        printf 'Opção desconhecida: %s\n' "$arg" >&2
        install_usage >&2
        return 2
        ;;
    esac
  done

  local part
  for part in deploy/host/host.sh deploy/bootstrap/bootstrap.sh; do
    if [ ! -f "$here/$part" ]; then
      printf 'Não achei %s ao lado deste install.sh.\n' "$part" >&2
      printf 'Rode a partir de uma cópia completa do repositório.\n' >&2
      return 1
    fi
  done
  # shellcheck source=deploy/host/host.sh
  . "$here/deploy/host/host.sh"
  # shellcheck source=deploy/bootstrap/bootstrap.sh
  . "$here/deploy/bootstrap/bootstrap.sh"

  # Cada etapa roda num subshell próprio, com as suas armadilhas e o seu set -e.
  local host_args=()
  if [ "$check" = 1 ]; then host_args+=(--check); fi
  # A etapa de host sempre roda como "só host": o resto é do bootstrap.
  host_args+=(--host-only)
  set +e
  (host_main "${host_args[@]}")
  code=$?
  set -e
  if [ "$code" != 0 ] || [ "$host_only" = 1 ]; then return "$code"; fi

  set +e
  if [ "$check" = 1 ]; then
    (bootstrap_main check "$here")
  else
    (bootstrap_main apply "$here")
  fi
  code=$?
  set -e
  return "$code"
}

main "$@"
