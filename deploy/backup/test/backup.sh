#!/usr/bin/env bash
set -euo pipefail
umask 077
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
export DISRUPTIVE_HOST_ROOT="$root"
dir="$root/var/backups/disruptive"
conf="$root/etc/disruptive"
mkdir -p "$conf/secrets"
echo "teste" >"$conf/backup.age.pub"

# No Git Bash não há flock nem modos POSIX.
if command -v cygpath >/dev/null; then
  install() { mkdir -p "$4"; }
  flock() { :; }
  stat() { echo "$EUID:600:1"; }
fi
docker() {
  echo "$*" >>"$root/args"
  case "$*" in
    *"exec -T postgres pg_dump --format=custom -U disruptive -d disruptive")
      echo "dump-$number"
      [[ $number != falha ]]
      ;;
    *"exec -T postgres pg_restore --file=-") grep -qx 'dump-[0-9]*' ;;
    *) return 1 ;;
  esac
}
age() {
  echo "$*" >>"$root/args"
  [[ $1 == --encrypt ]] || return 1
  echo "cifrado"
}
rclone() {
  echo "$*" >>"$root/args"
  [[ $1 == copyto && $3 == :s3:bucket/*.dump.age && $(cat "$2") == cifrado ]] || return 2
  [[ $RCLONE_S3_ACCESS_KEY_ID == acesso-teste && $RCLONE_S3_SECRET_ACCESS_KEY == segredo-teste ]] || return 2
  echo "$RCLONE_S3_ACCESS_KEY_ID"
  echo "$RCLONE_S3_SECRET_ACCESS_KEY" >&2
  touch "$root/upload"
  [[ $number != 9 ]]
}
run() {
  local number=$1 status=0
  set +e
  (source ../backup.sh) >"$root/out" 2>&1
  status=$?
  set -e
  if grep -Eq 'acesso-teste|segredo-teste' "$root/args" "$root/out"; then exit 1; fi
  [[ $status == "$2" ]]
  [[ -z $(find "$dir" -name '.dump.*' -o -name '.age.*') ]]
}
for i in {1..7}; do run "$i" 0; done
grep -q pendente "$root/out"
[[ ! -e $root/upload ]]
files=("$dir"/*.dump)
[[ ${#files[@]} == 7 ]]
if [[ $(uname) == Linux ]]; then
  [[ $(stat -c %a "${files[0]}") == 600 && $(stat -c %a "$dir") == 700 ]]
fi
run falha 1
run invalido 1
for file in "${files[@]}"; do [[ -s $file ]]; done
echo corrompido >"${files[5]}"
run 8 0
[[ ! -e ${files[5]} && -s ${files[0]} ]]
printf '%032d\nbucket\nacesso-teste\nsegredo-teste\n' 0 >"$conf/secrets/backup-r2"
if [[ $(uname) == Linux ]]; then
  chmod 644 "$conf/secrets/backup-r2"
  run 80 0
  [[ ! -e $root/upload ]]
  chmod 600 "$conf/secrets/backup-r2"
fi
run 9 1
grep -q 'Falha no envio' "$root/out"
[[ -e $root/upload && ! -e ${files[0]} ]]
grep -qx dump-9 "$dir"/*.dump
run 10 0
grep -q 'enviada' "$root/out"
files=("$dir"/*.dump)
[[ ${#files[@]} == 7 ]]
