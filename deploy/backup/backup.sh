#!/usr/bin/env bash
{ set +x; } 2>/dev/null
set -euo pipefail
umask 077
export LC_ALL=C

root=${DISRUPTIVE_HOST_ROOT:-}
conf="$root/etc/disruptive"
dir="$root/var/backups/disruptive"
project=${DISRUPTIVE_COMPOSE_PROJECT:-disruptive}

postgres() {
  docker compose -p "$project" --env-file "$conf/compose.env" --env-file "$conf/secrets/firecrawl.env" \
    -f "$root/opt/disruptive/compose.yaml" exec -T postgres "$@" 2>/dev/null
}

digest() {
  local sum
  sum=$(sha256sum <"$1") || return 1
  printf '%s' "${sum%% *}"
}

rotate() {
  local files file hash actual i count=0
  shopt -s nullglob
  files=("$dir"/disruptive-*.dump)
  for ((i=${#files[@]}-1; i>=0; i--)); do
    file=${files[i]}
    [[ ${file##*/} =~ ^disruptive-[0-9]{8}-[0-9]{15}-([a-f0-9]{64})\.dump$ ]] || continue
    hash=${BASH_REMATCH[1]}
    # O hash no nome vincula o arquivo ao conteúdo já lido por inteiro pelo pg_restore.
    actual=$(digest "$file")
    if [[ $actual != "$hash" ]]; then
      echo "Backup local corrompido descartado." >&2
      rm -- "$file"
    elif (( ++count > 7 )); then
      rm -- "$file"
    fi
  done
}

install -d -m 700 "$dir"
exec 9>"$dir/.lock"
flock -n 9 || { echo "Backup já em andamento." >&2; exit 1; }
tmp=$(mktemp "$dir/.dump.XXXXXXXX")
encrypted=
trap 'rm -f -- "$tmp" "$encrypted"' EXIT
if ! postgres pg_dump --format=custom -U disruptive -d disruptive >"$tmp" ||
   ! postgres pg_restore --file=- <"$tmp" >/dev/null; then
  echo "Falha ao gerar ou validar o dump. Cópias anteriores preservadas." >&2
  exit 1
fi
hash=$(digest "$tmp")
stamp=$(date -u +%Y%m%d-%H%M%S%N)
name="disruptive-$stamp-$hash.dump"
mv -T -- "$tmp" "$dir/$name"
echo "Backup local validado e publicado."
rotate

# Quatro linhas literais. Nunca interpretar o arquivo como código nem passar segredos por argv.
credentials="$conf/secrets/backup-r2"
recipient="$conf/backup.age.pub"
if [[ ! -f $credentials || -L $credentials || ! -s $recipient ||
      $(stat -c '%u:%a:%h' "$credentials") != "$EUID:600:1" ]]; then
  echo "Envio ao R2 pendente. Confira backup.age.pub e secrets/backup-r2 (0600)." >&2
  exit 0
fi
mapfile -t fields <"$credentials"
if [[ ${#fields[@]} != 4 || ! ${fields[0]} =~ ^[a-f0-9]{32}$ ||
      ! ${fields[1]} =~ ^[a-z0-9][a-z0-9-]+$ || -z ${fields[2]} || -z ${fields[3]} ]]; then
  echo "Envio ao R2 pendente. Configuração incompleta ou inválida." >&2
  exit 1
fi
encrypted=$(mktemp "$dir/.age.XXXXXXXX")
if ! age --encrypt --recipients-file "$recipient" <"$dir/$name" >"$encrypted" 2>/dev/null; then
  echo "Falha na cifra age. Cópia local preservada." >&2
  exit 1
fi
export RCLONE_CONFIG=/dev/null RCLONE_S3_PROVIDER=Cloudflare RCLONE_S3_REGION=auto
export RCLONE_S3_ENDPOINT="https://${fields[0]}.r2.cloudflarestorage.com"
export RCLONE_S3_ACCESS_KEY_ID="${fields[2]}" RCLONE_S3_SECRET_ACCESS_KEY="${fields[3]}"
export RCLONE_S3_NO_CHECK_BUCKET=true
if ! rclone copyto "$encrypted" ":s3:${fields[1]}/$name.age" >/dev/null 2>&1; then
  echo "Falha no envio ao R2. Cópia local preservada." >&2
  exit 1
fi
echo "Cópia cifrada enviada ao R2."
