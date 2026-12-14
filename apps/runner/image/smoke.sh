#!/bin/sh
# Smoke da imagem do runner (spec M2-03): confere o usuário e os binários sem abrir o navegador, sem login e sem
# chamada paga. Rodar sem rede: docker run --rm --network none <imagem> /opt/disruptive-runner/smoke.sh
set -eu

fail() {
  echo "smoke: FALHOU: $*" >&2
  exit 1
}

version() {
  name="$1"
  shift
  command -v "$name" >/dev/null 2>&1 || fail "$name não está no PATH"
  out="$(timeout 30 "$@" 2>&1 | head -n 1)" || fail "$name não respondeu à versão"
  [ -n "$out" ] || fail "$name não informou a versão"
  echo "smoke: $name $out"
}

# Usuário: nunca root, sempre bot, com /home/bot gravável.
[ "$(id -u)" != "0" ] || fail "roda como root"
[ "$(id -un)" = "bot" ] || fail "usuário não é bot ($(id -un))"
[ "${HOME:-}" = "/home/bot" ] || fail "HOME não é /home/bot"
[ -d /home/bot ] && [ -w /home/bot ] || fail "/home/bot não é gravável"
if command -v sudo >/dev/null 2>&1; then fail "sudo presente na imagem"; fi
echo "smoke: usuário $(id -un) ($(id -u)), HOME $HOME"

# Binários e versões.
version bun bun --version
version git git --version
version claude claude --version
version gemini gemini --version
version agent-browser agent-browser --version

# Chromium: existe, é executável e tem todas as bibliotecas. Não é iniciado.
chrome="${AGENT_BROWSER_EXECUTABLE_PATH:-}"
[ -n "$chrome" ] || fail "AGENT_BROWSER_EXECUTABLE_PATH vazio"
[ -x "$chrome" ] || fail "Chromium ausente em $chrome"
if ldd "$chrome" 2>&1 | grep -q "not found"; then fail "Chromium sem bibliotecas: $(ldd "$chrome" | grep 'not found' | head -n 3)"; fi
echo "smoke: chromium $(readlink -f "$chrome")"

# O runner empacotado.
[ -r /opt/disruptive-runner/main.js ] || fail "runner ausente"
if [ -w /opt/disruptive-runner/main.js ]; then fail "runner gravável pelo bot"; fi

echo "smoke: ok"
