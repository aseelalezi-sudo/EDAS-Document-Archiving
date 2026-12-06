#!/usr/bin/env bash
set -euo pipefail

image=postgres:16-alpine@sha256:0cefaabd882e42bcb2a2f3dc56d3ce4770560ba62fd7f197f1a2e008fd5731ab
docker run --rm -i --network none --user postgres "$image" sh -s <<'SH'
set -eu
work="$(mktemp -d)"
export PGHOST="$work" PGUSER=postgres PGDATABASE=postgres
mkdir "$work/archive"
initdb -D "$work/source" -A trust >/dev/null
cat >>"$work/source/postgresql.conf" <<CONF
listen_addresses = ''
unix_socket_directories = '$work'
archive_mode = on
archive_command = 'cp %p $work/archive/%f'
CONF
pg_ctl -D "$work/source" -l "$work/source.log" -w start >/dev/null
psql -v ON_ERROR_STOP=1 -c 'CREATE TABLE restore_check (id integer PRIMARY KEY)' >/dev/null
pg_basebackup -D "$work/target" -X stream
psql -v ON_ERROR_STOP=1 -c 'INSERT INTO restore_check VALUES (1)' >/dev/null
target_time="$(psql -Atc 'SELECT clock_timestamp()')"
psql -v ON_ERROR_STOP=1 -c 'SELECT pg_sleep(0.1); INSERT INTO restore_check VALUES (2)' >/dev/null
segment="$(psql -Atc 'SELECT pg_walfile_name(pg_current_wal_lsn())')"
psql -Atc 'SELECT pg_switch_wal()' >/dev/null
attempt=0
until [ -s "$work/archive/$segment" ]; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 20 ] || { cat "$work/source.log" >&2; exit 1; }
  sleep 1
done
pg_ctl -D "$work/source" -m fast -w stop >/dev/null
cat >>"$work/target/postgresql.auto.conf" <<CONF
archive_mode = off
hot_standby = off
restore_command = 'cp $work/archive/%f %p'
recovery_target_time = '$target_time'
recovery_target_action = 'promote'
CONF
touch "$work/target/recovery.signal"
pg_ctl -D "$work/target" -l "$work/target.log" -t 20 -w start >/dev/null || { cat "$work/target.log" >&2; exit 1; }
attempt=0
until pg_isready -q; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 20 ] || { cat "$work/target.log" >&2; exit 1; }
  sleep 1
done
[ "$(psql -Atc 'SELECT id FROM restore_check ORDER BY id')" = 1 ]
pg_ctl -D "$work/target" -m fast -w stop >/dev/null
printf '%s\n' 'PITR passed: the transaction before the target was restored and the later transaction was excluded.'
SH
