#!/usr/bin/env bash
{ set +x; } 2>/dev/null
set -euo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")"
root=$(mktemp -d)
export DISRUPTIVE_HOST_ROOT="$root"
export DISRUPTIVE_COMPOSE_PROJECT="backup-$(openssl rand -hex 8)"
conf="$root/etc/disruptive"
deploy="$root/opt/disruptive"
mkdir -p "$conf/secrets" "$deploy" "$root/offline"
touch "$conf/compose.env" "$conf/secrets/firecrawl.env"
cat >"$deploy/compose.yaml" <<'EOF'
services:
  postgres: &database
    image: pgvector/pgvector:0.8.1-pg17
    network_mode: none
    environment:
      POSTGRES_USER: disruptive
      POSTGRES_HOST_AUTH_METHOD: trust
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "localhost", "-U", "disruptive"]
      interval: 1s
      retries: 60
  restored: *database
EOF
compose() {
  docker compose -p "$DISRUPTIVE_COMPOSE_PROJECT" -f "$deploy/compose.yaml" "$@"
}
cleanup() {
  compose down -v
  rm -rf -- "$root"
}
trap cleanup EXIT
compose up -d --wait
sql() {
  compose exec -T "$1" psql -XAtq -v ON_ERROR_STOP=1 -U disruptive -d disruptive
}

# O Vault entra no M2-08. A credencial sintética usa outra identidade, independente do transporte.
age-keygen -o "$root/offline/transport" 2>/dev/null
age-keygen -y "$root/offline/transport" >"$conf/backup.age.pub"
age-keygen -o "$root/key" 2>/dev/null
cp "$root/key" "$root/offline/key"
age-keygen -y "$root/key" >"$root/secret.pub"
openssl rand -hex 32 >"$root/expected"
age -R "$root/secret.pub" <"$root/expected" >"$root/sealed"
rm "$root/key"
{
  echo 'CREATE TABLE drill (payload text);'
  echo 'COPY drill FROM STDIN;'
  base64 -w0 <"$root/sealed"
  printf '\n\\.\n'
} | sql postgres

printf '%032d\nbucket\nacesso-teste\nsegredo-teste\n' 0 >"$conf/secrets/backup-r2"
rclone() {
  [[ $1 == copyto && $3 == :s3:bucket/*.dump.age ]] || return 1
  cp "$2" "$root/object.age"
}
(source ../backup.sh)
age -d -i "$root/offline/transport" <"$root/object.age" >"$root/restored.dump"
cmp "$root/restored.dump" "$root"/var/backups/disruptive/*.dump
echo 'CREATE TABLE after_backup (id int);' | sql postgres
compose exec -T restored pg_restore --exit-on-error --single-transaction --no-owner --no-acl \
  -U disruptive -d disruptive <"$root/restored.dump"
echo 'SELECT payload FROM drill;' | sql restored | base64 -d |
  age -d -i "$root/offline/key" | cmp - "$root/expected"
[[ $(echo "SELECT to_regclass('after_backup') IS NULL;" | sql restored) == t ]]
[[ $(echo "SELECT to_regclass('after_backup') IS NOT NULL;" | sql postgres) == t ]]
echo "Restauração e leitura verificadas em outra instância."
