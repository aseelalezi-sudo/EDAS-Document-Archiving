#!/usr/bin/env bash
set -euo pipefail
umask 077

ROOT="${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="${BACKUP_DIR:-$ROOT/backups}/$STAMP"
RETENTION_DAYS="${RETENTION_DAYS:-30}"
POSTGRES_DB="${POSTGRES_DB:-edas}"
POSTGRES_USER="${POSTGRES_USER:-edas}"
COMPOSE="${COMPOSE:-docker compose}"

mkdir -p "$(dirname "$OUT")"
mkdir "$OUT"

running="$($COMPOSE -f "$ROOT/docker-compose.yml" ps --status running --services)"
restart_services=()
resume_services() {
  if (( ${#restart_services[@]} )); then
    $COMPOSE -f "$ROOT/docker-compose.yml" start "${restart_services[@]}" || return
    restart_services=()
  fi
}
trap resume_services EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

for service in api keycloak minio; do
  if [[ $'\n'"$running"$'\n' == *$'\n'"$service"$'\n'* ]]; then
    restart_services+=("$service")
    $COMPOSE -f "$ROOT/docker-compose.yml" stop "$service"
  fi
done

snapshot_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
if [[ -n "${KEYCLOAK_BACKUP_DB:-}" ]]; then
  identity_artifact=keycloak.dump
  $COMPOSE -f "$ROOT/docker-compose.yml" exec -T postgres \
    pg_dump --format=custom --no-owner --no-privileges --username "$POSTGRES_USER" "$KEYCLOAK_BACKUP_DB" >"$OUT/$identity_artifact"
else
  identity_artifact=keycloak-data.tar
  keycloak="$($COMPOSE -f "$ROOT/docker-compose.yml" ps -aq keycloak)"
  [[ -n "$keycloak" ]] || { echo "Keycloak container is missing" >&2; exit 1; }
  MSYS_NO_PATHCONV=1 docker cp "$keycloak:/opt/keycloak/data/h2" - >"$OUT/$identity_artifact"
  tar -tf - <"$OUT/$identity_artifact" >/dev/null
fi

echo "Backing up PostgreSQL to $OUT/postgres.dump"
$COMPOSE -f "$ROOT/docker-compose.yml" exec -T postgres \
  pg_dump --format=custom --no-owner --no-privileges --username "$POSTGRES_USER" "$POSTGRES_DB" >"$OUT/postgres.dump"

VOLUME="$($COMPOSE -f "$ROOT/docker-compose.yml" config --format json | node -e '
let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  const config = JSON.parse(input);
  const name = Object.keys(config.volumes || {}).find((key) => key === "miniodata");
  if (!name) process.exit(1);
  process.stdout.write(`${config.name || "edas"}_${name}`);
});
')"

echo "Backing up MinIO volume $VOLUME to $OUT/minio-data.tar.gz"
docker run --rm \
  -v "$VOLUME:/source:ro" \
  -v "$OUT:/backup" \
  alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc \
  sh -c 'tar -czf /backup/minio-data.tar.gz -C /source .'

echo "Writing manifest"
(
  cd "$OUT"
  sha256sum postgres.dump minio-data.tar.gz "$identity_artifact" >SHA256SUMS
  {
    echo "created_at=$STAMP"
    echo "snapshot_at=$snapshot_at"
    echo "identity_artifact=$identity_artifact"
    echo "database=$POSTGRES_DB"
    echo "compose_project=$($COMPOSE -f "$ROOT/docker-compose.yml" config --format json | node -e 'let s="";process.stdin.on("data",(c)=>s+=c);process.stdin.on("end",()=>process.stdout.write(JSON.parse(s).name||"edas"))')"
  } >MANIFEST
)

resume_services

if [[ -n "${BACKUP_OFFSITE_BUCKET:-}" ]]; then
  BACKUP_DIR="$OUT" bash "$ROOT/scripts/backup/offsite.sh"
else
  echo "Off-site copy skipped: BACKUP_OFFSITE_BUCKET is not set (this is a local backup only)"
fi

if [[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]] && [[ "$RETENTION_DAYS" -gt 0 ]]; then
  find "${BACKUP_DIR:-$ROOT/backups}" -mindepth 1 -maxdepth 1 -type d -mtime "+$RETENTION_DAYS" -print -exec rm -rf {} +
fi

echo "Backup complete: $OUT"
echo "Verify restore with scripts/backup/verify.sh $OUT"
