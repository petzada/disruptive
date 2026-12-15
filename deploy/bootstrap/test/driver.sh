#!/usr/bin/env bash
# Roda o bootstrap como o install.sh, num subshell, com os stubs à frente no PATH (bootstrap.test.ts).
# Converte caminhos do Windows para o Git Bash.
# Uso: bash driver.sh STUBS BOOTSTRAP DIST MODO
set -u
conv() { if command -v cygpath >/dev/null 2>&1; then cygpath -u "$1"; else printf '%s' "$1"; fi; }
stubs=$(conv "$1"); script=$(conv "$2"); dist=$(conv "$3"); mode=$4
for v in STUB_STATE DISRUPTIVE_HOST_ROOT DISRUPTIVE_TTY_IN DISRUPTIVE_TTY_OUT DISRUPTIVE_INGRESS_SCRIPT DISRUPTIVE_OWNER_INPUT_FILE TMPDIR REAL_PYTHON3; do
  if [ -n "${!v:-}" ]; then export "$v=$(conv "${!v}")"; fi
done
PATH="$stubs:$PATH"; export PATH
. "$script"
(bootstrap_main "$mode" "$dist")
