#!/usr/bin/env bash
# Phase B B1-2 (OPS-1, PA-12, OPS-11 part; Communications P0 group 6): the nightly off-server backup.
#
#   deploy/vps/scripts/backup-offsite.sh                                  # daily set
#   deploy/vps/scripts/backup-offsite.sh --label predeploy --tag sha-1a2b # before a deploy (B2-4)
#
# One run produces one complete, age-encrypted set and uploads it to the backup bucket (AWS S3
# Mumbai, separate from the app-files bucket) through the one-off `backup` compose service:
#   globals.sql.age        roles and grants (pg_dumpall --globals-only)
#   crm.dump.age           the CRM database (pg_dump -Fc, run inside the postgres container: v16)
#   unnatividya.dump.age   the website database, only when UNNATIVIDYA_POSTGRES_DB is set
#   files.tar.gz.age       the app-storage volume (uploads, recordings, ml-service models) in local
#                          mode; in S3 mode files-in-s3.txt records that the app bucket holds them
#   env.age                deploy/vps/.env without the master key, FILE_DOWNLOAD_SIGNING_SECRET and any
#                          line holding the master key's value or (G5) keyring key material
#   manifest.json          plain, no secrets: time, versions, latest migration, every file's SHA-256
# Encryption is never optional: without BACKUP_AGE_RECIPIENT the script refuses to run. Plaintext is
# removed as soon as each file is encrypted, and on any failure. The last 2 encrypted sets stay in
# backups/staging/ for a fast local restore. Runbook: docs/runbooks/BACKUP_AND_RESTORE.md.
#
# Exit codes: 0 uploaded and verified, 2 usage/configuration, 3 dump failed, 4 encryption failed,
# 5 upload failed, 6 another run holds the lock, 7 not enough free disk.
# Heartbeat (BACKUP_HEARTBEAT_URL): <url>/start, then <url> on success or <url>/fail on failure. A
# heartbeat that can't be sent never changes the exit code.
#
# Must run on bash 3.2 (the tests use macOS's /bin/bash): no mapfile, associative arrays or ${v,,}.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
VPS_DIR="$(dirname "$SCRIPT_DIR")"
COMPOSE_FILE="$VPS_DIR/docker-compose.yml"
ENV_FILE="$VPS_DIR/.env"
BACKUP_ENV_FILE="$VPS_DIR/.env.backup"
DB_ADMIN_ENV_FILE="$VPS_DIR/.env.db-admin"
BACKUPS="$VPS_DIR/backups"
LOCK_DIR="$BACKUPS/.offsite.lock"
SET_RE='^[0-9]{8}T[0-9]{6}Z(-[A-Za-z0-9._-]+)?$'
DEFAULT_ALPINE_IMAGE="alpine:3.20.3"
FIRST_RUN_MIN_FREE_KB=5242880 # 5 GB

STAGE=""
LOCK_HELD=0
HB_URL=""
STARTED_EPOCH="$(date +%s)"

log() { printf '%s backup-offsite: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
fail() { log "ERROR: $2"; exit "$1"; }

# Read one key from an env file without sourcing it (values with spaces break `source`). The last
# occurrence wins (deploy.sh appends CRM_VERSION); one pair of surrounding quotes is removed.
env_value() {
  local file="$1" key="$2" value
  [ -f "$file" ] || return 0
  value="$(grep "^$key=" "$file" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r')"
  case "$value" in
    '"'*'"') value="${value#\"}"; value="${value%\"}" ;;
    "'"*"'") value="${value#\'}"; value="${value%\'}" ;;
  esac
  printf '%s' "$value"
}

# Keep manifest strings to a safe character set, so the JSON never needs escaping.
json_str() { printf '"%s"' "$(printf '%s' "$1" | tr -cd 'A-Za-z0-9._:+/@ -')"; }
json_str_or_null() { if [ -n "$1" ]; then json_str "$1"; else printf 'null'; fi; }

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi
}

wipe() {
  if command -v shred >/dev/null 2>&1; then shred -u "$1" 2>/dev/null || rm -f "$1"; else rm -f "$1"; fi
}

# Everything in the stage except encrypted files, the manifest and the S3 note is plaintext.
remove_plaintext() {
  local f
  for f in "$1"/* "$1"/.[!.]*; do
    [ -f "$f" ] || continue
    case "$f" in
      *.age|*/manifest.json|*/files-in-s3.txt) ;;
      *) wipe "$f" ;;
    esac
  done
}

heartbeat() {
  [ -n "$HB_URL" ] || return 0
  curl -fsS -m 10 --retry 3 -o /dev/null "$@" >/dev/null 2>&1 || log "warning: heartbeat not delivered"
}

on_exit() {
  local rc=$?
  trap - EXIT
  if [ -n "$STAGE" ] && [ -d "$STAGE" ]; then remove_plaintext "$STAGE"; fi
  if [ "$rc" -ne 0 ]; then
    log "FAILED with exit code $rc"
    heartbeat --data-raw "exit=$rc" "$HB_URL/fail"
  fi
  if [ "$LOCK_HELD" = 1 ]; then rm -rf "$LOCK_DIR"; fi
  exit "$rc"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

usage() {
  echo "Usage: $0 [--label daily|predeploy] [--tag <letters, digits, . _ -; up to 40>]" >&2
  exit 2
}

LABEL="daily"
TAG=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --label) [ "$#" -ge 2 ] || usage; LABEL="$2"; shift 2 ;;
    --tag) [ "$#" -ge 2 ] || usage; TAG="$2"; shift 2 ;;
    *) usage ;;
  esac
done
case "$LABEL" in daily|predeploy) ;; *) usage ;; esac
if [ -n "$TAG" ]; then
  case "$TAG" in *[!A-Za-z0-9._-]*) usage ;; esac
  [ "${#TAG}" -le 40 ] || usage
fi

# --- configuration -------------------------------------------------------------------------------
HB_URL="$(env_value "$BACKUP_ENV_FILE" BACKUP_HEARTBEAT_URL)"
[ -f "$ENV_FILE" ] || fail 2 "missing $ENV_FILE"
[ -f "$BACKUP_ENV_FILE" ] || fail 2 "missing $BACKUP_ENV_FILE (copy deploy/vps/backup.env.example, mode 0600)"
AGE_RECIPIENT="$(env_value "$BACKUP_ENV_FILE" BACKUP_AGE_RECIPIENT)"
[ -n "$AGE_RECIPIENT" ] || fail 2 "BACKUP_AGE_RECIPIENT is not set in .env.backup; backups are never written unencrypted"
case "$AGE_RECIPIENT" in *[[:space:]]*) fail 2 "BACKUP_AGE_RECIPIENT must be one age public key (age1...)" ;; esac
if [ "$(ls -l "$BACKUP_ENV_FILE" | cut -c5-10)" != "------" ]; then log "warning: .env.backup should be mode 0600 (chmod 600 $BACKUP_ENV_FILE)"; fi

POSTGRES_DB="$(env_value "$ENV_FILE" POSTGRES_DB)"
POSTGRES_USER="$(env_value "$ENV_FILE" POSTGRES_USER)"
[ -n "$POSTGRES_DB" ] && [ -n "$POSTGRES_USER" ] || fail 2 "POSTGRES_DB and POSTGRES_USER must be set in .env"
ADMIN="$(env_value "$DB_ADMIN_ENV_FILE" POSTGRES_ADMIN_USER)"
[ -n "$ADMIN" ] || ADMIN="$(env_value "$ENV_FILE" POSTGRES_ADMIN_USER)"
[ -n "$ADMIN" ] || ADMIN="$POSTGRES_USER"
WEBSITE_DB="$(env_value "$ENV_FILE" UNNATIVIDYA_POSTGRES_DB)"
FILE_DRIVER="$(env_value "$ENV_FILE" FILE_STORAGE_DRIVER)"
[ -n "$FILE_DRIVER" ] || FILE_DRIVER="local"
APP_BUCKET="$(env_value "$ENV_FILE" FILE_STORAGE_S3_BUCKET)"
CRM_VERSION="$(env_value "$ENV_FILE" CRM_VERSION)"
ALPINE_IMAGE="$(env_value "$BACKUP_ENV_FILE" BACKUP_ALPINE_IMAGE)"
[ -n "$ALPINE_IMAGE" ] || ALPINE_IMAGE="$DEFAULT_ALPINE_IMAGE"
VOLUME_OVERRIDE="$(env_value "$BACKUP_ENV_FILE" BACKUP_APP_STORAGE_VOLUME)"
DC=(docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE")
# G5: the keyring host file (CRM_SECRET_KEYRING_HOST_FILE). When configured, .env lines holding its
# legacyV1 or any of its keys are dropped from the env copy too (after G5 step 4 the master-key line is
# gone, so its value can no longer find JWT_SECRET, which equals legacyV1 on older installs). Read as
# root by keyring_tool.py, in memory; only env NAMES come back.
KEYRING_FILE="$(env_value "$ENV_FILE" CRM_SECRET_KEYRING_HOST_FILE)"
KEYRING_TOOL="$SCRIPT_DIR/keyring_tool.py"
if [ -n "$KEYRING_FILE" ]; then
  [ -f "$KEYRING_FILE" ] && [ -r "$KEYRING_FILE" ] || fail 2 "the keyring file named by CRM_SECRET_KEYRING_HOST_FILE is missing or unreadable (run as root)"
  command -v python3 >/dev/null 2>&1 || fail 2 "python3 is needed to keep keyring key material out of the env copy"
  [ -f "$KEYRING_TOOL" ] || fail 2 "missing $KEYRING_TOOL"
fi
# Prints the names (or line:N) of lines in env file $1 holding keyring material; $2 = --equal or empty.
keyring_holders() {
  python3 "$KEYRING_TOOL" env-holders --keyring "$KEYRING_FILE" --env "$1" ${2:+"$2"} | tr '\n' ' ' | tr -cd 'A-Za-z0-9_: '
}

# --- lock ----------------------------------------------------------------------------------------
umask 077
mkdir -p "$BACKUPS/staging" || fail 2 "cannot create $BACKUPS/staging"
if [ -d "$LOCK_DIR" ] && [ -n "$(find "$LOCK_DIR" -maxdepth 0 -mmin +720 2>/dev/null)" ]; then
  log "removing a lock left behind more than 12 hours ago (crashed run or reboot)"
  rm -rf "$LOCK_DIR"
fi
mkdir "$LOCK_DIR" 2>/dev/null || fail 6 "another backup run holds $LOCK_DIR (remove it only if no run is active)"
LOCK_HELD=1
heartbeat "$HB_URL/start"

# --- free disk -----------------------------------------------------------------------------------
PREVIOUS_SET="$(ls -1 "$BACKUPS/staging" 2>/dev/null | grep -E "$SET_RE" | sort | tail -1)"
if [ -n "$PREVIOUS_SET" ]; then
  NEED_KB=$(( $(du -sk "$BACKUPS/staging/$PREVIOUS_SET" | awk '{print $1}') * 2 ))
else
  NEED_KB=$FIRST_RUN_MIN_FREE_KB
fi
FREE_KB="$(df -Pk "$BACKUPS" | awk 'NR==2 {print $4}')"
case "$FREE_KB" in ''|*[!0-9]*) fail 7 "cannot read free disk space for $BACKUPS" ;; esac
[ "$FREE_KB" -ge "$NEED_KB" ] || fail 7 "only ${FREE_KB} KB free on the backups filesystem; need ${NEED_KB} KB"

# --- staging -------------------------------------------------------------------------------------
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
CREATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
SET_NAME="$STAMP${TAG:+-$TAG}"
PREFIX="$LABEL/$SET_NAME"
CONTAINER_STAGE="/backups/staging/$SET_NAME"
STAGE="$BACKUPS/staging/$SET_NAME"
mkdir "$STAGE" || fail 2 "cannot create $STAGE"
log "starting $PREFIX"

# --- database (inside the postgres container, so pg_dump matches the v16 server) -----------------
PG_VERSION="$("${DC[@]}" exec -T postgres psql -U "$ADMIN" -d "$POSTGRES_DB" -At -c 'show server_version' | tr -d '\r' | awk 'NR==1 {print $1}')"
LATEST_MIGRATION="$("${DC[@]}" exec -T postgres psql -U "$ADMIN" -d "$POSTGRES_DB" -At -c "select id from \"SchemaMigration\" where status = 'APPLIED' and id ~ '^[0-9]' order by id desc limit 1" | tr -d '\r[:space:]')"
[ -n "$PG_VERSION" ] && [ -n "$LATEST_MIGRATION" ] || fail 3 "cannot read the server version or the latest applied migration"

"${DC[@]}" exec -T postgres pg_dumpall -U "$ADMIN" --globals-only > "$STAGE/globals.sql" || fail 3 "pg_dumpall --globals-only failed"
[ -s "$STAGE/globals.sql" ] || fail 3 "pg_dumpall produced an empty file"

dump_db() {
  local db="$1" name="$2"
  "${DC[@]}" exec -T postgres pg_dump -U "$ADMIN" -d "$db" -Fc -f "$CONTAINER_STAGE/$name" || fail 3 "pg_dump of $db failed"
  [ -s "$STAGE/$name" ] || fail 3 "pg_dump of $db produced no file"
  "${DC[@]}" exec -T postgres pg_restore --list "$CONTAINER_STAGE/$name" > /dev/null || fail 3 "pg_restore --list can't read the $db dump"
}
dump_db "$POSTGRES_DB" crm.dump
if [ -n "$WEBSITE_DB" ]; then dump_db "$WEBSITE_DB" unnatividya.dump; fi

# --- files (after the database, so every FileObject row in the dump has its file) ----------------
FILE_COUNT=""
if [ "$FILE_DRIVER" = "local" ]; then
  if [ -n "$VOLUME_OVERRIDE" ]; then
    VOLUME="$VOLUME_OVERRIDE"
  else
    VOLUMES="$(docker volume ls -q --filter label=com.docker.compose.volume=app-storage)"
    COUNT="$(printf '%s\n' "$VOLUMES" | grep -c .)"
    [ "$COUNT" = 1 ] || fail 3 "found $COUNT app-storage volumes; set BACKUP_APP_STORAGE_VOLUME in .env.backup"
    VOLUME="$VOLUMES"
  fi
  docker run --rm --network none -v "$VOLUME:/data:ro" -v "$STAGE:/out" "$ALPINE_IMAGE" tar -C /data -czf /out/files.tar.gz . \
    || fail 3 "archiving the app-storage volume failed"
  FILE_COUNT="$(tar -tzf "$STAGE/files.tar.gz" | wc -l | tr -d ' ')" || fail 3 "the files archive can't be read back"
else
  printf 'FILE_STORAGE_DRIVER=%s: app files live in the app-files S3 bucket, protected by its versioning; not copied here.\n' "$FILE_DRIVER" > "$STAGE/files-in-s3.txt"
fi

# --- environment, WITHOUT the master key ---------------------------------------------------------
# Spec §19 / G5 credential contract: the secret key stays separate from database backups. The dump
# holds the sealed tenant credentials, so a set that also carried MARKETPLACE_SECRET_ENCRYPTION_KEY
# would let anyone with the set and the age key read every one of them. It is removed here, with
# FILE_DOWNLOAD_SIGNING_SECRET and any other line holding the same value (the install guide once set
# the master key equal to JWT_SECRET). With a G5 keyring, any line whose value equals its legacyV1 or
# one of its keys goes too. A rebuild restores those from the owner's OFFLINE copies
# (docs/runbooks/REBUILD_ON_NEW_HOST.md), never from a backup. Only key names are ever logged.
MASTER_KEY_VALUE="$(env_value "$ENV_FILE" MARKETPLACE_SECRET_ENCRYPTION_KEY)"
KEYRING_NAMES=""
if [ -n "$KEYRING_FILE" ]; then
  KEYRING_NAMES="$(keyring_holders "$ENV_FILE" --equal)" \
    || fail 2 "the keyring file could not be read or is invalid (content not shown; run keyring-add-key.sh --status)"
fi
REMOVED_KEYS=""
{
  printf '# Copy of deploy/vps/.env from backup set %s.\n' "$PREFIX"
  printf '# The master key (MARKETPLACE_SECRET_ENCRYPTION_KEY), FILE_DOWNLOAD_SIGNING_SECRET and any line with the\n'
  printf '# same value as the master key or a keyring key are removed on purpose (spec section 19: keep the secret\n'
  printf '# keys separate from database backups). Restore them from the offline copies, never from a backup.\n'
  while IFS= read -r line || [ -n "$line" ]; do
    key="${line%%=*}"
    case "$line" in
      *=*) ;;
      *) printf '%s\n' "$line"; continue ;;
    esac
    case "$key" in
      ''|'#'*|*[!A-Za-z0-9_]*) printf '%s\n' "$line"; continue ;;
    esac
    value="$(printf '%s' "${line#*=}" | tr -d '\r')"
    case "$value" in
      '"'*'"') value="${value#\"}"; value="${value%\"}" ;;
      "'"*"'") value="${value#\'}"; value="${value%\'}" ;;
    esac
    if [ "$key" = MARKETPLACE_SECRET_ENCRYPTION_KEY ] || [ "$key" = FILE_DOWNLOAD_SIGNING_SECRET ] \
      || { [ -n "$MASTER_KEY_VALUE" ] && [ "$value" = "$MASTER_KEY_VALUE" ]; } \
      || case " $KEYRING_NAMES " in *" $key "*) true ;; *) false ;; esac; then
      printf '# %s=<removed: restore from the offline copy>\n' "$key"
      REMOVED_KEYS="$REMOVED_KEYS $key"
      continue
    fi
    printf '%s\n' "$line"
  done < "$ENV_FILE"
} > "$STAGE/env" || fail 3 "cannot copy .env"
if [ -n "$MASTER_KEY_VALUE" ] && grep -qF -- "$MASTER_KEY_VALUE" "$STAGE/env"; then
  fail 3 "the master key value is still in the env copy; refusing to back it up"
fi
if [ -n "$KEYRING_FILE" ]; then
  LEFT="$(keyring_holders "$STAGE/env")" || fail 3 "cannot check the env copy against the keyring"
  LEFT="$(printf '%s' "$LEFT" | sed 's/ *$//')"
  [ -z "$LEFT" ] || fail 3 "keyring key material is still in the env copy ($LEFT); refusing to back it up"
fi
log "env copy written without:${REMOVED_KEYS:- (nothing to remove)}"

# --- encrypt (plaintext removed immediately after each file) -------------------------------------
for name in globals.sql crm.dump unnatividya.dump files.tar.gz env; do
  [ -f "$STAGE/$name" ] || continue
  age -r "$AGE_RECIPIENT" -o "$STAGE/$name.age" "$STAGE/$name" || fail 4 "age failed on $name"
  [ -s "$STAGE/$name.age" ] || fail 4 "age produced no output for $name"
  wipe "$STAGE/$name"
done

# --- manifest (no secrets) -----------------------------------------------------------------------
{
  printf '{\n'
  printf '  "format": 1,\n'
  printf '  "createdAt": %s,\n' "$(json_str "$CREATED_AT")"
  printf '  "label": %s,\n' "$(json_str "$LABEL")"
  printf '  "prefix": %s,\n' "$(json_str "$PREFIX")"
  printf '  "crmVersion": %s,\n' "$(json_str_or_null "$CRM_VERSION")"
  printf '  "postgresServerVersion": %s,\n' "$(json_str "$PG_VERSION")"
  printf '  "latestMigration": %s,\n' "$(json_str "$LATEST_MIGRATION")"
  printf '  "fileStorageDriver": %s,\n' "$(json_str "$FILE_DRIVER")"
  printf '  "fileCount": %s,\n' "${FILE_COUNT:-null}"
  printf '  "crmDatabase": %s,\n' "$(json_str "$POSTGRES_DB")"
  printf '  "unnatividyaDatabase": %s,\n' "$(json_str_or_null "$WEBSITE_DB")"
  printf '  "ageRecipient": %s,\n' "$(json_str "$AGE_RECIPIENT")"
  printf '  "envRemovedKeys": ['
  sep=""
  for key in $REMOVED_KEYS; do printf '%s%s' "$sep" "$(json_str "$key")"; sep=", "; done
  printf '],\n'
  printf '  "files": [\n'
  first=1
  for f in "$STAGE"/*; do
    name="$(basename "$f")"
    [ "$name" = "manifest.json" ] && continue
    [ "$first" = 1 ] || printf ',\n'
    first=0
    printf '    {"name": %s, "bytes": %s, "sha256": %s}' "$(json_str "$name")" "$(wc -c < "$f" | tr -d ' ')" "$(json_str "$(sha256_of "$f")")"
  done
  printf '\n  ]\n}\n'
} > "$STAGE/manifest.json" || fail 4 "cannot write the manifest"

# --- upload (the backup service: its own env file and credentials; never the app bucket) ----------
"${DC[@]}" --profile ops run --rm --no-deps -T -e "FILE_STORAGE_S3_BUCKET=$APP_BUCKET" backup \
  node_modules/.bin/tsx scripts/ops/backup-s3.ts put-set "$CONTAINER_STAGE" "$PREFIX" \
  || fail 5 "upload of $PREFIX failed (the CLI's JSON line above names the reason)"

# --- keep the last 2 local sets ------------------------------------------------------------------
ls -1 "$BACKUPS/staging" | grep -E "$SET_RE" | sort -r | awk 'NR>2' | while read -r old; do
  rm -rf "${BACKUPS:?}/staging/$old"
done

TOTAL_BYTES=0
for f in "$STAGE"/*; do TOTAL_BYTES=$(( TOTAL_BYTES + $(wc -c < "$f" | tr -d ' ') )); done
printf '{"ok":true,"prefix":"%s","bytes":%s,"seconds":%s}\n' "$PREFIX" "$TOTAL_BYTES" "$(( $(date +%s) - STARTED_EPOCH ))"
heartbeat "$HB_URL"
exit 0
