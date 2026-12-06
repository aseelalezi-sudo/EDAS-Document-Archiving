#!/usr/bin/env bash
set -euo pipefail
umask 077

stamp="${1:?backup timestamp is required}"
output="${2:?a new output directory is required}"
[[ "$stamp" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || { echo "Invalid backup timestamp" >&2; exit 2; }
bucket="${BACKUP_OFFSITE_BUCKET:?off-site bucket is required}"
prefix="${BACKUP_OFFSITE_PREFIX:-edas}"
source="s3://$bucket/${prefix%/}/$stamp"

if [[ -n "${BACKUP_ENCRYPTION_PASSPHRASE_FILE:-}" ]]; then
  [[ -r "$BACKUP_ENCRYPTION_PASSPHRASE_FILE" ]] || { echo "Cannot read the backup passphrase file" >&2; exit 2; }
  pass="file:$BACKUP_ENCRYPTION_PASSPHRASE_FILE"
else
  : "${BACKUP_ENCRYPTION_PASSPHRASE:?backup passphrase is required}"
  pass=env:BACKUP_ENCRYPTION_PASSPHRASE
fi

aws_command=(aws --region "${BACKUP_S3_REGION:-us-east-1}")
if [[ -n "${BACKUP_S3_ENDPOINT:-}" ]]; then
  aws_command+=(--endpoint-url "$BACKUP_S3_ENDPOINT")
fi

mkdir -- "$output"
cleanup() {
  local result=$?
  if (( result != 0 )); then
    rm -f -- "$output"/{MANIFEST,SHA256SUMS,postgres.dump,minio-data.tar.gz,keycloak.dump,keycloak-data.tar}
    rmdir -- "$output"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
"${aws_command[@]}" s3 cp "$source/MANIFEST" - --only-show-errors >"$output/MANIFEST"
[[ "$(sed -n 's/^created_at=//p' "$output/MANIFEST")" = "$stamp" ]]
"${aws_command[@]}" s3 cp "$source/SHA256SUMS" - --only-show-errors >"$output/SHA256SUMS"

files=(postgres.dump minio-data.tar.gz)
identity="$(sed -n 's/^identity_artifact=//p' "$output/MANIFEST")"
case "$identity" in
  keycloak.dump|keycloak-data.tar) files+=("$identity") ;;
  "") if grep -qE ' [ *]keycloak-data\.tar$' "$output/SHA256SUMS"; then files+=(keycloak-data.tar); fi ;;
  *) echo "Invalid identity artifact" >&2; exit 2 ;;
esac

expected="$(printf '%s\n' "${files[@]}" | sort)"
actual="$(sed -nE 's/^[[:xdigit:]]{64} [ *]([A-Za-z0-9.-]+)$/\1/p' "$output/SHA256SUMS" | sort)"
[[ "$actual" = "$expected" && "$(wc -l <"$output/SHA256SUMS")" -eq "${#files[@]}" ]] || {
  echo "Invalid backup checksum manifest" >&2
  exit 2
}
for file in "${files[@]}"; do
  "${aws_command[@]}" s3 cp "$source/$file.enc" - --only-show-errors |
    openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass "$pass" -out "$output/$file"
done
(cd "$output" && sha256sum --strict --check SHA256SUMS)
echo "Off-site backup downloaded, decrypted and verified"
