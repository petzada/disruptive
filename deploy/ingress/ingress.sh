#!/usr/bin/env bash
# Etapa de ingresso da VPS (spec M2-01, "Separar Serve e Funnel"). Chamada pelo install.sh (#156)
# ou à mão: sudo bash deploy/ingress/ingress.sh [--check]
#
# - Serve HTTPS privado (só tailnet) na porta 443 para a aplicação em http://127.0.0.1:3000.
# - Funnel (público) só na porta 8443, para o destino próprio em http://127.0.0.1:3100 (gate.ts),
#   que recusa tudo até haver receptores de webhook.
# - A auth key é lida do terminal sem eco e entregue ao tailscale por arquivo temporário 0600,
#   nunca por argumento. Nó já vinculado é reaproveitado sem pedir chave.
# - Não mexe em SSH, firewall nem na interface pública. Sem autorização da tailnet, sai com 3 e diz
#   como retomar; a aplicação continua só em 127.0.0.1.
#
# Saída: 0 pronto, 1 erro ou configuração incompatível, 2 uso, 3 tailnet sem autorização,
# 4 Serve pronto e Funnel pendente (política da tailnet ou destino local fora do ar).
set -euo pipefail
umask 077

readonly APP_TARGET="http://127.0.0.1:3000"
readonly SERVE_PORT="443"
readonly GATE_TARGET="http://127.0.0.1:3100"
readonly FUNNEL_PORT="8443"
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

# Lê JSON da entrada e imprime campos simples. O formato do `--json` do tailscale pode mudar, então
# qualquer leitura inesperada vira "unknown" e a etapa para com diagnóstico.
json_query() {
  python3 -I -c '
import json, sys
mode = sys.argv[1]
try:
    data = json.load(sys.stdin)
except Exception:
    print("unknown")
    sys.exit(0)
if not isinstance(data, dict):
    print("unknown")
    sys.exit(0)
if mode == "state":
    print(data.get("BackendState") or "unknown")
elif mode == "serve":
    # Uma linha por fato: tcp <porta> <https|other>, web <porta> <caminho> <proxy|other> <alvo>, funnel <porta>
    for port, tcp in sorted((data.get("TCP") or {}).items()):
        kind = "https" if isinstance(tcp, dict) and tcp.get("HTTPS") and not tcp.get("TCPForward") else "other"
        print("tcp", port, kind)
    for hostport, web in sorted((data.get("Web") or {}).items()):
        port = hostport.rsplit(":", 1)[-1]
        handlers = (web or {}).get("Handlers") or {}
        for path, handler in sorted(handlers.items()):
            proxy = (handler or {}).get("Proxy")
            extra = [k for k, v in (handler or {}).items() if k != "Proxy" and v]
            if proxy and not extra:
                print("web", port, path, "proxy", proxy)
            else:
                print("web", port, path, "other", "-")
    for hostport, allowed in sorted((data.get("AllowFunnel") or {}).items()):
        if allowed:
            print("funnel", hostport.rsplit(":", 1)[-1])
    for key, value in sorted(data.items()):
        if key not in ("TCP", "Web", "AllowFunnel") and value:
            print("extra", key)
else:
    print("unknown")
' "$1"
}

backend_state() {
  local json
  # Sem login o status pode sair com erro e ainda trazer o JSON; sem daemon, não traz nada.
  json="$(bounded tailscale status --json 2>/dev/null || true)"
  if [[ -z "$json" ]]; then
    printf 'unreachable\n'
    return
  fi
  printf '%s' "$json" | json_query state
}

serve_facts() {
  local json facts
  json="$(bounded tailscale serve status --json 2>/dev/null)" || return 1
  # Sem nada configurado, versões antigas imprimem texto em vez de JSON vazio.
  if [[ -z "$json" || "$json" == "No serve config"* ]]; then json="{}"; fi
  facts="$(printf '%s' "$json" | json_query serve)"
  [[ "$facts" != "unknown" ]] || return 1
  printf '%s\n' "$facts"
}

# Portas públicas que não são a do destino de webhooks.
foreign_funnels() {
  awk -v p="$FUNNEL_PORT" '$1 == "funnel" && $2 != p { print $2 }' <<<"$1"
}

# --- tailnet ----------------------------------------------------------------------------------------

resume_hint() {
  cat >&2 <<'EOF'
[ingresso] Para retomar:
[ingresso]   1. Crie uma auth key no painel da Tailscale (Settings › Keys), de preferência com tag.
[ingresso]   2. Rode de novo num terminal interativo: sudo bash deploy/ingress/ingress.sh
[ingresso]   3. Cole a chave quando pedida. Ela não aparece na tela nem fica no histórico.
[ingresso] O acesso SSH não foi alterado e a aplicação continua só em 127.0.0.1.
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
      die "$EXIT_ERROR" "estado inesperado do tailscale ($state). Nada foi alterado."
      ;;
  esac

  state="$(backend_state)"
  if [[ "$state" != "Running" ]]; then
    log "o nó ainda não está ativo na tailnet (estado: $state)."
    resume_hint
    exit "$EXIT_AUTH_PENDING"
  fi
  log "nó ativo na tailnet."
}

# --- Serve e Funnel ---------------------------------------------------------------------------------

# Classifica uma porta: absent, ours, ours-public, conflict
port_status() {
  local facts="$1" port="$2" target="$3"
  local tcp web_lines funnel
  tcp="$(awk -v p="$port" '$1 == "tcp" && $2 == p { print $3 }' <<<"$facts")"
  web_lines="$(awk -v p="$port" '$1 == "web" && $2 == p' <<<"$facts")"
  funnel="$(awk -v p="$port" '$1 == "funnel" && $2 == p { print "yes" }' <<<"$facts" | head -n 1)"
  if [[ -z "$tcp" && -z "$web_lines" ]]; then
    [[ -n "$funnel" ]] && printf 'conflict\n' || printf 'absent\n'
    return
  fi
  if [[ "$tcp" != "https" ]]; then
    printf 'conflict\n'
    return
  fi
  if [[ "$web_lines" != "web $port / proxy $target" ]]; then
    printf 'conflict\n'
    return
  fi
  [[ -n "$funnel" ]] && printf 'ours-public\n' || printf 'ours\n'
}

describe_port() {
  local facts="$1" port="$2"
  awk -v p="$port" '($1 == "tcp" || $1 == "web" || $1 == "funnel") && $2 == p { print "[ingresso]   " $0 }' \
    <<<"$facts" >&2
}

ensure_serve() {
  local facts status
  facts="$(serve_facts)" || die "$EXIT_ERROR" "não consegui ler 'tailscale serve status --json'."
  if grep -q '^extra ' <<<"$facts"; then
    log "o Serve tem configuração que esta etapa não conhece:"
    grep '^extra ' <<<"$facts" | sed 's/^/[ingresso]   /' >&2
    die "$EXIT_ERROR" "revise com 'tailscale serve status' antes de continuar. Nada foi alterado."
  fi
  status="$(port_status "$facts" "$SERVE_PORT" "$APP_TARGET")"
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
      log "a porta $SERVE_PORT do Serve já tem outra configuração:"
      describe_port "$facts" "$SERVE_PORT"
      die "$EXIT_ERROR" "remova com 'tailscale serve --https=$SERVE_PORT off' se puder e rode de novo. Nada foi alterado."
      ;;
  esac
  facts="$(serve_facts)" || die "$EXIT_ERROR" "não consegui conferir o Serve."
  [[ "$(port_status "$facts" "$SERVE_PORT" "$APP_TARGET")" == "ours" ]] ||
    die "$EXIT_ERROR" "o Serve não ficou como esperado na porta $SERVE_PORT."
  log "Serve privado pronto na porta $SERVE_PORT."
}

# O destino do Funnel precisa estar de pé e recusando antes de ser publicado. A saúde da aplicação
# responde 200 ou 503; o destino responde 404 em tudo enquanto não há receptor.
gate_refuses() {
  local path code
  for path in /webhooks/probe /healthz /api/v1/bots /; do
    code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 -X POST "$GATE_TARGET$path" 2>/dev/null || true)"
    [[ "$code" == "404" ]] || return 1
  done
  return 0
}

funnel_hint() {
  cat >&2 <<'EOF'
[ingresso] Para liberar o Funnel:
[ingresso]   - no painel da Tailscale, em Access controls, adicione o atributo "funnel" a este nó
[ingresso]     (nodeAttrs com "attr": ["funnel"]) e confirme HTTPS ligado na tailnet;
[ingresso]   - confira que o destino local responde 404 em http://127.0.0.1:3100;
[ingresso]   - rode de novo: sudo bash deploy/ingress/ingress.sh
[ingresso] O Serve privado segue funcionando e nenhuma rota da aplicação ficou pública.
EOF
}

ensure_funnel() {
  local facts status
  if ! gate_refuses; then
    log "o destino local do Funnel ($GATE_TARGET) não está de pé ou não recusa como esperado."
    funnel_hint
    return "$EXIT_FUNNEL_PENDING"
  fi
  facts="$(serve_facts)" || die "$EXIT_ERROR" "não consegui ler 'tailscale serve status --json'."
  if [[ -n "$(foreign_funnels "$facts")" ]]; then
    log "o Funnel já publica outras portas:"
    foreign_funnels "$facts" | sed 's/^/[ingresso]   porta /' >&2
    die "$EXIT_ERROR" "desligue-as com 'tailscale funnel --https=<porta> off' e rode de novo. Nada foi publicado."
  fi
  status="$(port_status "$facts" "$FUNNEL_PORT" "$GATE_TARGET")"
  case "$status" in
    ours-public)
      log "Funnel já configurado na porta $FUNNEL_PORT."
      return 0
      ;;
    absent | ours)
      if ! bounded tailscale funnel --bg --https="$FUNNEL_PORT" "$GATE_TARGET" >/dev/null 2>&1; then
        log "o Funnel não foi aceito (política da tailnet sem o atributo funnel ou aprovação pendente)."
        funnel_hint
        return "$EXIT_FUNNEL_PENDING"
      fi
      ;;
    *)
      log "a porta $FUNNEL_PORT já tem outra configuração:"
      describe_port "$facts" "$FUNNEL_PORT"
      die "$EXIT_ERROR" "remova com 'tailscale funnel --https=$FUNNEL_PORT off' se puder e rode de novo."
      ;;
  esac
  facts="$(serve_facts)" || die "$EXIT_ERROR" "não consegui conferir o Funnel."
  [[ "$(port_status "$facts" "$FUNNEL_PORT" "$GATE_TARGET")" == "ours-public" ]] ||
    die "$EXIT_ERROR" "o Funnel não ficou como esperado na porta $FUNNEL_PORT."
  [[ "$(port_status "$facts" "$SERVE_PORT" "$APP_TARGET")" == "ours" ]] ||
    die "$EXIT_ERROR" "a porta $SERVE_PORT deixou de ser privada; revise com 'tailscale serve status'."
  [[ -z "$(foreign_funnels "$facts")" ]] ||
    die "$EXIT_ERROR" "há outra porta pública no Funnel; revise com 'tailscale funnel status'."
  log "Funnel pronto na porta $FUNNEL_PORT, só para o destino de webhooks."
  return 0
}

# --- modos ------------------------------------------------------------------------------------------

check_only() {
  local state facts code=0
  state="$(backend_state)"
  log "tailnet: $state"
  if [[ "$state" != "Running" ]]; then
    resume_hint
    return "$EXIT_AUTH_PENDING"
  fi
  facts="$(serve_facts)" || die "$EXIT_ERROR" "não consegui ler 'tailscale serve status --json'."
  local serve funnel
  serve="$(port_status "$facts" "$SERVE_PORT" "$APP_TARGET")"
  funnel="$(port_status "$facts" "$FUNNEL_PORT" "$GATE_TARGET")"
  log "Serve $SERVE_PORT: $serve (esperado: ours)"
  log "Funnel $FUNNEL_PORT: $funnel (esperado: ours-public)"
  if gate_refuses; then log "destino local: recusa (404)"; else log "destino local: fora do ar ou não recusa"; fi
  if grep -q '^extra ' <<<"$facts"; then
    log "configuração extra no Serve:"
    grep '^extra ' <<<"$facts" | sed 's/^/[ingresso]   /' >&2
    code="$EXIT_ERROR"
  fi
  if [[ -n "$(foreign_funnels "$facts")" ]]; then
    log "Funnel publica portas além da $FUNNEL_PORT:"
    foreign_funnels "$facts" | sed 's/^/[ingresso]   porta /' >&2
    code="$EXIT_ERROR"
  fi
  [[ "$serve" == "ours" ]] || code="$EXIT_ERROR"
  if [[ "$code" == 0 && "$funnel" != "ours-public" ]]; then code="$EXIT_FUNNEL_PENDING"; fi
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
