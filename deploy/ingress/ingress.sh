#!/usr/bin/env bash
# Etapa de ingresso da VPS (spec M2-01, "Separar Serve e Funnel"). Chamada pelo install.sh (#156)
# ou à mão: sudo bash deploy/ingress/ingress.sh [--check]
#
# - Serve HTTPS privado (só tailnet) na porta 443 para a aplicação em http://127.0.0.1:3000.
# - Funnel (público) só na porta 8443, para o destino próprio em http://127.0.0.1:3100 (gate.ts),
#   que recusa tudo até haver receptores de webhook. O destino é reconhecido por um cabeçalho próprio.
# - A auth key é lida do terminal sem eco e entregue ao tailscale por arquivo temporário 0600,
#   nunca por argumento. Nó já vinculado é reaproveitado sem pedir chave.
# - Não mexe em SSH, firewall nem na interface pública. Sem autorização da tailnet, sai com 3 e diz
#   como retomar; a aplicação continua só em 127.0.0.1.
#
# Saída: 0 pronto, 1 erro ou configuração incompatível, 2 uso, 3 tailnet sem autorização,
# 4 Serve pronto e Funnel pendente (política da tailnet ou destino local ausente ou inseguro).
set -euo pipefail
umask 077

readonly APP_TARGET="http://127.0.0.1:3000"
readonly SERVE_PORT="443"
readonly GATE_TARGET="http://127.0.0.1:3100"
readonly FUNNEL_PORT="8443"
readonly GATE_HEADER="x-disruptive-ingress"
readonly GATE_HEADER_VALUE="gate"
readonly CMD_TIMEOUT="${INGRESS_CMD_TIMEOUT:-90}"
readonly TTY_PATH="${INGRESS_TTY:-/dev/tty}"
readonly RUNTIME_DIR="${INGRESS_RUNTIME_DIR:-/run}"

readonly EXIT_ERROR=1
readonly EXIT_USAGE=2
readonly EXIT_AUTH_PENDING=3
readonly EXIT_FUNNEL_PENDING=4

KEY_DIR=""

log() { printf '[ingresso] %s\n' "$*" >&2; }
die() {
  local code="$1"
  shift
  log "$*"
  exit "$code"
}

cleanup() {
  if [[ -n "$KEY_DIR" && -d "$KEY_DIR" ]]; then
    rm -f -- "$KEY_DIR/authkey"
    rmdir -- "$KEY_DIR" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

usage() {
  cat >&2 <<'EOF'
Uso: sudo bash deploy/ingress/ingress.sh [--check]

  (sem opção)  vincula o nó à tailnet se preciso, configura o Serve privado e o Funnel de webhooks
  --check      só verifica, sem escrever nada

A auth key é pedida no terminal, sem eco. Nunca a passe como argumento ou variável de ambiente.
EOF
}

# --- utilidades -------------------------------------------------------------------------------------

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "$EXIT_ERROR" "falta o comando '$1'. $2"
}

# Executa com limite de tempo: `tailscale serve/funnel` pode esperar aprovação no navegador.
# A folga deixa o `--timeout` do próprio `tailscale up` vencer primeiro.
bounded() {
  timeout --foreground "$((CMD_TIMEOUT + 15))" "$@"
}

# Lê o JSON do tailscale e imprime só classificações, nunca destinos ou caminhos brutos, que podem
# conter tokens. O formato do `--json` pode mudar: estrutura inesperada sai com erro e nada é escrito.
#   state            -> BackendState
#   serve APP GATE   -> "port <n> <https|other> <app|gate|other|none>" e "funnel <n>" e "extra <chave>"
json_query() {
  python3 -I -c '
import json, re, sys

def fail():
    sys.exit(3)

try:
    data = json.load(sys.stdin)
except Exception:
    fail()
if not isinstance(data, dict):
    fail()
mode = sys.argv[1]
if mode == "state":
    state = data.get("BackendState")
    if not isinstance(state, str) or not re.fullmatch(r"[A-Za-z]{1,32}", state):
        fail()
    print(state)
    sys.exit(0)
if mode != "serve":
    fail()
app, gate = sys.argv[2], sys.argv[3]

def port_of(text):
    port = text.rsplit(":", 1)[-1]
    if not re.fullmatch(r"[0-9]{1,5}", port):
        fail()
    return port

def obj(value):
    if value is None:
        return {}
    if not isinstance(value, dict):
        fail()
    return value

tcp = obj(data.get("TCP"))
web = obj(data.get("Web"))
allow = obj(data.get("AllowFunnel"))
ports = {}
for port, entry in tcp.items():
    entry = obj(entry)
    https = entry.get("HTTPS") is True and not entry.get("TCPForward") and not entry.get("TerminateTLS")
    ports.setdefault(port_of(port), {"tcp": "other", "web": []})["tcp"] = "https" if https else "other"
for hostport, entry in web.items():
    handlers = obj(obj(entry).get("Handlers"))
    slot = ports.setdefault(port_of(hostport), {"tcp": "absent", "web": []})
    for path, handler in handlers.items():
        if not isinstance(path, str):
            fail()
        handler = obj(handler)
        others = [k for k, v in handler.items() if k != "Proxy" and v]
        proxy = handler.get("Proxy")
        if path == "/" and not others and proxy == app:
            slot["web"].append("app")
        elif path == "/" and not others and proxy == gate:
            slot["web"].append("gate")
        else:
            slot["web"].append("other")
for port, slot in sorted(ports.items()):
    kinds = slot["web"]
    kind = kinds[0] if len(kinds) == 1 else ("none" if not kinds else "other")
    print("port", port, slot["tcp"], kind)
for hostport, allowed in allow.items():
    if not isinstance(allowed, bool):
        fail()
    if allowed:
        print("funnel", port_of(hostport))
for key, value in sorted(data.items()):
    if key in ("TCP", "Web", "AllowFunnel") or not value:
        continue
    print("extra", key if re.fullmatch(r"[A-Za-z]{1,32}", key) else "?")
' "$@"
}

backend_state() {
  local json state
  # Sem login o status pode sair com erro e ainda trazer o JSON; sem daemon, não traz nada.
  json="$(bounded tailscale status --json 2>/dev/null || true)"
  if [[ -z "$json" ]]; then
    printf 'unreachable\n'
    return 0
  fi
  if ! state="$(printf '%s' "$json" | json_query state)"; then
    printf 'malformed\n'
    return 0
  fi
  printf '%s\n' "$state"
}

# Fatos classificados do Serve. Retorna 1 se o status não puder ser lido ou estiver malformado.
# Os chamadores sempre testam o retorno explicitamente, pois `set -e` não vale dentro de `||`.
serve_facts() {
  local json facts
  json="$(bounded tailscale serve status --json 2>/dev/null)" || return 1
  # Sem nada configurado, versões antigas imprimem texto em vez de JSON vazio.
  if [[ -z "$json" || "$json" == "No serve config"* ]]; then json="{}"; fi
  facts="$(printf '%s' "$json" | json_query serve "$APP_TARGET" "$GATE_TARGET")" || return 1
  printf '%s\n' "$facts"
  return 0
}

read_facts() {
  local facts
  if ! facts="$(serve_facts)"; then
    die "$EXIT_ERROR" "não consegui ler 'tailscale serve status --json' ou o formato é desconhecido. Nada foi alterado."
  fi
  printf '%s\n' "$facts"
}

# Portas públicas que não são a do destino de webhooks.
foreign_funnels() {
  awk -v p="$FUNNEL_PORT" '$1 == "funnel" && $2 != p { print $2 }' <<<"$1"
}

extra_keys() {
  awk '$1 == "extra" { print $2 }' <<<"$1"
}

# Classifica uma porta: absent, ours, ours-public, conflict.
port_status() {
  local facts="$1" port="$2" want="$3"
  local line funnel
  line="$(awk -v p="$port" '$1 == "port" && $2 == p { print $3, $4 }' <<<"$facts")"
  funnel="$(awk -v p="$port" '$1 == "funnel" && $2 == p { print "yes" }' <<<"$facts" | head -n 1)"
  if [[ -z "$line" ]]; then
    if [[ -n "$funnel" ]]; then printf 'conflict\n'; else printf 'absent\n'; fi
    return 0
  fi
  if [[ "$line" != "https $want" ]]; then
    printf 'conflict\n'
    return 0
  fi
  if [[ -n "$funnel" ]]; then printf 'ours-public\n'; else printf 'ours\n'; fi
}

# Só afirma que a aplicação está privada depois de conferir o estado atual.
confirm_private() {
  local facts
  facts="$(serve_facts)" || {
    log "não consegui confirmar o estado do Serve; confira com 'tailscale serve status'."
    return 1
  }
  if [[ "$(port_status "$facts" "$SERVE_PORT" app)" == "ours-public" || -n "$(foreign_funnels "$facts")" ]]; then
    log "atenção: há porta pública além do destino de webhooks; confira com 'tailscale funnel status'."
    return 1
  fi
  log "confirmado: a porta $SERVE_PORT da aplicação não está no Funnel."
  return 0
}

# --- tailnet ----------------------------------------------------------------------------------------

resume_hint() {
  cat >&2 <<'EOF'
[ingresso] Para retomar:
[ingresso]   1. Crie uma auth key no painel da Tailscale (Settings › Keys), de preferência com tag.
[ingresso]   2. Rode de novo num terminal interativo: sudo bash deploy/ingress/ingress.sh
[ingresso]   3. Cole a chave quando pedida. Ela não aparece na tela nem fica no histórico.
[ingresso] Esta etapa não alterou o acesso SSH nem o Serve; a aplicação escuta só em 127.0.0.1.
EOF
}

read_auth_key_into_file() {
  local key=""
  # Sonda em subshell: sem terminal de controle, abrir /dev/tty falha mesmo com permissão de leitura.
  if ! (exec 3<"$TTY_PATH") 2>/dev/null; then
    log "não há terminal para pedir a auth key."
    return 1
  fi
  exec 3<"$TTY_PATH"
  printf '[ingresso] Cole a auth key da Tailscale (não aparece na tela) e tecle Enter: ' >&2
  IFS= read -r -s -u 3 key || true
  exec 3<&-
  printf '\n' >&2
  if [[ -z "$key" ]]; then
    log "nenhuma chave informada."
    return 1
  fi
  if [[ ! "$key" =~ ^tskey-[A-Za-z0-9-]+$ ]]; then
    key=""
    log "a chave não tem o formato tskey-...; nada foi enviado."
    return 1
  fi
  KEY_DIR="$(mktemp -d "$RUNTIME_DIR/disruptive-ingress.XXXXXX")"
  printf '%s' "$key" >"$KEY_DIR/authkey"
  key=""
  return 0
}

ensure_tailnet() {
  local state
  state="$(backend_state)"
  case "$state" in
    Running)
      log "nó já vinculado à tailnet; reaproveitando."
      return 0
      ;;
    unreachable)
      die "$EXIT_ERROR" "o tailscaled não respondeu. Rode a etapa de host antes (systemctl enable --now tailscaled)."
      ;;
    NeedsMachineAuth)
      log "o nó espera aprovação no painel da Tailscale (Machines)."
      resume_hint
      exit "$EXIT_AUTH_PENDING"
      ;;
    Stopped)
      log "nó vinculado, mas desligado; religando sem nova chave."
      bounded tailscale up --timeout="${CMD_TIMEOUT}s" >/dev/null 2>&1 || true
      ;;
    NeedsLogin | NoState | Starting)
      read_auth_key_into_file || {
        resume_hint
        exit "$EXIT_AUTH_PENDING"
      }
      if ! bounded tailscale up --auth-key="file:$KEY_DIR/authkey" --timeout="${CMD_TIMEOUT}s" >/dev/null 2>&1; then
        cleanup
        log "a Tailscale recusou a chave ou não respondeu a tempo."
        resume_hint
        exit "$EXIT_AUTH_PENDING"
      fi
      cleanup
      ;;
    *)
      die "$EXIT_ERROR" "estado inesperado ou ilegível do tailscale. Nada foi alterado."
      ;;
  esac

  state="$(backend_state)"
  if [[ "$state" != "Running" ]]; then
    log "o nó ainda não está ativo na tailnet."
    resume_hint
    exit "$EXIT_AUTH_PENDING"
  fi
  log "nó ativo na tailnet."
}

# --- Serve e Funnel ---------------------------------------------------------------------------------

ensure_serve() {
  local facts status
  facts="$(read_facts)" || exit "$EXIT_ERROR"
  if [[ -n "$(extra_keys "$facts")" ]]; then
    log "o Serve tem configuração que esta etapa não conhece (chaves: $(extra_keys "$facts" | tr '\n' ' '))."
    die "$EXIT_ERROR" "revise com 'tailscale serve status' antes de continuar. Nada foi alterado."
  fi
  status="$(port_status "$facts" "$SERVE_PORT" app)"
  case "$status" in
    ours)
      log "Serve privado já configurado na porta $SERVE_PORT."
      return 0
      ;;
    absent | ours-public)
      # Reaplicar `serve` na porta a torna privada de novo, mesmo se alguém ligou o Funnel nela.
      [[ "$status" == "ours-public" ]] && log "a porta $SERVE_PORT estava pública; voltando a privada."
      if ! bounded tailscale serve --bg --https="$SERVE_PORT" "$APP_TARGET" >/dev/null 2>&1; then
        log "o Serve não foi aceito. Confirme que HTTPS está ligado na tailnet (DNS › HTTPS Certificates)."
        die "$EXIT_ERROR" "a aplicação continua só em 127.0.0.1; rode de novo depois de ajustar."
      fi
      ;;
    *)
      log "a porta $SERVE_PORT do Serve já tem outro destino ou outro tipo de configuração."
      die "$EXIT_ERROR" "revise com 'tailscale serve status' e, se puder, remova com 'tailscale serve --https=$SERVE_PORT off'. Nada foi alterado."
      ;;
  esac
  facts="$(read_facts)" || exit "$EXIT_ERROR"
  [[ "$(port_status "$facts" "$SERVE_PORT" app)" == "ours" ]] ||
    die "$EXIT_ERROR" "o Serve não ficou como esperado na porta $SERVE_PORT."
  log "Serve privado pronto na porta $SERVE_PORT."
}

# Uma sonda: o destino precisa responder 404 com o cabeçalho próprio do gate.ts. Sem proxy, sem
# ~/.curlrc (-q), só HTTP, e qualquer erro do curl conta como falha.
gate_probe() {
  local method="$1" path="$2" headers status
  if ! headers="$(curl -q --noproxy '*' --proto '=http' -sS -o /dev/null -D - --max-time 5 \
    -X "$method" "$GATE_TARGET$path" 2>/dev/null)"; then
    return 1
  fi
  headers="${headers//$'\r'/}"
  status="$(awk 'NR == 1 { print $2 }' <<<"$headers")"
  [[ "$status" == "404" ]] || return 1
  grep -qix "$GATE_HEADER: *$GATE_HEADER_VALUE" <<<"$headers" || return 1
  return 0
}

# A saúde e a UI da aplicação respondem a GET; por isso as sondas cobrem GET e POST. Um serviço
# qualquer que responda 404 não passa, porque falta o cabeçalho do gate.
gate_refuses() {
  local probe
  for probe in "GET /" "GET /healthz" "GET /api/v1/bots" "POST /" "POST /healthz" "POST /webhooks/probe"; do
    # shellcheck disable=SC2086
    gate_probe $probe || return 1
  done
  return 0
}

funnel_hint() {
  cat >&2 <<'EOF'
[ingresso] Para liberar o Funnel:
[ingresso]   - no painel da Tailscale, em Access controls, adicione o atributo "funnel" a este nó
[ingresso]     (nodeAttrs com "attr": ["funnel"]) e confirme HTTPS ligado na tailnet;
[ingresso]   - suba o destino local (gate.ts) em http://127.0.0.1:3100;
[ingresso]   - rode de novo: sudo bash deploy/ingress/ingress.sh
EOF
}

# Desliga só a publicação gerida por esta etapa (porta do Funnel apontando para o gate) e confirma.
withdraw_funnel() {
  local facts
  log "o destino local não está seguro; retirando a publicação da porta $FUNNEL_PORT."
  if ! bounded tailscale funnel --https="$FUNNEL_PORT" off >/dev/null 2>&1; then
    die "$EXIT_ERROR" "não consegui desligar o Funnel da porta $FUNNEL_PORT. Rode 'tailscale funnel --https=$FUNNEL_PORT off' já."
  fi
  if ! facts="$(serve_facts)"; then
    die "$EXIT_ERROR" "não consegui confirmar o Funnel desligado; confira 'tailscale funnel status' já."
  fi
  if [[ "$(port_status "$facts" "$FUNNEL_PORT" gate)" == "ours-public" ]] ||
    awk -v p="$FUNNEL_PORT" '$1 == "funnel" && $2 == p { found = 1 } END { exit !found }' <<<"$facts"; then
    die "$EXIT_ERROR" "a porta $FUNNEL_PORT continua pública; rode 'tailscale funnel --https=$FUNNEL_PORT off' já."
  fi
  log "publicação da porta $FUNNEL_PORT retirada e conferida."
}

ensure_funnel() {
  local facts status
  facts="$(read_facts)" || exit "$EXIT_ERROR"
  if [[ -n "$(foreign_funnels "$facts")" ]]; then
    log "o Funnel já publica outras portas: $(foreign_funnels "$facts" | tr '\n' ' ')"
    die "$EXIT_ERROR" "desligue-as com 'tailscale funnel --https=<porta> off' e rode de novo. Nada foi publicado."
  fi
  status="$(port_status "$facts" "$FUNNEL_PORT" gate)"
  if [[ "$status" == "conflict" ]]; then
    log "a porta $FUNNEL_PORT já tem outro destino ou outro tipo de configuração."
    die "$EXIT_ERROR" "revise com 'tailscale funnel status' e, se puder, remova com 'tailscale funnel --https=$FUNNEL_PORT off'."
  fi

  if ! gate_refuses; then
    log "o destino local ($GATE_TARGET) não está de pé ou não se identifica como o gate."
    [[ "$status" == "ours-public" ]] && withdraw_funnel
    funnel_hint
    confirm_private || true
    return "$EXIT_FUNNEL_PENDING"
  fi

  case "$status" in
    ours-public)
      log "Funnel já configurado na porta $FUNNEL_PORT."
      ;;
    absent | ours)
      if ! bounded tailscale funnel --bg --https="$FUNNEL_PORT" "$GATE_TARGET" >/dev/null 2>&1; then
        log "o Funnel não foi aceito (política da tailnet sem o atributo funnel ou aprovação pendente)."
        funnel_hint
        confirm_private || true
        return "$EXIT_FUNNEL_PENDING"
      fi
      ;;
  esac
  facts="$(read_facts)" || exit "$EXIT_ERROR"
  [[ "$(port_status "$facts" "$FUNNEL_PORT" gate)" == "ours-public" ]] ||
    die "$EXIT_ERROR" "o Funnel não ficou como esperado na porta $FUNNEL_PORT."
  [[ "$(port_status "$facts" "$SERVE_PORT" app)" == "ours" ]] ||
    die "$EXIT_ERROR" "a porta $SERVE_PORT deixou de ser privada; revise com 'tailscale serve status'."
  [[ -z "$(foreign_funnels "$facts")" ]] ||
    die "$EXIT_ERROR" "há outra porta pública no Funnel; revise com 'tailscale funnel status'."
  log "Funnel pronto na porta $FUNNEL_PORT, só para o destino de webhooks."
  return 0
}

# --- modos ------------------------------------------------------------------------------------------

check_only() {
  local state facts serve funnel code=0 gate_ok=yes
  state="$(backend_state)"
  log "tailnet: $state"
  if [[ "$state" != "Running" ]]; then
    resume_hint
    return "$EXIT_AUTH_PENDING"
  fi
  if ! facts="$(serve_facts)"; then
    log "não consegui ler 'tailscale serve status --json' ou o formato é desconhecido."
    return "$EXIT_ERROR"
  fi
  serve="$(port_status "$facts" "$SERVE_PORT" app)"
  funnel="$(port_status "$facts" "$FUNNEL_PORT" gate)"
  log "Serve $SERVE_PORT: $serve (esperado: ours)"
  log "Funnel $FUNNEL_PORT: $funnel (esperado: ours-public)"
  if gate_refuses; then
    log "destino local: recusa e se identifica como o gate"
  else
    gate_ok=no
    log "destino local: ausente ou não se identifica como o gate"
  fi
  if [[ -n "$(extra_keys "$facts")" ]]; then
    log "configuração extra no Serve (chaves: $(extra_keys "$facts" | tr '\n' ' '))."
    code="$EXIT_ERROR"
  fi
  if [[ -n "$(foreign_funnels "$facts")" ]]; then
    log "Funnel publica portas além da $FUNNEL_PORT: $(foreign_funnels "$facts" | tr '\n' ' ')"
    code="$EXIT_ERROR"
  fi
  [[ "$serve" == "ours" ]] || code="$EXIT_ERROR"
  [[ "$funnel" != "conflict" ]] || code="$EXIT_ERROR"
  if [[ "$gate_ok" == "no" && "$funnel" == "ours-public" ]]; then
    log "o Funnel publica um destino inseguro; rode a etapa sem --check para retirar a publicação."
    code="$EXIT_ERROR"
  fi
  if [[ "$code" == 0 && ("$gate_ok" == "no" || "$funnel" != "ours-public") ]]; then code="$EXIT_FUNNEL_PENDING"; fi
  return "$code"
}

main() {
  local mode="apply"
  case "${1:-}" in
    "") ;;
    --check) mode="check" ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage
      exit "$EXIT_USAGE"
      ;;
  esac
  [[ $# -le 1 ]] || {
    usage
    exit "$EXIT_USAGE"
  }

  [[ "$(id -u)" == "0" ]] || die "$EXIT_ERROR" "rode como root: sudo bash deploy/ingress/ingress.sh"
  require_cmd tailscale "Rode a etapa de host antes."
  require_cmd python3 "Instale com: apt-get install -y python3"
  require_cmd curl "Instale com: apt-get install -y curl"
  require_cmd timeout "Instale o coreutils."

  if [[ "$mode" == "check" ]]; then
    local code=0
    check_only || code=$?
    exit "$code"
  fi

  ensure_tailnet
  ensure_serve
  local code=0
  ensure_funnel || code=$?
  exit "$code"
}

main "$@"
