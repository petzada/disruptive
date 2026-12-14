#!/bin/sh
# Smoke da imagem do runner (spec M2-03): confere o usuário e os binários sem abrir o navegador, sem login e sem
# chamada paga. Rodar sem rede: docker run --rm --network none <imagem> /opt/disruptive-runner/smoke.sh
#
# Cada CLI precisa sair com status 0 e responder só uma linha com a versão esperada: aviso, erro ou outra versão
# reprovam. Em erro, a saída da CLI não é impressa.
set -eu

fail() {
  echo "smoke: FALHOU: $*" >&2
  exit 1
}

# version_line <nome> <comando...>: roda o comando e deixa em $out a única linha que ele escreveu.
version_line() {
  name="$1"
  shift
  command -v "$1" >/dev/null 2>&1 || fail "$name não está no PATH"
  out="$(timeout 30 "$@" 2>&1)" && status=0 || status=$?
  [ "$status" -eq 0 ] || fail "$name --version saiu com status $status"
  lines="$(printf '%s\n' "$out" | wc -l | tr -d ' ')"
  [ "$lines" -eq 1 ] || fail "$name escreveu $lines linhas em vez de só a versão"
  case "$out" in
    *[Ww]arn* | *[Ee]rror* | *[Ii]nsecure*) fail "$name avisou ou errou ao mostrar a versão" ;;
  esac
}

# expect_version <nome> <versão exata> <comando...>
expect_version() {
  name="$1"
  expected="$2"
  shift 2
  version_line "$name" "$@"
  case " $out " in
    *[!0-9.]"$expected"[!0-9.]*) ;;
    *) fail "$name não está na versão $expected" ;;
  esac
  echo "smoke: $name $expected"
}

# expect_series <nome> <maior.menor> <comando...>: a primeira versão X.Y.Z da linha precisa ser da série dada.
# Mostra a versão numérica validada (o patch fica livre, por causa das atualizações de segurança da distribuição).
expect_series() {
  series="$2"
  name="$1"
  shift 2
  version_line "$name" "$@"
  found="$(printf '%s\n' "$out" | sed -n 's/^[^0-9]*\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*$/\1/p')"
  [ -n "$found" ] || fail "$name não informou uma versão numérica"
  case "$found" in
    "$series".*) ;;
    *) fail "$name não está na série $series" ;;
  esac
  echo "smoke: $name $found"
}

# check_mode <caminho> <modo dono grupo>
check_mode() {
  [ -e "$1" ] || fail "$1 ausente ou inacessível"
  got="$(stat -c '%a %U %G' "$1")" || fail "stat falhou em $1"
  [ "$got" = "$2" ] || fail "$1 está com '$got', esperado '$2'"
}

# check_libs <executável>: todas as bibliotecas resolvidas, sem executar o programa.
check_libs() {
  [ -x "$1" ] || fail "$1 ausente ou não executável"
  libs="$(ldd "$1" 2>/dev/null)" && status=0 || status=$?
  [ "$status" -eq 0 ] || fail "ldd saiu com status $status"
  missing="$(printf '%s\n' "$libs" | grep -c 'not found' || true)"
  [ "$missing" -eq 0 ] || fail "faltam $missing bibliotecas"
}

[ "${SMOKE_FUNCTIONS_ONLY:-}" = "1" ] && return 0

# Usuário: nunca root, sempre bot, com /home/bot gravável.
[ "$(id -u)" != "0" ] || fail "roda como root"
[ "$(id -un)" = "bot" ] || fail "usuário não é bot"
[ "${HOME:-}" = "/home/bot" ] || fail "HOME não é /home/bot"
[ -d /home/bot ] && [ -w /home/bot ] || fail "/home/bot não é gravável"
if command -v sudo >/dev/null 2>&1; then fail "sudo presente na imagem"; fi
echo "smoke: usuário $(id -un) ($(id -u)), HOME $HOME"

# Configuração do Gemini CLI: só root escreve, senão a CLI ignora o arquivo (e a telemetria desligada junto).
check_mode /etc/gemini-cli "755 root root"
check_mode /etc/gemini-cli/settings.json "644 root root"
[ -r /etc/gemini-cli/settings.json ] || fail "o bot não lê /etc/gemini-cli/settings.json"
[ "${GEMINI_CLI_SYSTEM_SETTINGS_PATH:-}" = "/etc/gemini-cli/settings.json" ] || fail "GEMINI_CLI_SYSTEM_SETTINGS_PATH errado"
[ "${GEMINI_TELEMETRY_ENABLED:-}" = "false" ] || fail "GEMINI_TELEMETRY_ENABLED não é false"

# Binários e versões fixadas no Dockerfile.
expect_version bun "$DISRUPTIVE_EXPECT_BUN" bun --version
expect_series git "$DISRUPTIVE_EXPECT_GIT_SERIES" git --version
expect_version claude "$DISRUPTIVE_EXPECT_CLAUDE_CODE" claude --version
expect_version gemini "$DISRUPTIVE_EXPECT_GEMINI_CLI" gemini --version
expect_version agent-browser "$DISRUPTIVE_EXPECT_AGENT_BROWSER" agent-browser --version

# Chromium: existe, é executável e tem todas as bibliotecas. Não é iniciado.
chrome="${AGENT_BROWSER_EXECUTABLE_PATH:-}"
[ -n "$chrome" ] || fail "AGENT_BROWSER_EXECUTABLE_PATH vazio"
check_libs "$chrome"
echo "smoke: chromium ok"

# O runner empacotado, só leitura para o bot.
[ -r /opt/disruptive-runner/main.js ] || fail "runner ausente"
if [ -w /opt/disruptive-runner/main.js ]; then fail "runner gravável pelo bot"; fi

echo "smoke: ok"
