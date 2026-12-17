#!/usr/bin/env bash
# Etapa de bootstrap do instalador da VPS (spec M2-01, "Concluir o bootstrap e validar na Contabo"; issue #156).
#
# Chamada pelo install.sh depois da etapa de host. Em ordem:
#   1. /etc/disruptive (0700) e a chave mestra: 32 bytes aleatórios gerados uma vez em master.key (0600);
#   2. cópia offline da chave pelo dono, num terminal privado, com confirmação. Sem ela nada mais roda;
#   3. segredos do compose (senha do Postgres, URL do banco, senha interna do Firecrawl), gerados uma vez;
#   4. arquivos do deploy copiados para /opt/disruptive e imagens do bots-server, do runner, do proxy de saída e da
#      entrada de máquina (bots-machine) construídas a partir desta distribuição (ou trocadas por variável); Vault;
#   5. proxy de saída (deploy/egress/compose.egress.yaml, projeto <projeto>-egress) de pé e saudável antes do
#      compose principal, porque o Firecrawl só sai pela rede crawl-proxy através dele (issue #325); depois o
#      launcher restrito no host (disruptive-launcher.service, binário extraído da imagem bots-machine), o compose
#      de pé com healthchecks, mais o destino local do Funnel (gate.ts) no loopback do host, e por fim a entrada de
#      máquina (bots-machine) no projeto do proxy (issue #344);
#   6. conta do dono pelo bootstrap-owner do bots-server (código 3, "já existia", é sucesso);
#   7. ingresso (Serve privado e Funnel de webhooks) e BOTS_WEB_ORIGIN com a origem HTTPS do Serve.
#
# Retomar é seguro: chave, segredos e volumes existentes nunca são sobrescritos.
#   - Sem a chave mas com sinais de uma instalação anterior (confirmação, segredos, compose.env ou volumes de
#     dados), não gera outra: pede a restauração da cópia offline.
#   - A confirmação da cópia offline guarda um resumo SHA-256 da chave (com prefixo de domínio) e só vale
#     para ela; marcador inválido ou de outra chave para tudo.
#   - Um volume de dados sem a senha que o abriu para tudo, e uma falha ao listar volumes conta como
#     "talvez exista" (falha fechada).
#   - Pastas e arquivos de estado têm de ser do usuário que roda (root na VPS); link simbólico, arquivo que
#     não é comum, dono divergente e hardlink param tudo antes de ler, gravar ou mudar permissões.
#
# Segredos nunca passam por argumento de comando, nunca vão para stdout ou stderr e nunca aparecem em
# mensagens. A cópia da chave mestra só é escrita no terminal (/dev/tty), que é apagado depois.
#
# Variáveis só para os testes (o sudo as descarta por padrão):
#   DISRUPTIVE_HOST_ROOT          prefixa /etc e /opt, para rodar numa árvore descartável
#   DISRUPTIVE_COMPOSE_PROJECT    nome do projeto do compose (padrão: disruptive)
#   DISRUPTIVE_HTTP_PORT          porta do bots-server no loopback do host (padrão: 3000)
#   DISRUPTIVE_GATE_PORT          porta do gate no loopback do host (padrão: 3100)
#   DISRUPTIVE_COMPOSE_OVERRIDE   arquivo de compose extra (caminhos absolutos), por exemplo o Firecrawl de teste
#   DISRUPTIVE_TTY_IN/_OUT        terminal do dono (padrão: /dev/tty)
#   DISRUPTIVE_OWNER_INPUT_FILE   e-mail e senha do dono num arquivo, entregues pelo stdin (sem terminal)
#   DISRUPTIVE_INGRESS_SCRIPT     etapa de ingresso (padrão: deploy/ingress/ingress.sh)
#   DISRUPTIVE_SKIP_INGRESS=1     pula o ingresso; a origem vem de DISRUPTIVE_TEST_WEB_ORIGIN
#   DISRUPTIVE_TEST_SYSTEMD=1     numa árvore de teste, chama systemctl, getent e groupadd (simulados nos testes)
#   DISRUPTIVE_LAUNCHER_WAIT      segundos de espera pelo launcher ativo (padrão: 30)
# Variáveis de operação: DISRUPTIVE_VERSION (padrão: commit desta distribuição), BOTS_SERVER_IMAGE,
# RUNNER_IMAGE, EGRESS_PROXY_IMAGE e BOTS_MACHINE_IMAGE (imagens publicadas no lugar do build local).

# Códigos de saída do bootstrap (o install.sh repassa):
#   0 pronto; 1 erro, nada sobrescrito; 3 pendente de ação do dono (chave offline, conta, tailnet ou Funnel).
BS_EXIT_PENDING=3

bootstrap_main() {
  { set +x; } 2>/dev/null
  set -Eeuo pipefail
  umask 077

  local BS_MODE=$1 BS_DIST=$2
  local ROOT=${DISRUPTIVE_HOST_ROOT:-}
  local CONF_DIR="$ROOT/etc/disruptive"
  local SECRETS_DIR="$CONF_DIR/secrets"
  local MASTER_KEY="$CONF_DIR/master.key"
  local MASTER_CONFIRMED="$CONF_DIR/master.key.offline-confirmed"
  local ENV_FILE="$CONF_DIR/compose.env"
  local FIRECRAWL_ENV="$SECRETS_DIR/firecrawl.env"
  local DEPLOY_DIR="$ROOT/opt/disruptive"
  local PROJECT=${DISRUPTIVE_COMPOSE_PROJECT:-disruptive}
  # O proxy de saída sobe em projeto próprio (decisão da #322); a rede crawl-proxy tem nome fixo nos dois arquivos.
  local EGRESS_PROJECT="$PROJECT-egress"
  local EGRESS_FILE="$DEPLOY_DIR/egress/compose.egress.yaml"
  # Launcher restrito no host e entrada de máquina (issue #344). A entrada sobe no projeto do proxy, como pede o
  # deploy/launcher/README.md: um egress-proxy em outro projeto deixaria o launcher com dois proxies no escopo.
  local LAUNCHER_FILE="$DEPLOY_DIR/launcher/compose.launcher.yaml"
  local LAUNCHER_ENV="$CONF_DIR/launcher.env"
  local LAUNCHER_DIR="$ROOT/usr/local/lib/disruptive"
  local LAUNCHER_BIN="$LAUNCHER_DIR/disruptive-launcher"
  local LAUNCHER_UNIT="$ROOT/etc/systemd/system/disruptive-launcher.service"
  local LAUNCHER_SOCKET="$ROOT/run/disruptive-launcher/api/launcher.sock"
  local HTTP_PORT=${DISRUPTIVE_HTTP_PORT:-3000}
  local GATE_PORT=${DISRUPTIVE_GATE_PORT:-3100}
  local TTY_IN=${DISRUPTIVE_TTY_IN:-/dev/tty}
  local TTY_OUT=${DISRUPTIVE_TTY_OUT:-/dev/tty}
  local INGRESS_SCRIPT=${DISRUPTIVE_INGRESS_SCRIPT:-$BS_DIST/deploy/ingress/ingress.sh}
  local BS_BLOCKERS=0 BS_PENDING="" BS_STEP="verificação" BS_TMP=""
  local BS_VAULT_GID="" BS_LAUNCHER_GID="" BS_MACHINE_IMAGE="" BS_LAUNCHER_CHANGED=0
  local BS_VERSION="" BS_SERVER_IMAGE="" BS_RUNNER_IMAGE="" BS_EGRESS_IMAGE="" BS_ORIGIN=""
  local BS_DOCKER=0 BS_KEY_PENDING=0 BS_RESULT=0 BS_UID BS_PROBLEM="" BS_PATH_STATE=""
  local BS_VOL_PGDATA="" BS_VOL_NUQ="" BS_PATH_STATE_KEY=""
  local PG_FILE="$SECRETS_DIR/postgres-password" URL_FILE="$SECRETS_DIR/database-url" VAPID_FILE="$SECRETS_DIR/vapid-private-key"
  # Dono esperado das pastas e arquivos de estado: o usuário que roda (root na VPS). Numa árvore de teste
  # (DISRUPTIVE_HOST_ROOT), é o dono da própria árvore, porque os testes simulam o root com um id falso.
  if [ -n "$ROOT" ]; then BS_UID=$(stat -c '%u' -- "$ROOT"); else BS_UID=$(id -u); fi

  trap 'bs_on_error $?' ERR
  trap 'bs_cleanup' EXIT

  bs_say ""
  if [ "$BS_MODE" = check ]; then
    bs_say "disruptive · verificação do bootstrap (nada será alterado)"
    bs_check
  else
    bs_say "disruptive · bootstrap (chave mestra, compose, conta e ingresso)"
    bs_apply
  fi
  # Resultados previstos (pendência, bloqueio) não passam pela armadilha de erro.
  trap - ERR
  return "$BS_RESULT"
}

bs_say() { printf '%s\n' "$*"; }
bs_ok() { printf '  ok     %s\n' "$*"; }
bs_plan() { printf '  faria  %s\n' "$*"; }
bs_done() { printf '  feito  %s\n' "$*"; }
bs_warn() { printf '  aviso  %s\n' "$*"; }
bs_block() {
  printf '  erro   %s\n' "$1"
  if [ -n "${2:-}" ]; then printf '         %s\n' "$2"; fi
  BS_BLOCKERS=$((BS_BLOCKERS + 1))
}
bs_pending() {
  printf '  falta  %s\n' "$1"
  BS_PENDING="${BS_PENDING}${1}"$'\n'
}

bs_on_error() {
  local code=$1
  trap - ERR
  printf '\nFalhou na etapa "%s" (código %s). Chave, segredos e volumes existentes não foram alterados.\n' \
    "$BS_STEP" "$code" >&2
  printf 'Corrija o problema acima e rode de novo: sudo bash install.sh\n' >&2
}

bs_cleanup() {
  if [ -n "${BS_TMP:-}" ] && [ -e "$BS_TMP" ]; then rm -f -- "$BS_TMP"; fi
}

# ---------------------------------------------------------------------------
# Utilidades
# ---------------------------------------------------------------------------

# Modo octal, dono numérico e número de nomes (hardlinks). GNU stat (Ubuntu) e o do Git Bash aceitam -c.
bs_mode_of() { stat -c '%a' -- "$1"; }
bs_owner_of() { stat -c '%u' -- "$1"; }
bs_links_of() { stat -c '%h' -- "$1"; }

# bs_validate_path CAMINHO file|dir: confere sem seguir link. Ausente é válido (BS_PATH_STATE=absent).
# Recusa link simbólico, tipo errado, dono diferente do usuário que roda e, para arquivo, hardlink.
bs_validate_path() {
  local path=$1 kind=$2 rel=${1#"$ROOT"}
  BS_PROBLEM=""
  BS_PATH_STATE=absent
  if [ -L "$path" ]; then
    BS_PROBLEM="$rel é um link simbólico"
    return 1
  fi
  [ -e "$path" ] || return 0
  if [ "$kind" = dir ] && [ ! -d "$path" ]; then
    BS_PROBLEM="$rel não é um diretório"
    return 1
  fi
  if [ "$kind" = file ] && [ ! -f "$path" ]; then
    BS_PROBLEM="$rel não é um arquivo comum"
    return 1
  fi
  if [ "$(bs_owner_of "$path")" != "$BS_UID" ]; then
    BS_PROBLEM="$rel tem outro dono (esperado: uid $BS_UID)"
    return 1
  fi
  if [ "$kind" = file ] && [ "$(bs_links_of "$path")" != 1 ]; then
    BS_PROBLEM="$rel tem outro nome no disco (hardlink)"
    return 1
  fi
  BS_PATH_STATE=present
}

# Pastas e arquivos de estado e de deploy, na ordem: pastas antes do que fica dentro delas.
bs_state_dirs() {
  printf '%s\n' "$CONF_DIR" "$SECRETS_DIR" "$DEPLOY_DIR" "$DEPLOY_DIR/compose" "$DEPLOY_DIR/egress" "$DEPLOY_DIR/ingress" "$DEPLOY_DIR/backup" "$DEPLOY_DIR/update" "$DEPLOY_DIR/vault" "$DEPLOY_DIR/launcher" "$LAUNCHER_DIR"
}
bs_state_files() {
  printf '%s\n' "$MASTER_KEY" "$MASTER_CONFIRMED" "$PG_FILE" "$URL_FILE" "$VAPID_FILE" "$FIRECRAWL_ENV" "$ENV_FILE" \
    "$DEPLOY_DIR/compose.yaml" "$DEPLOY_DIR/compose/gate.yaml" "$EGRESS_FILE" "$DEPLOY_DIR/ingress/gate.ts" "$DEPLOY_DIR/backup/backup.sh" "$DEPLOY_DIR/update/update.sh" "$DEPLOY_DIR/update/trigger.py" "$DEPLOY_DIR/vault/host.ts" "$DEPLOY_DIR/vault/bun" "$DEPLOY_DIR/vault/bun.sha256" \
    "$LAUNCHER_FILE" "$LAUNCHER_ENV" "$LAUNCHER_BIN" "$LAUNCHER_UNIT"
}

# Na aplicação, qualquer problema para tudo antes de ler, gravar ou mudar permissões.
bs_require_state_paths() {
  local path
  while IFS= read -r path; do
    if ! bs_validate_path "$path" dir; then
      printf '%s. Nada foi alterado.\n' "$BS_PROBLEM" >&2
      return 1
    fi
  done < <(bs_state_dirs)
  while IFS= read -r path; do
    if ! bs_validate_path "$path" file; then
      printf '%s. Nada foi alterado.\n' "$BS_PROBLEM" >&2
      return 1
    fi
  done < <(bs_state_files)
}

# bs_new_file DESTINO MODO COMANDO...: grava a saída do COMANDO num temporário novo (mktemp, nunca um nome
# fixo) da mesma pasta e só então renomeia. Nunca sobrescreve: se o destino já existe, falha. Interrompido
# no meio, o temporário é apagado na saída e o destino não existe; a próxima execução gera de novo.
bs_new_file() {
  local dest=$1 mode=$2
  shift 2
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    printf '%s já existe; não sobrescrevo.\n' "${dest#"$ROOT"}" >&2
    return 1
  fi
  BS_TMP=$(mktemp "$(dirname "$dest")/.tmp.XXXXXX")
  "$@" >"$BS_TMP"
  chmod "$mode" "$BS_TMP"
  mv -n -- "$BS_TMP" "$dest" || true
  if [ -e "$BS_TMP" ]; then
    rm -f -- "$BS_TMP"
    BS_TMP=""
    printf '%s apareceu durante a gravação; não sobrescrevo.\n' "${dest#"$ROOT"}" >&2
    return 1
  fi
  BS_TMP=""
}

# Geradores dos arquivos novos. Os valores só circulam por pipe ou arquivo, nunca por argumento.
bs_random_hex() { od -An -tx1 -v -N "$1" /dev/urandom | tr -d ' \n'; }
bs_gen_master_key() { head -c 32 /dev/urandom; }
bs_gen_pg_password() { bs_random_hex 24; }
bs_gen_database_url() {
  printf 'postgres://disruptive:'
  tr -d '\n' <"$PG_FILE"
  printf '@postgres:5432/disruptive'
}
bs_gen_firecrawl_env() {
  printf 'FIRECRAWL_INTERNAL_PASSWORD='
  bs_random_hex 24
  printf '\n'
}
# Escalar privado P-256 (32 bytes em hex): primeiro byte em 01..fe garante 0 < d < n sem depender de openssl.
bs_gen_vapid_key() {
  local first
  first=$(bs_random_hex 1)
  printf '%02x' "$(((16#$first % 254) + 1))"
  bs_random_hex 31
}

# Resumo da chave para o marcador da cópia offline: SHA-256 com prefixo de domínio, calculado por pipe.
# Fica num arquivo 0600 de root e nunca é impresso.
bs_key_digest() {
  { printf 'disruptive-offline-copy-v1\n'; cat -- "$MASTER_KEY"; } | sha256sum | cut -c1-64
}
bs_gen_confirmation() {
  printf 'offline-copy v1 %s %s\n' "$(bs_key_digest)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}

# O marcador vale só se tiver o formato esperado e o resumo desta chave. Existir não basta.
bs_marker_matches() {
  local line expected
  # Uma linha só, com o \n final: o arquivo inteiro tem de casar (uma segunda linha sem \n também recusa).
  [ "$(wc -l <"$MASTER_CONFIRMED" | tr -d ' ')" = 1 ] || return 1
  [ "$(tail -c 1 -- "$MASTER_CONFIRMED" | od -An -tx1 | tr -d ' \n')" = 0a ] || return 1
  line=$(cat -- "$MASTER_CONFIRMED")
  [[ $line =~ ^offline-copy\ v1\ ([0-9a-f]{64})\ [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$ ]] || return 1
  expected=$(bs_key_digest)
  [ "${#expected}" = 64 ] && [ "${BASH_REMATCH[1]}" = "$expected" ]
}

# Formatos aceitos dos segredos existentes. Vazio ou fora do formato nunca é reaproveitado nem regravado.
# Senha aceita: 16 a 256 caracteres seguros para URL. O tamanho fica fora da regex porque o limite de
# repetição ({n,m}) de algumas bibliotecas de regex é 255. Função do shell: o valor não vira argumento de processo.
bs_token_valid() {
  local re='^[A-Za-z0-9._~-]+$'
  [ "${#1}" -ge 16 ] && [ "${#1}" -le 256 ] && [[ $1 =~ $re ]]
}
# O conteúdo inteiro é conferido (sem o \n final), para que uma segunda linha sem \n não passe.
bs_pg_valid() {
  local value
  value=$(cat -- "$PG_FILE")
  [ "$(tr -d '\n' <"$PG_FILE" | wc -c | tr -d ' ')" = "${#value}" ] && bs_token_valid "$value"
}
bs_url_matches() {
  local expected actual
  expected=$(bs_gen_database_url)
  actual=$(cat -- "$URL_FILE")
  [ -n "$actual" ] && [ "$actual" = "$expected" ]
}
bs_firecrawl_valid() {
  local value
  [ "$(wc -l <"$FIRECRAWL_ENV" | tr -d ' ')" = 1 ] || return 1
  [ "$(tail -c 1 -- "$FIRECRAWL_ENV" | od -An -tx1 | tr -d ' \n')" = 0a ] || return 1
  value=$(cat -- "$FIRECRAWL_ENV")
  [[ $value == FIRECRAWL_INTERNAL_PASSWORD=* ]] && bs_token_valid "${value#FIRECRAWL_INTERNAL_PASSWORD=}"
}
bs_vapid_valid() {
  local value
  value=$(cat -- "$VAPID_FILE")
  [ "$(tr -d '\n' <"$VAPID_FILE" | wc -c | tr -d ' ')" = "${#value}" ] || return 1
  [[ $value =~ ^[0-9a-f]{64}$ || $value =~ ^[A-Za-z0-9_-]{43}$ ]]
}

# Estado de um volume de dados do projeto: present, absent ou unknown. Sem o Docker instalado, só a pasta de
# dados do Docker pode indicar um volume. Erro ao listar é "unknown", nunca "absent" (falha fechada).
bs_volume_state() {
  local name="${PROJECT}_$1" out
  if ! command -v docker >/dev/null 2>&1; then
    if [ -e "$ROOT/var/lib/docker/volumes/$name" ]; then echo present; else echo absent; fi
    return 0
  fi
  if ! out=$(docker volume ls -q 2>/dev/null); then
    echo unknown
    return 0
  fi
  if printf '%s\n' "$out" | grep -Fxq -- "$name"; then echo present; else echo absent; fi
}

bs_read_volumes() {
  BS_VOL_PGDATA=$(bs_volume_state pgdata)
  BS_VOL_NUQ=$(bs_volume_state firecrawl-nuq)
}

# Sinais de que já houve uma instalação. Com qualquer um deles, uma chave ausente não é regerada.
bs_prior_install_evidence() {
  local found="" path
  for path in "$MASTER_CONFIRMED" "$PG_FILE" "$URL_FILE" "$VAPID_FILE" "$FIRECRAWL_ENV" "$ENV_FILE"; do
    if [ -e "$path" ] || [ -L "$path" ]; then found="$found, ${path#"$ROOT"}"; fi
  done
  case $BS_VOL_PGDATA in
    present) found="$found, volume do banco" ;;
    unknown) found="$found, volume do banco (não deu para listar)" ;;
  esac
  case $BS_VOL_NUQ in
    present) found="$found, volume da fila do Firecrawl" ;;
    unknown) found="$found, volume da fila do Firecrawl (não deu para listar)" ;;
  esac
  printf '%s' "${found#, }"
}

bs_ensure_dir() {
  local dir=$1 mode=$2
  if ! bs_validate_path "$dir" dir; then
    printf '%s. Nada foi alterado.\n' "$BS_PROBLEM" >&2
    return 1
  fi
  if [ "$BS_PATH_STATE" = absent ]; then
    mkdir -p -- "$dir"
    chmod "$mode" "$dir"
    bs_done "criar ${dir#"$ROOT"} ($mode)"
    return 0
  fi
  if [ "$(bs_mode_of "$dir")" != "$mode" ]; then
    chmod "$mode" "$dir"
    bs_done "ajustar ${dir#"$ROOT"} para $mode"
  fi
}

bs_tty_available() {
  (exec 3<"$TTY_IN") 2>/dev/null && (exec 4>>"$TTY_OUT") 2>/dev/null
}

bs_compose_files() {
  BS_COMPOSE_FILES=(-f "$DEPLOY_DIR/compose.yaml" -f "$DEPLOY_DIR/compose/gate.yaml")
  if [ -n "${DISRUPTIVE_COMPOSE_OVERRIDE:-}" ]; then
    BS_COMPOSE_FILES+=(-f "$DISRUPTIVE_COMPOSE_OVERRIDE")
  fi
}

# Todo uso do compose passa por aqui: projeto fixo, arquivos copiados para /opt e variáveis em dois arquivos
# fora do repositório (o de segredos só o root lê). O compose nunca recebe segredo por argumento.
bs_compose() {
  local BS_COMPOSE_FILES
  bs_compose_files
  docker compose -p "$PROJECT" --project-directory "$DEPLOY_DIR" \
    --env-file "$ENV_FILE" --env-file "$FIRECRAWL_ENV" "${BS_COMPOSE_FILES[@]}" "$@"
}

# O proxy de saída e a entrada de máquina, em projeto próprio. Só lê o compose.env (sem segredos): nenhum dos dois
# recebe segredo. Os dois arquivos sempre juntos: o compose.launcher.yaml só acrescenta o bots-machine e o rótulo
# de escopo do proxy, e subir um serviço não mexe no outro.
bs_egress() {
  docker compose -p "$EGRESS_PROJECT" --project-directory "$DEPLOY_DIR" --env-file "$ENV_FILE" -f "$EGRESS_FILE" \
    -f "$LAUNCHER_FILE" "$@"
}

# systemd, grupos e serviços do host. Numa árvore de teste (DISRUPTIVE_HOST_ROOT), só com DISRUPTIVE_TEST_SYSTEMD=1,
# que os testes usam com systemctl, getent e groupadd simulados. Uma árvore de teste nunca ativa o systemd do host.
bs_host_systemd() {
  [ -z "$ROOT" ] || [ "${DISRUPTIVE_TEST_SYSTEMD:-0}" = 1 ]
}

# Projetos do Compose com um egress-proxy que não é o deste instalador (por exemplo, subido à mão pelo passo do
# launcher com o projeto padrão). Dois proxies no mesmo escopo deixam o launcher sem saber qual usar.
bs_egress_foreign() {
  docker ps -a --filter label=disruptive.role=egress-proxy --format '{{.Label "com.docker.compose.project"}}' 2>/dev/null |
    awk -v own="$EGRESS_PROJECT" '$0 != own && !seen[$0]++' || true
}

bs_image_exists() {
  [ -n "$(docker image ls -q "$1" 2>/dev/null)" ]
}

# Linha "serviço estado saúde" de cada container do projeto, sem portas nem endereços.
bs_service_states() {
  bs_compose ps -a --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null || true
}

bs_env_value() {
  local file=$1 key=$2
  [ -f "$file" ] || return 0
  sed -n "s/^${key}=//p" "$file" | tail -n 1
}

# ---------------------------------------------------------------------------
# Aplicação
# ---------------------------------------------------------------------------

bs_apply() {
  bs_say ""
  bs_say "Pré-requisitos:"
  bs_prereqs
  if [ "$BS_BLOCKERS" -gt 0 ]; then
    bs_say ""
    bs_say "Parado: $BS_BLOCKERS problema(s) acima. Nada foi alterado nesta etapa."
    BS_RESULT=1
    return 0
  fi

  bs_say ""
  bs_say "Chave mestra:"
  BS_STEP="estado da instalação"
  bs_require_state_paths
  bs_validate_path "$MASTER_KEY" file
  BS_PATH_STATE_KEY=$BS_PATH_STATE
  bs_read_volumes
  if [ "$BS_VOL_PGDATA" = unknown ] || [ "$BS_VOL_NUQ" = unknown ]; then
    printf 'Não consegui listar os volumes do Docker. Sem saber se há dados, não gero chave nem segredos.
' >&2
    printf 'Confira o Docker (sudo systemctl status docker) e rode de novo.
' >&2
    return 1
  fi
  BS_STEP="chave mestra"
  bs_ensure_dir "$CONF_DIR" 700
  bs_master_key
  bs_confirm_offline_copy
  if [ "$BS_KEY_PENDING" = 1 ]; then
    bs_finish
    return 0
  fi

  bs_say ""
  bs_say "Segredos e arquivos do compose:"
  BS_STEP="segredos do compose"
  bs_ensure_dir "$SECRETS_DIR" 700
  bs_compose_secrets
  BS_STEP="arquivos do deploy"
  bs_deploy_files

  bs_say ""
  bs_say "Imagens:"
  BS_STEP="imagens"
  bs_images
  BS_STEP="Vault"
  bs_vault
  bs_operation_units
  BS_STEP="grupo do launcher"
  bs_launcher_group
  BS_STEP="variáveis do compose"
  BS_ORIGIN=$(bs_env_value "$ENV_FILE" BOTS_WEB_ORIGIN)
  bs_write_env

  bs_say ""
  bs_say "Compose:"
  BS_STEP="compose"
  bs_compose_up

  bs_say ""
  bs_say "Conta do dono:"
  BS_STEP="conta do dono"
  bs_owner

  bs_say ""
  bs_say "Ingresso:"
  BS_STEP="ingresso"
  bs_ingress
  BS_STEP="origem da web"
  bs_web_origin
  if [ -z "$ROOT" ] && [ -z "$BS_PENDING" ] && [ "${DISRUPTIVE_SKIP_INGRESS:-0}" != 1 ]; then
    BS_STEP="entrada de atualização pela tailnet"
    systemctl enable --now disruptive-trigger.socket
  fi

  bs_finish
}

bs_prereqs() {
  local cmd
  for cmd in docker od mktemp stat sha256sum; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      bs_block "Falta o comando $cmd." "Rode a etapa de host antes: sudo bash install.sh --host-only"
    fi
  done
  if ! docker compose version >/dev/null 2>&1; then
    bs_block "O Docker Compose v2 não respondeu." "Rode a etapa de host antes: sudo bash install.sh --host-only"
    return 0
  fi
  if [ "${DISRUPTIVE_SKIP_INGRESS:-0}" != 1 ]; then
    for cmd in tailscale python3 curl timeout; do
      if ! command -v "$cmd" >/dev/null 2>&1; then
        bs_block "Falta o comando $cmd, usado pelo ingresso." "Rode a etapa de host antes: sudo bash install.sh --host-only"
      fi
    done
  fi
  if [ ! -f "$BS_DIST/deploy/compose.yaml" ] || [ ! -f "$BS_DIST/deploy/compose/gate.yaml" ] ||
    [ ! -f "$BS_DIST/deploy/egress/compose.egress.yaml" ] || [ ! -f "$BS_DIST/deploy/ingress/gate.ts" ] || [ ! -f "$BS_DIST/deploy/backup/backup.sh" ] ||
    [ ! -f "$BS_DIST/deploy/backup/disruptive-backup.service" ] ||
    [ ! -f "$BS_DIST/deploy/update/update.sh" ] || [ ! -f "$BS_DIST/deploy/update/disruptive-update@.service" ] ||
    [ ! -f "$BS_DIST/deploy/update/trigger.py" ] || [ ! -f "$BS_DIST/deploy/update/disruptive-trigger.socket" ] ||
    [ ! -f "$BS_DIST/deploy/update/disruptive-trigger@.service" ] ||
    [ ! -f "$BS_DIST/deploy/vault/host.ts" ] || [ ! -f "$BS_DIST/deploy/vault/disruptive-vault.socket" ] ||
    [ ! -f "$BS_DIST/deploy/vault/disruptive-vault@.service" ] ||
    [ ! -f "$BS_DIST/deploy/launcher/compose.launcher.yaml" ] || [ ! -f "$BS_DIST/deploy/launcher/Dockerfile" ] ||
    [ ! -f "$BS_DIST/deploy/launcher/disruptive-launcher.service" ] ||
    [ ! -f "$BS_DIST/deploy/backup/disruptive-backup.timer" ]; then
    bs_block "A distribuição está incompleta (deploy/)." "Rode a partir de uma cópia completa do repositório."
  fi
  if [ "$BS_BLOCKERS" = 0 ]; then bs_ok "Docker Compose v2 e arquivos da distribuição"; fi
}

# 32 bytes aleatórios, gerados uma vez. Existente e válida, fica como está; inválida, para tudo. Ausente com
# sinais de uma instalação anterior, também para: a chave perdida só volta da cópia offline.
bs_master_key() {
  local evidence
  if [ "$BS_PATH_STATE_KEY" = present ]; then
    if [ "$(wc -c <"$MASTER_KEY" | tr -d ' ')" != 32 ]; then
      printf '/etc/disruptive/master.key existe mas não tem 32 bytes. Não sobrescrevo: confira o arquivo e a cópia offline.\n' >&2
      return 1
    fi
    if [ "$(bs_mode_of "$MASTER_KEY")" != 600 ]; then
      chmod 600 "$MASTER_KEY"
      bs_done "ajustar /etc/disruptive/master.key para 600"
    fi
    bs_ok "chave mestra já existe (32 bytes, 600); mantida"
    return 0
  fi
  evidence=$(bs_prior_install_evidence)
  if [ -n "$evidence" ]; then
    printf 'A chave mestra não existe, mas há sinais de uma instalação anterior: %s.\n' "$evidence" >&2
    printf 'Não gero outra chave: o que foi cifrado com a antiga ficaria ilegível.\n' >&2
    printf 'Restaure /etc/disruptive/master.key da cópia offline (deploy/bootstrap/README.md, "Restaurar a chave mestra") e rode de novo.\n' >&2
    return 1
  fi
  bs_new_file "$MASTER_KEY" 600 bs_gen_master_key
  if [ "$(wc -c <"$MASTER_KEY" | tr -d ' ')" != 32 ]; then
    printf 'A chave mestra gerada não tem 32 bytes.\n' >&2
    return 1
  fi
  bs_done "gerar a chave mestra em /etc/disruptive/master.key (32 bytes, 600)"
}

# A cópia offline é obrigatória antes do Vault (ADR 0005). A chave só aparece no terminal do dono, nunca no
# stdout ou stderr (que podem estar num log), e a tela é limpa depois. A confirmação é digitar os 8 últimos
# caracteres. Pendente, marca BS_KEY_PENDING.
bs_confirm_offline_copy() {
  { set +x; } 2>/dev/null
  if [ -e "$MASTER_CONFIRMED" ]; then
    if ! bs_marker_matches; then
      printf 'O marcador da cópia offline (/etc/disruptive/master.key.offline-confirmed) é inválido ou não corresponde a esta chave.\n' >&2
      printf 'Confira se a chave é a da sua cópia offline. Se for, apague o marcador e rode de novo para confirmar a cópia.\n' >&2
      return 1
    fi
    if [ "$(bs_mode_of "$MASTER_CONFIRMED")" != 600 ]; then chmod 600 "$MASTER_CONFIRMED"; fi
    bs_ok "cópia offline da chave mestra confirmada para esta chave"
    return 0
  fi
  if ! bs_tty_available; then
    bs_pending "cópia offline da chave mestra: rode num terminal interativo (ssh -t) para ver e confirmar a cópia"
    BS_KEY_PENDING=1
    return 0
  fi

  local answer="" hex="" groups="" i attempts=0
  exec 3<"$TTY_IN" 4>>"$TTY_OUT"
  printf '\n  A seguir aparece a chave mestra do Vault. Sem ela, o Vault não abre depois de uma restauração.\n' >&4
  printf '  Confirme que este terminal é privado: ninguém vendo a tela, sem gravação da sessão\n' >&4
  printf '  (script, asciinema, log do tmux ou do screen) e sem compartilhamento de tela.\n' >&4
  printf '  Digite PRIVADO para mostrar a chave, ou só Enter para deixar para depois: ' >&4
  IFS= read -r -u 3 answer || answer=""
  if [ "$answer" != PRIVADO ]; then
    exec 3<&- 4>&-
    bs_pending "cópia offline da chave mestra: rode de novo num terminal privado e confirme a cópia"
    BS_KEY_PENDING=1
    return 0
  fi

  # Interrompido com a chave na tela, limpa antes de sair.
  trap 'printf "\033[H\033[2J\033[3J" >&4 2>/dev/null; exit 130' INT TERM HUP
  hex=$(od -An -tx1 -v "$MASTER_KEY" | tr -d ' \n')
  for i in 0 16 32 48; do
    groups="${groups}    ${hex:$i:4} ${hex:$((i + 4)):4} ${hex:$((i + 8)):4} ${hex:$((i + 12)):4}"$'\n'
  done
  printf '\n  Chave mestra (64 caracteres hexadecimais, em grupos de 4):\n\n%s\n' "$groups" >&4
  printf '  Copie para papel ou para um pendrive guardado fora da VPS. Não salve em nuvem nem no PC de uso diário.\n' >&4
  groups=""
  while [ "$attempts" -lt 3 ]; do
    printf '  Para confirmar, digite os 8 últimos caracteres (os dois últimos grupos, sem espaço; não aparecem): ' >&4
    IFS= read -r -s -u 3 answer || answer=""
    printf '\n' >&4
    answer=${answer// /}
    if [ -n "$answer" ] && [ "$answer" = "${hex: -8}" ]; then break; fi
    attempts=$((attempts + 1))
    answer=""
    printf '  Não confere.\n' >&4
  done
  # Limpa a tela e o histórico de rolagem do terminal.
  printf '\033[H\033[2J\033[3J' >&4
  trap - INT TERM HUP
  exec 3<&- 4>&-
  if [ "$attempts" -ge 3 ]; then
    hex=""
    bs_pending "cópia offline da chave mestra: a confirmação não conferiu; rode de novo"
    BS_KEY_PENDING=1
    return 0
  fi
  hex=""
  answer=""
  bs_new_file "$MASTER_CONFIRMED" 600 bs_gen_confirmation
  bs_done "cópia offline da chave mestra confirmada pelo dono"
}

# Senha do Postgres, URL do banco e senha interna do Firecrawl: geradas uma vez, nunca sobrescritas.
# Existentes, precisam estar no formato (e a URL, bater com a senha): senão param tudo, sem regravar.
# Um volume já existente sem a senha que o criou não ganha senha nova: isso trancaria os dados.
bs_compose_secrets() {
  # Primeiro confere tudo o que existe; só depois gera o que falta. Um problema não deixa nada pela metade.
  if [ -e "$PG_FILE" ] && ! bs_pg_valid; then
    printf '/etc/disruptive/secrets/postgres-password está vazio ou fora do formato. Não regravo: restaure do backup.\n' >&2
    return 1
  fi
  if [ ! -e "$PG_FILE" ] && [ -e "$URL_FILE" ]; then
    printf 'A URL do banco existe sem a senha do Postgres. Não gero outra senha: restaure postgres-password do backup.\n' >&2
    return 1
  fi
  if [ -e "$URL_FILE" ] && ! bs_url_matches; then
    printf '/etc/disruptive/secrets/database-url não corresponde à senha do Postgres. Não regravo: confira os dois arquivos.\n' >&2
    return 1
  fi
  if [ ! -e "$PG_FILE" ] && [ "$BS_VOL_PGDATA" != absent ]; then
    printf 'O volume do banco (%s_pgdata) existe, mas /etc/disruptive/secrets/postgres-password sumiu. Não gero outra senha: os dados ficariam trancados.\n' \
      "$PROJECT" >&2
    printf 'Restaure o arquivo do backup e rode de novo.\n' >&2
    return 1
  fi
  if [ -e "$FIRECRAWL_ENV" ] && ! bs_firecrawl_valid; then
    printf '/etc/disruptive/secrets/firecrawl.env está vazio ou fora do formato. Não regravo: restaure do backup.\n' >&2
    return 1
  fi
  if [ -e "$VAPID_FILE" ] && ! bs_vapid_valid; then
    printf '/etc/disruptive/secrets/vapid-private-key está vazio ou fora do formato. Não regravo: restaure do backup.\n' >&2
    return 1
  fi
  if [ ! -e "$FIRECRAWL_ENV" ] && [ "$BS_VOL_NUQ" != absent ]; then
    printf 'O volume da fila do Firecrawl (%s_firecrawl-nuq) existe, mas a senha interna sumiu. Não gero outra.\n' \
      "$PROJECT" >&2
    return 1
  fi

  if [ -e "$PG_FILE" ]; then
    bs_ok "senha do Postgres mantida"
  else
    bs_new_file "$PG_FILE" 644 bs_gen_pg_password
    bs_done "gerar a senha do Postgres"
  fi
  if [ -e "$URL_FILE" ]; then
    bs_ok "URL do banco mantida"
  else
    bs_new_file "$URL_FILE" 644 bs_gen_database_url
    bs_done "gravar a URL do banco"
  fi
  # O compose monta os arquivos, não a pasta: a pasta é 0700 e os dois arquivos, legíveis pelo usuário do container.
  if [ "$(bs_mode_of "$PG_FILE")" != 644 ]; then chmod 644 "$PG_FILE"; fi
  if [ "$(bs_mode_of "$URL_FILE")" != 644 ]; then chmod 644 "$URL_FILE"; fi

  if [ -e "$FIRECRAWL_ENV" ]; then
    if [ "$(bs_mode_of "$FIRECRAWL_ENV")" != 600 ]; then chmod 600 "$FIRECRAWL_ENV"; fi
    bs_ok "senha interna do Firecrawl mantida"
  else
    bs_new_file "$FIRECRAWL_ENV" 600 bs_gen_firecrawl_env
    bs_done "gerar a senha interna do Firecrawl"
  fi
  if [ -e "$VAPID_FILE" ]; then
    bs_ok "chave privada VAPID mantida"
  else
    bs_new_file "$VAPID_FILE" 644 bs_gen_vapid_key
    bs_done "gerar a chave privada VAPID"
  fi
  if [ "$(bs_mode_of "$VAPID_FILE")" != 644 ]; then chmod 644 "$VAPID_FILE"; fi
}

# O compose roda de /opt/disruptive, não da cópia do repositório: apagar ou mover o clone não derruba nada.
bs_deploy_files() {
  local src dest dir
  bs_ensure_dir "$DEPLOY_DIR" 755
  for dir in compose egress ingress backup update vault launcher; do bs_ensure_dir "$DEPLOY_DIR/$dir" 755; done
  for src in compose.yaml compose/gate.yaml egress/compose.egress.yaml launcher/compose.launcher.yaml ingress/gate.ts backup/backup.sh update/update.sh update/trigger.py vault/host.ts; do
    dest="$DEPLOY_DIR/$src"
    if ! bs_validate_path "$dest" file; then
      printf '%s. Nada foi alterado.\n' "$BS_PROBLEM" >&2
      return 1
    fi
    if [ "$BS_PATH_STATE" = present ] && cmp -s "$BS_DIST/deploy/$src" "$dest"; then continue; fi
    # Temporário novo (mktemp), nunca um nome fixo que alguém possa ter trocado por um link.
    BS_TMP=$(mktemp "$(dirname "$dest")/.tmp.XXXXXX")
    cat -- "$BS_DIST/deploy/$src" >"$BS_TMP"
    chmod 644 "$BS_TMP"
    mv -f -- "$BS_TMP" "$dest"
    BS_TMP=""
    bs_done "copiar deploy/$src para /opt/disruptive/$src"
  done
  bs_ok "arquivos do deploy em /opt/disruptive"
}

bs_vault_checksum() (
  cd "$DEPLOY_DIR/vault" || exit 1
  sha256sum bun && printf '# %s\n' "$1"
)

# Índice OCI do Docker Hub (linux/amd64 e linux/arm64). Ao atualizar o Bun, confira
# o digest do índice da nova tag. A troca invalida também o cache do binário no host.
bs_vault() {
  [ -z "$ROOT" ] || return 0
  local -r image='oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643'
  local runtime="$DEPLOY_DIR/vault/bun" checksum="$DEPLOY_DIR/vault/bun.sha256"
  # Não execute o binário existente para validar a versão. A segunda linha vincula o hash à imagem.
  if [ ! -x "$runtime" ] || [ ! -f "$checksum" ] ||
    ! bs_vault_checksum "$image" | cmp -s - "$checksum"; then
    docker image inspect "$image" >/dev/null 2>&1 || docker pull --quiet "$image" >/dev/null
    BS_TMP=$(mktemp "$DEPLOY_DIR/vault/.bun.XXXXXXXX")
    docker run --pull=never --rm --network none --entrypoint /bin/cat "$image" /usr/local/bin/bun >"$BS_TMP"
    chmod 755 "$BS_TMP"
    [ "$("$BS_TMP" --version)" = 1.4.5 ] || return 1
    mv -T -- "$BS_TMP" "$runtime"
    BS_TMP=$(mktemp "$DEPLOY_DIR/vault/.sha256.XXXXXXXX")
    bs_vault_checksum "$image" >"$BS_TMP"
    chmod 644 "$BS_TMP"
    mv -T -- "$BS_TMP" "$checksum"
    BS_TMP=""
  fi
  getent group disruptive-vault >/dev/null || groupadd --system disruptive-vault
  BS_VAULT_GID=$(getent group disruptive-vault | cut -d: -f3)
  [[ "$BS_VAULT_GID" =~ ^[1-9][0-9]*$ ]]
}

bs_operation_units() {
  local units="$ROOT/etc/systemd/system" unit src
  mkdir -p "$units"
  for src in backup/disruptive-backup.service backup/disruptive-backup.timer update/disruptive-update@.service \
    update/disruptive-trigger.socket update/disruptive-trigger@.service vault/disruptive-vault.socket vault/disruptive-vault@.service; do
    unit=${src##*/}
    if ! cmp -s "$BS_DIST/deploy/$src" "$units/$unit"; then
      BS_TMP=$(mktemp "$units/.backup.XXXXXXXX")
      install -m 644 "$BS_DIST/deploy/$src" "$BS_TMP"
      mv -T -- "$BS_TMP" "$units/$unit"
      BS_TMP=""
    fi
  done
  # Uma árvore de teste nunca deve ativar o systemd do host.
  if bs_host_systemd; then
    systemctl daemon-reload
    systemctl enable --now disruptive-vault.socket
    systemctl enable --now disruptive-backup.timer
  fi
  bs_ok "backup diário às 04h em America/Sao_Paulo"
}

bs_version() {
  if [ -n "${DISRUPTIVE_VERSION:-}" ]; then
    BS_VERSION=$DISRUPTIVE_VERSION
  elif command -v git >/dev/null 2>&1 &&
    BS_VERSION=$(git -c safe.directory="$BS_DIST" -C "$BS_DIST" describe --always --dirty --abbrev=12 2>/dev/null); then
    # O clone costuma ser de outro usuário e o instalador roda como root: daí o safe.directory só deste comando.
    case $BS_VERSION in
      *-dirty) bs_warn "a distribuição tem mudanças locais; a imagem $BS_VERSION não é reconstruída se elas mudarem" ;;
    esac
  else
    BS_VERSION=""
  fi
  case $BS_VERSION in
    '' | *[!A-Za-z0-9._-]*)
      printf 'Não consegui definir a versão (DISRUPTIVE_VERSION ou o commit da distribuição).\n' >&2
      return 1
      ;;
  esac
}

# Sem imagens publicadas, as do disruptive são construídas desta distribuição, uma vez por versão.
bs_images() {
  bs_version
  BS_SERVER_IMAGE=${BOTS_SERVER_IMAGE:-disruptive-bots-server:$BS_VERSION}
  BS_RUNNER_IMAGE=${RUNNER_IMAGE:-disruptive-runner:$BS_VERSION}
  # O proxy de saída (egress-proxy e egress-server) usa a mesma imagem. Construída aqui e fixada no compose.env, ela
  # não muda com o DISRUPTIVE_VERSION das atualizações por tag, que só trocam o bots-server e o runner.
  BS_EGRESS_IMAGE=${EGRESS_PROXY_IMAGE:-disruptive-egress-proxy:$BS_VERSION}
  # Entrada de máquina (issue #344). A mesma imagem leva o binário do launcher, extraído para o host.
  BS_MACHINE_IMAGE=${BOTS_MACHINE_IMAGE:-disruptive-bots-machine:$BS_VERSION}
  bs_build_image bots-server "$BS_SERVER_IMAGE" "${BOTS_SERVER_IMAGE:-}"
  bs_build_image runner "$BS_RUNNER_IMAGE" "${RUNNER_IMAGE:-}"
  bs_build_image egress-proxy "$BS_EGRESS_IMAGE" "${EGRESS_PROXY_IMAGE:-}"
  bs_build_image bots-machine "$BS_MACHINE_IMAGE" "${BOTS_MACHINE_IMAGE:-}" deploy/launcher/Dockerfile
}

bs_build_image() {
  local app=$1 image=$2 override=$3 dockerfile=${4:-apps/$1/Dockerfile}
  if bs_image_exists "$image"; then
    bs_ok "imagem do $app pronta ($image)"
    return 0
  fi
  if [ -n "$override" ]; then
    docker pull --quiet "$image" >/dev/null
    bs_done "baixar a imagem do $app ($image)"
    return 0
  fi
  bs_say "  ...    construindo a imagem do $app (pode levar alguns minutos)"
  docker build --quiet -f "$BS_DIST/$dockerfile" -t "$image" "$BS_DIST" >/dev/null
  bs_done "construir a imagem do $app ($image)"
}

# Variáveis sem segredo do compose. Reescrito a cada execução a partir do que a instalação sabe.
bs_write_env() {
  if ! bs_validate_path "$ENV_FILE" file; then
    printf '%s. Nada foi alterado.\n' "$BS_PROBLEM" >&2
    return 1
  fi
  BS_TMP=$(mktemp "$CONF_DIR/.tmp.XXXXXX")
  local tmp=$BS_TMP
  {
    printf '# Gerado pelo install.sh. Os segredos ficam em secrets/.\n'
    printf 'DISRUPTIVE_VERSION=%s\n' "$BS_VERSION"
    printf 'BOTS_SERVER_IMAGE=%s\n' "$BS_SERVER_IMAGE"
    if [ -n "$BS_VAULT_GID" ]; then printf 'DISRUPTIVE_VAULT_GID=%s\n' "$BS_VAULT_GID"; fi
    printf 'RUNNER_IMAGE=%s\n' "$BS_RUNNER_IMAGE"
    printf 'EGRESS_PROXY_IMAGE=%s\n' "$BS_EGRESS_IMAGE"
    printf 'BOTS_MACHINE_IMAGE=%s\n' "$BS_MACHINE_IMAGE"
    printf 'LAUNCHER_SOCKET_GID=%s\n' "$BS_LAUNCHER_GID"
    printf 'DISRUPTIVE_SECRETS_DIR=%s\n' "$SECRETS_DIR"
    printf 'DISRUPTIVE_HTTP_PORT=%s\n' "$HTTP_PORT"
    printf 'DISRUPTIVE_GATE_PORT=%s\n' "$GATE_PORT"
    printf 'DISRUPTIVE_GATE_FILE=%s\n' "$DEPLOY_DIR/ingress/gate.ts"
    printf 'BOTS_WEB_ORIGIN=%s\n' "$BS_ORIGIN"
  } >"$tmp"
  chmod 600 "$tmp"
  if [ "$BS_PATH_STATE" = present ] && cmp -s "$tmp" "$ENV_FILE"; then
    rm -f -- "$tmp"
    BS_TMP=""
    bs_ok "variáveis do compose em dia"
    return 0
  fi
  mv -f -- "$tmp" "$ENV_FILE"
  BS_TMP=""
  bs_done "gravar /etc/disruptive/compose.env"
}

bs_compose_up() {
  bs_compose --profile runner config --quiet
  bs_egress config --quiet
  bs_ok "compose válido (principal, proxy de saída e entrada de máquina)"
  bs_egress_up
  # O launcher só sobe depois do Vault (bs_operation_units) e do proxy de saída saudável.
  bs_launcher
  if ! bs_compose up -d --wait --wait-timeout 600 >/dev/null; then
    bs_service_states >&2
    printf 'O compose não ficou saudável. Os volumes foram mantidos.\n' >&2
    return 1
  fi
  bs_done "compose de pé e saudável (bots-server, Postgres, Firecrawl e gate)"
  if [ -n "$(bs_compose ps -a -q runner 2>/dev/null)" ]; then
    printf 'Há um container do runner no projeto; o runner só deve existir como imagem.\n' >&2
    return 1
  fi
  bs_ok "runner preparado só como imagem"
  bs_machine_up
}

# O proxy de saída sobe antes do compose principal: o Firecrawl e o Playwright só saem pela rede crawl-proxy através
# dele. Rodar de novo só recria o container se a imagem ou o arquivo mudaram.
bs_egress_up() {
  local foreign
  foreign=$(bs_egress_foreign)
  if [ -n "$foreign" ]; then
    printf 'Há um egress-proxy em outro projeto do Compose (%s). Dois proxies confundem o launcher.\n' \
      "$(printf '%s' "$foreign" | tr '\n' ' ' | sed 's/ $//')" >&2
    printf 'Remova-o (docker compose -p <projeto> down) e suba o launcher com -p %s (deploy/launcher/README.md).\n' \
      "$EGRESS_PROJECT" >&2
    return 1
  fi
  if ! bs_egress up -d --wait --wait-timeout 300 egress-proxy >/dev/null; then
    bs_egress ps -a --format '{{.Service}} {{.State}} {{.Health}}' >&2 2>/dev/null || true
    printf 'O proxy de saída não ficou saudável. Sem ele o Firecrawl fica sem internet.\n' >&2
    return 1
  fi
  bs_done "proxy de saída de pé e saudável (egress-proxy, rede crawl-proxy)"
}

# Grupo dono do socket do launcher (0660). A entrada de máquina o recebe por group_add; nunca o grupo do Docker.
# Numa árvore de teste sem systemd, um gid neutro só para o compose validar.
bs_launcher_group() {
  if bs_host_systemd; then
    getent group disruptive-launcher >/dev/null || groupadd --system disruptive-launcher
    BS_LAUNCHER_GID=$(getent group disruptive-launcher | cut -d: -f3)
  else
    BS_LAUNCHER_GID=65534
  fi
  [[ "$BS_LAUNCHER_GID" =~ ^[1-9][0-9]*$ ]]
}

# Launcher restrito no host (issue #344): binário extraído da imagem da entrada de máquina (a mesma versão), unidade
# systemd e /etc/disruptive/launcher.env, sem segredos. Repetir só reinicia o launcher se algo mudou.
bs_launcher() {
  bs_ensure_dir "$LAUNCHER_DIR" 755
  bs_launcher_binary
  bs_launcher_env
  bs_launcher_unit
  if ! bs_host_systemd; then
    bs_warn "launcher instalado, mas não iniciado (árvore de teste sem systemd)"
    return 0
  fi
  systemctl daemon-reload
  systemctl enable --quiet disruptive-launcher
  if [ "$BS_LAUNCHER_CHANGED" = 1 ]; then
    systemctl restart disruptive-launcher
  else
    systemctl start disruptive-launcher
  fi
  if ! bs_launcher_ready; then
    printf 'O launcher não ficou ativo. Confira: sudo journalctl -u disruptive-launcher -n 50\n' >&2
    return 1
  fi
  bs_done "launcher ativo (disruptive-launcher.service), depois do Vault e do proxy de saída"
}

bs_launcher_ready() {
  local waited=0 limit=${DISRUPTIVE_LAUNCHER_WAIT:-30}
  while :; do
    # O socket só aparece depois da primeira reconciliação. Numa árvore de teste, basta o serviço ativo.
    if systemctl is-active --quiet disruptive-launcher && { [ -n "$ROOT" ] || [ -S "$LAUNCHER_SOCKET" ]; }; then
      return 0
    fi
    [ "$waited" -lt "$limit" ] || return 1
    sleep 1
    waited=$((waited + 1))
  done
}

bs_launcher_binary() {
  BS_TMP=$(mktemp "$LAUNCHER_DIR/.launcher.XXXXXXXX")
  docker run --pull=never --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    --entrypoint /bin/cat "$BS_MACHINE_IMAGE" /opt/disruptive-launcher/disruptive-launcher >"$BS_TMP"
  if [ ! -s "$BS_TMP" ]; then
    printf 'A imagem %s não tem o binário do launcher.\n' "$BS_MACHINE_IMAGE" >&2
    return 1
  fi
  if [ -f "$LAUNCHER_BIN" ] && cmp -s "$BS_TMP" "$LAUNCHER_BIN"; then
    rm -f -- "$BS_TMP"
    BS_TMP=""
    bs_ok "binário do launcher em dia"
    return 0
  fi
  chmod 755 "$BS_TMP"
  mv -T -- "$BS_TMP" "$LAUNCHER_BIN"
  BS_TMP=""
  BS_LAUNCHER_CHANGED=1
  bs_done "instalar o binário do launcher em /usr/local/lib/disruptive"
}

# Sem segredos: as credenciais de cada instância nascem na entrada de máquina e nunca passam por aqui.
bs_launcher_env() {
  BS_TMP=$(mktemp "$CONF_DIR/.tmp.XXXXXX")
  {
    printf '# Gerado pelo install.sh (issue #344). Sem segredos. O atualizador troca LAUNCHER_RUNNER_IMAGE.\n'
    printf 'LAUNCHER_RUNNER_IMAGE=%s\n' "$BS_RUNNER_IMAGE"
    printf 'LAUNCHER_SOCKET_GID=%s\n' "$BS_LAUNCHER_GID"
  } >"$BS_TMP"
  chmod 600 "$BS_TMP"
  if [ -f "$LAUNCHER_ENV" ] && cmp -s "$BS_TMP" "$LAUNCHER_ENV"; then
    rm -f -- "$BS_TMP"
    BS_TMP=""
    bs_ok "launcher.env em dia"
    return 0
  fi
  mv -T -- "$BS_TMP" "$LAUNCHER_ENV"
  BS_TMP=""
  BS_LAUNCHER_CHANGED=1
  bs_done "gravar /etc/disruptive/launcher.env"
}

bs_launcher_unit() {
  mkdir -p -- "$(dirname "$LAUNCHER_UNIT")"
  if cmp -s "$BS_DIST/deploy/launcher/disruptive-launcher.service" "$LAUNCHER_UNIT"; then return 0; fi
  BS_TMP=$(mktemp "$(dirname "$LAUNCHER_UNIT")/.launcher.XXXXXXXX")
  install -m 644 "$BS_DIST/deploy/launcher/disruptive-launcher.service" "$BS_TMP"
  mv -T -- "$BS_TMP" "$LAUNCHER_UNIT"
  BS_TMP=""
  BS_LAUNCHER_CHANGED=1
  bs_done "instalar a unidade disruptive-launcher.service"
}

# Entrada de máquina (bots-machine) no projeto do proxy, com o volume machine-control compartilhado com o
# bots-server. Sobe por último: precisa do launcher ativo e do bots-server de pé.
bs_machine_up() {
  if ! bs_host_systemd; then
    bs_warn "entrada de máquina não iniciada (árvore de teste sem systemd e sem launcher)"
    return 0
  fi
  if ! bs_egress up -d --wait --wait-timeout 300 bots-machine >/dev/null; then
    bs_egress ps -a --format '{{.Service}} {{.State}} {{.Health}}' >&2 2>/dev/null || true
    printf 'A entrada de máquina (bots-machine) não ficou saudável. Sem ela nenhum bot sobe.\n' >&2
    return 1
  fi
  bs_done "entrada de máquina de pé e saudável (bots-machine)"
}

# bootstrap-owner: 0 criado, 3 já existia (sucesso), 2 entrada inválida ou cancelada, 1 falha.
# Primeiro uma sonda sem entrada: com dono, o comando sai com 3 antes de ler qualquer coisa.
bs_owner() {
  local code=0
  bs_compose exec -T bots-server bun bootstrap-owner.js </dev/null >/dev/null 2>&1 || code=$?
  case $code in
    3)
      bs_ok "conta do dono já existe; nada alterado"
      return 0
      ;;
    2) ;;
    *)
      printf 'O bootstrap da conta falhou (código %s). Nada foi alterado na conta.\n' "$code" >&2
      return 1
      ;;
  esac

  code=0
  if [ -n "${DISRUPTIVE_OWNER_INPUT_FILE:-}" ]; then
    bs_compose exec -T bots-server bun bootstrap-owner.js <"$DISRUPTIVE_OWNER_INPUT_FILE" >/dev/null 2>&1 || code=$?
  elif bs_tty_available; then
    printf '\n  Crie a conta do dono. E-mail e senha não aparecem na tela nem ficam no histórico.\n' >>"$TTY_OUT"
    bs_compose exec bots-server bun bootstrap-owner.js <"$TTY_IN" >>"$TTY_OUT" 2>>"$TTY_OUT" || code=$?
  else
    bs_pending "conta do dono: rode de novo num terminal interativo (ssh -t)"
    return 0
  fi
  case $code in
    0) bs_done "conta do dono criada" ;;
    3) bs_ok "conta do dono já existe; nada alterado" ;;
    2) bs_pending "conta do dono: entrada inválida ou cancelada; rode de novo" ;;
    *)
      printf 'O bootstrap da conta falhou (código %s). Nada foi alterado na conta.\n' "$code" >&2
      return 1
      ;;
  esac
}

# ingress.sh: 0 pronto, 3 tailnet sem autorização, 4 Funnel pendente, outro código é erro.
bs_ingress() {
  if [ "${DISRUPTIVE_SKIP_INGRESS:-0}" = 1 ]; then
    bs_warn "ingresso pulado (DISRUPTIVE_SKIP_INGRESS=1, só para testes)"
    return 0
  fi
  local code=0
  bash "$INGRESS_SCRIPT" || code=$?
  case $code in
    0) bs_ok "Serve privado e Funnel de webhooks prontos" ;;
    3) bs_pending "tailnet: autorize o nó (veja as instruções do ingresso acima) e rode de novo" ;;
    4) bs_pending "Funnel de webhooks: siga as instruções do ingresso acima e rode de novo (a aplicação já está privada)" ;;
    *)
      printf 'O ingresso falhou (código %s). A aplicação segue só em 127.0.0.1.\n' "$code" >&2
      return 1
      ;;
  esac
}

# Origem HTTPS exata do Serve: https://<nome MagicDNS do nó>. Nunca é impressa (identifica a tailnet).
bs_read_origin() {
  if [ "${DISRUPTIVE_SKIP_INGRESS:-0}" = 1 ]; then
    printf '%s' "${DISRUPTIVE_TEST_WEB_ORIGIN:-}"
    return 0
  fi
  timeout 30 tailscale status --json 2>/dev/null | python3 -I -c '
import json, re, sys
try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)
if not isinstance(data, dict) or data.get("BackendState") != "Running":
    sys.exit(0)
me = data.get("Self")
name = me.get("DNSName") if isinstance(me, dict) else None
if not isinstance(name, str):
    sys.exit(0)
name = name.rstrip(".").lower()
label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
if len(name) <= 253 and re.fullmatch(label + r"(?:\." + label + r")+", name):
    print("https://" + name, end="")
' || true
}

bs_web_origin() {
  local origin
  origin=$(bs_read_origin)
  case $origin in
    https://*) ;;
    *)
      if [ -n "$BS_ORIGIN" ]; then
        bs_ok "BOTS_WEB_ORIGIN mantida (tailnet indisponível agora)"
      else
        bs_pending "BOTS_WEB_ORIGIN: sem a tailnet ativa, o login web fica fechado; rode de novo depois de autorizar o nó"
      fi
      return 0
      ;;
  esac
  if [ "$origin" = "$BS_ORIGIN" ]; then
    bs_ok "BOTS_WEB_ORIGIN em dia (origem HTTPS do Serve)"
    return 0
  fi
  BS_ORIGIN=$origin
  bs_write_env
  if ! bs_compose up -d --wait --wait-timeout 300 bots-server >/dev/null; then
    bs_service_states >&2
    printf 'O bots-server não voltou saudável com a nova origem.\n' >&2
    return 1
  fi
  bs_done "BOTS_WEB_ORIGIN com a origem HTTPS do Serve; bots-server recriado"
}

bs_finish() {
  bs_say ""
  if [ -n "$BS_PENDING" ]; then
    bs_say "Instalação incompleta. Falta:"
    printf '%s' "$BS_PENDING" | sed 's/^/  - /'
    bs_say "Nada foi perdido: rode de novo para retomar (sudo bash install.sh). Chave, segredos e volumes ficam como estão."
    BS_RESULT=$BS_EXIT_PENDING
    return 0
  fi
  bs_say "Pronto. Acesse a aplicação pelo endereço do Serve (tailscale serve status), só de dentro da tailnet."
  bs_say "Antes de fechar esta sessão, abra uma segunda sessão SSH e confirme que ela entra."
  return 0
}

# ---------------------------------------------------------------------------
# Verificação (somente leitura)
# ---------------------------------------------------------------------------

bs_check() {
  bs_say ""
  bs_say "Chave mestra e segredos:"
  bs_check_state

  bs_say ""
  bs_say "Compose, conta e ingresso:"
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    BS_DOCKER=1
  fi
  bs_plan "garantir o timer diário de backup às 04h em America/Sao_Paulo"
  if bs_host_systemd && ! getent group disruptive-launcher >/dev/null 2>&1; then
    bs_plan "criar o grupo disruptive-launcher (dono do socket do launcher)"
  fi
  bs_check_runtime

  bs_say ""
  if [ "$BS_BLOCKERS" -gt 0 ]; then
    bs_say "Parado: $BS_BLOCKERS problema(s) acima. Nada foi alterado."
    BS_RESULT=1
    return 0
  fi
  bs_say "Verificação concluída. Para aplicar tudo: sudo bash install.sh"
  return 0
}

bs_check_state() {
  local path bad=0
  # Nada de ler, nem de seguir, caminhos com problema.
  while IFS= read -r path; do
    if ! bs_validate_path "$path" dir; then
      bs_block "$BS_PROBLEM." "Corrija e rode de novo. Nada foi alterado."
      bad=1
    fi
  done < <(bs_state_dirs)
  while IFS= read -r path; do
    if ! bs_validate_path "$path" file; then
      bs_block "$BS_PROBLEM." "Corrija e rode de novo. Nada foi alterado."
      bad=1
    fi
  done < <(bs_state_files)
  if [ "$bad" = 1 ]; then return 0; fi

  if [ ! -d "$CONF_DIR" ]; then
    bs_plan "criar /etc/disruptive (700)"
  elif [ "$(bs_mode_of "$CONF_DIR")" != 700 ]; then
    bs_plan "ajustar /etc/disruptive para 700"
  else
    bs_ok "/etc/disruptive (700)"
  fi

  bs_read_volumes
  if [ "$BS_VOL_PGDATA" = unknown ] || [ "$BS_VOL_NUQ" = unknown ]; then
    bs_block "Não consegui listar os volumes do Docker." "Sem saber se há dados, a instalação não gera chave nem segredos. Confira o Docker."
  fi

  local evidence
  if [ ! -e "$MASTER_KEY" ]; then
    evidence=$(bs_prior_install_evidence)
    if [ -n "$evidence" ]; then
      bs_block "A chave mestra não existe, mas há sinais de uma instalação anterior: $evidence." \
        "Restaure /etc/disruptive/master.key da cópia offline (deploy/bootstrap/README.md). Não será gerada outra."
    else
      bs_plan "gerar a chave mestra (32 bytes, 600) e pedir a cópia offline ao dono"
    fi
  elif [ "$(wc -c <"$MASTER_KEY" | tr -d ' ')" != 32 ]; then
    bs_block "/etc/disruptive/master.key não tem 32 bytes." "Não será sobrescrita: confira o arquivo e a cópia offline."
  else
    if [ "$(bs_mode_of "$MASTER_KEY")" != 600 ]; then
      bs_plan "ajustar /etc/disruptive/master.key para 600"
    else
      bs_ok "chave mestra (32 bytes, 600)"
    fi
    if [ ! -e "$MASTER_CONFIRMED" ]; then
      bs_plan "pedir a cópia offline da chave mestra num terminal privado"
    elif bs_marker_matches; then
      bs_ok "cópia offline confirmada para esta chave"
    else
      bs_block "O marcador da cópia offline é inválido ou não corresponde à chave." \
        "Se a chave for a da sua cópia offline, apague o marcador e rode de novo para confirmar."
    fi
  fi

  if [ ! -e "$PG_FILE" ]; then
    if [ -e "$URL_FILE" ]; then
      bs_block "A URL do banco existe sem a senha do Postgres." "Restaure postgres-password do backup."
    elif [ "$BS_VOL_PGDATA" = present ]; then
      bs_block "O volume do banco existe sem a senha em /etc/disruptive/secrets." "Restaure o arquivo do backup antes de rodar."
    else
      bs_plan "gerar a senha do Postgres e a URL do banco"
    fi
  elif ! bs_pg_valid; then
    bs_block "A senha do Postgres está vazia ou fora do formato." "Restaure do backup; não será regravada."
  elif [ ! -e "$URL_FILE" ]; then
    bs_plan "gravar a URL do banco"
  elif ! bs_url_matches; then
    bs_block "A URL do banco não corresponde à senha do Postgres." "Confira os dois arquivos; não serão regravados."
  else
    bs_ok "senha do Postgres e URL do banco"
  fi

  if [ ! -e "$FIRECRAWL_ENV" ]; then
    if [ "$BS_VOL_NUQ" = present ]; then
      bs_block "O volume da fila do Firecrawl existe sem a senha interna." "Restaure secrets/firecrawl.env do backup."
    else
      bs_plan "gerar a senha interna do Firecrawl"
    fi
  elif ! bs_firecrawl_valid; then
    bs_block "secrets/firecrawl.env está vazio ou fora do formato." "Restaure do backup; não será regravado."
  else
    bs_ok "senha interna do Firecrawl"
  fi

  if [ ! -e "$VAPID_FILE" ]; then
    bs_plan "gerar a chave privada VAPID"
  elif ! bs_vapid_valid; then
    bs_block "secrets/vapid-private-key está vazio ou fora do formato." "Restaure do backup; não será regravado."
  else
    bs_ok "chave privada VAPID"
  fi
}

bs_check_runtime() {
  if [ "$BS_BLOCKERS" -gt 0 ]; then return 0; fi
  if [ "$BS_DOCKER" != 1 ]; then
    bs_plan "construir as imagens, subir o compose, criar a conta do dono e configurar o ingresso"
    return 0
  fi
  if [ ! -f "$ENV_FILE" ] || [ ! -f "$FIRECRAWL_ENV" ] || [ ! -f "$DEPLOY_DIR/compose.yaml" ] ||
    [ ! -f "$DEPLOY_DIR/compose/gate.yaml" ] || [ ! -f "$EGRESS_FILE" ] || [ ! -f "$LAUNCHER_FILE" ]; then
    bs_plan "copiar o deploy, construir as imagens e subir o compose"
    bs_plan "criar a conta do dono e configurar o ingresso"
    return 0
  fi
  local image
  for image in "$(bs_env_value "$ENV_FILE" BOTS_SERVER_IMAGE)" "$(bs_env_value "$ENV_FILE" RUNNER_IMAGE)" \
    "$(bs_env_value "$ENV_FILE" EGRESS_PROXY_IMAGE)" "$(bs_env_value "$ENV_FILE" BOTS_MACHINE_IMAGE)"; do
    if [ -n "$image" ] && bs_image_exists "$image"; then bs_ok "imagem $image"; else bs_plan "preparar a imagem ${image:-do disruptive}"; fi
  done
  local states server gate proxy foreign
  foreign=$(bs_egress_foreign)
  if [ -n "$foreign" ]; then
    bs_block "Há um egress-proxy em outro projeto do Compose ($(printf '%s' "$foreign" | tr '\n' ' ' | sed 's/ $//'))." \
      "Remova-o e suba o launcher com -p $EGRESS_PROJECT (deploy/launcher/README.md)."
  fi
  local egress_states machine
  egress_states=$(bs_egress ps -a --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null || true)
  proxy=$(printf '%s\n' "$egress_states" | awk '$1 == "egress-proxy" { print $2, $3 }')
  machine=$(printf '%s\n' "$egress_states" | awk '$1 == "bots-machine" { print $2, $3 }')
  if [ "$proxy" = "running healthy" ]; then bs_ok "proxy de saída saudável"; else bs_plan "subir o proxy de saída antes do Firecrawl"; fi
  if bs_host_systemd && [ -f "$LAUNCHER_BIN" ] && [ -f "$LAUNCHER_ENV" ] && systemctl is-active --quiet disruptive-launcher; then
    bs_ok "launcher ativo"
  else
    bs_plan "instalar e subir o launcher (depois do Vault e do proxy de saída)"
  fi
  if [ "$machine" = "running healthy" ]; then bs_ok "entrada de máquina saudável"; else bs_plan "subir a entrada de máquina (bots-machine)"; fi
  states=$(bs_service_states)
  server=$(printf '%s\n' "$states" | awk '$1 == "bots-server" { print $2, $3 }')
  gate=$(printf '%s\n' "$states" | awk '$1 == "ingress-gate" { print $2, $3 }')
  if [ "$server" = "running healthy" ]; then bs_ok "bots-server saudável"; else bs_plan "subir o compose"; fi
  if [ "$gate" = "running healthy" ]; then bs_ok "destino do Funnel (gate) saudável"; else bs_plan "subir o destino do Funnel (gate)"; fi
  if [ -n "$(bs_env_value "$ENV_FILE" BOTS_WEB_ORIGIN)" ]; then
    bs_ok "BOTS_WEB_ORIGIN definida"
  else
    bs_plan "definir BOTS_WEB_ORIGIN com a origem HTTPS do Serve"
  fi
  if [ "$server" = "running healthy" ]; then
    # Com o servidor saudável as migrações já estão aplicadas: a sonda só lê. Sem entrada, sai com 3 se há dono.
    local code=0
    bs_compose exec -T bots-server bun bootstrap-owner.js </dev/null >/dev/null 2>&1 || code=$?
    case $code in
      3) bs_ok "conta do dono existe" ;;
      2) bs_plan "criar a conta do dono" ;;
      *) bs_warn "não consegui consultar a conta do dono (código $code)" ;;
    esac
    if [ "${DISRUPTIVE_SKIP_INGRESS:-0}" != 1 ] && [ -f "$INGRESS_SCRIPT" ]; then
      code=0
      bash "$INGRESS_SCRIPT" --check || code=$?
      case $code in
        0) bs_ok "Serve privado e Funnel de webhooks prontos" ;;
        3 | 4) bs_plan "concluir o ingresso (veja acima)" ;;
        *) bs_block "O ingresso tem configuração incompatível (veja acima)." ;;
      esac
    fi
  fi
}
