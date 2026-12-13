#!/usr/bin/env bash
# Phase B B1-3 (OPS-1; Communications P0 group 6): the weekly restore test.
#
#   deploy/vps/scripts/backup-restore-test.sh                       # newest complete daily/ set
#   deploy/vps/scripts/backup-restore-test.sh --prefix daily/20261213T213000Z
#
# A backup only counts once it has been restored. This pulls a set FROM the backup bucket (checksums
# verified by scripts/ops/backup-s3.ts), decrypts it with the server's age key, and restores roles and
# databases into a THROWAWAY PostgreSQL container with no network (never the production `postgres`
# service or its volume). It then checks:
#   - Tenant, User and applied SchemaMigration counts are above 0, and the latest applied migration
#     equals the manifest's;
#   - the files archive lists exactly manifest.fileCount entries and holds 20 random local FileObject
#     keys created before the dump (expired exports excluded: their files are deleted on purpose);
#   - the env copy does NOT carry the master key (spec §19: the secret key stays out of backups), and
#     the LIVE master key from this server's deploy/vps/.env opens the sealed values in the restored
#     database (checked in the CRM image with no network; the key travels on stdin only).
# Every decrypted file and the container are removed on success and on failure.
#
# Exit codes: 0 passed, 2 configuration, 3 download or checksum failed (or no complete set),
# 4 decryption failed, 5 restore failed, 6 a sanity check failed.
# Heartbeat (RESTORE_HEARTBEAT_URL in .env.backup): <url>/start, <url> on success, <url>/fail on failure.
#
# Must run on bash 3.2 (the tests use macOS's /bin/bash).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
VPS_DIR="$(dirname "$SCRIPT_DIR")"
COMPOSE_FILE="$VPS_DIR/docker-compose.yml"
ENV_FILE="$VPS_DIR/.env"
BACKUP_ENV_FILE="$VPS_DIR/.env.backup"
BACKUPS="$VPS_DIR/backups"
PREFIX_RE='^(daily|predeploy)/[0-9]{8}T[0-9]{6}Z(-[A-Za-z0-9._-]{1,40})?$'
WORK_RE='^[0-9]{8}T[0-9]{6}Z$'
RESTORE_ADMIN="restore_admin"
SAMPLE_FILES=20

WORK=""
CONTAINER=""
HB_URL=""
STARTED_EPOCH="$(date +%s)"

log() { printf '%s backup-restore-test: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
fail() { log "ERROR: $2"; exit "$1"; }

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

# Values from our own manifest format (one top-level key per line, written by backup-offsite.sh).
manifest_value() {
  sed -n "s/^  \"$1\": \"\{0,1\}\([^\",]*\)\"\{0,1\},\{0,1\}\$/\1/p" "$WORK/manifest.json" | head -1
}

wipe() {
  if command -v shred >/dev/null 2>&1; then shred -u "$1" 2>/dev/null || rm -f "$1"; else rm -f "$1"; fi
}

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

remove_container() {
  if [ -n "$CONTAINER" ]; then
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || log "warning: could not remove container $CONTAINER"
    CONTAINER=""
  fi
}

heartbeat() {
  [ -n "$HB_URL" ] || return 0
  curl -fsS -m 10 --retry 3 -o /dev/null "$@" >/dev/null 2>&1 || log "warning: heartbeat not delivered"
}

on_exit() {
  local rc=$?
  trap - EXIT
  remove_container
  if [ -n "$WORK" ] && [ -d "$WORK" ]; then remove_plaintext "$WORK"; fi
  if [ "$rc" -ne 0 ]; then
    log "FAILED with exit code $rc"
    heartbeat --data-raw "exit=$rc" "$HB_URL/fail"
  fi
  exit "$rc"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

usage() { echo "Usage: $0 [--prefix daily/<stamp>|predeploy/<stamp>-<tag>]" >&2; exit 2; }

PREFIX=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --prefix) [ "$#" -ge 2 ] || usage; PREFIX="$2"; shift 2 ;;
    *) usage ;;
  esac
done
if [ -n "$PREFIX" ]; then printf '%s' "$PREFIX" | grep -Eq "$PREFIX_RE" || usage; fi

# --- configuration -------------------------------------------------------------------------------
HB_URL="$(env_value "$BACKUP_ENV_FILE" RESTORE_HEARTBEAT_URL)"
[ -f "$ENV_FILE" ] || fail 2 "missing $ENV_FILE"
[ -f "$BACKUP_ENV_FILE" ] || fail 2 "missing $BACKUP_ENV_FILE"
IDENTITY="$(env_value "$BACKUP_ENV_FILE" BACKUP_AGE_IDENTITY_FILE)"
[ -n "$IDENTITY" ] || IDENTITY="/etc/unnatify/backup.agekey"
[ -r "$IDENTITY" ] || fail 2 "the age identity file $IDENTITY is missing or unreadable (owner decision D1: root-only file on the server)"
PG_IMAGE="$(env_value "$BACKUP_ENV_FILE" RESTORE_POSTGRES_IMAGE)"
[ -n "$PG_IMAGE" ] || PG_IMAGE="$(grep -E '^[[:space:]]+image:[[:space:]]*postgres:' "$COMPOSE_FILE" 2>/dev/null | head -1 | awk '{print $2}')"
[ -n "$PG_IMAGE" ] || fail 2 "cannot find the postgres image in $COMPOSE_FILE"
CRM_IMAGE="$(env_value "$ENV_FILE" CRM_IMAGE)"
CRM_VERSION="$(env_value "$ENV_FILE" CRM_VERSION)"
CRM_IMAGE_REF="${CRM_IMAGE:-unnatify-crm}:${CRM_VERSION:-local}"
APP_BUCKET="$(env_value "$ENV_FILE" FILE_STORAGE_S3_BUCKET)"
# The LIVE master key, from this server's protected env file; never from the backup. Not printed.
LIVE_KEY="$(env_value "$ENV_FILE" MARKETPLACE_SECRET_ENCRYPTION_KEY)"
[ -n "$LIVE_KEY" ] || fail 2 "MARKETPLACE_SECRET_ENCRYPTION_KEY is not set in the live .env; the sealed-value check needs it"
DC=(docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE")
backup_cli() {
  "${DC[@]}" --profile ops run --rm --no-deps -T -e "FILE_STORAGE_S3_BUCKET=$APP_BUCKET" backup node_modules/.bin/tsx scripts/ops/backup-s3.ts "$@"
}

umask 077
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$BACKUPS/restore-test" || fail 2 "cannot create $BACKUPS/restore-test"
# Keep at most the last 2 earlier work folders (only encrypted files are ever left in them).
ls -1 "$BACKUPS/restore-test" | grep -E "$WORK_RE" | sort -r | awk 'NR>2' | while read -r old; do rm -rf "${BACKUPS:?}/restore-test/$old"; done
WORK="$BACKUPS/restore-test/$STAMP"
mkdir "$WORK" || fail 2 "cannot create $WORK"
heartbeat "$HB_URL/start"

# --- 1. download from the bucket (checksums verified by the CLI) ---------------------------------
if [ -z "$PREFIX" ]; then
  PREFIX="$(backup_cli latest daily | tail -1 | tr -d '\r')" || fail 3 "listing the bucket failed"
  [ "$PREFIX" != "none" ] || fail 3 "the bucket has no complete daily set"
  printf '%s' "$PREFIX" | grep -Eq "$PREFIX_RE" || fail 3 "unexpected answer from the bucket listing"
fi
log "restoring $PREFIX"
backup_cli get-set "$PREFIX" "/backups/restore-test/$STAMP" > /dev/null || fail 3 "downloading $PREFIX failed or a checksum didn't match"
[ -f "$WORK/manifest.json" ] || fail 3 "the downloaded set has no manifest"

EXPECTED_MIGRATION="$(manifest_value latestMigration)"
CRM_DB="$(manifest_value crmDatabase)"
FILE_DRIVER="$(manifest_value fileStorageDriver)"
FILE_COUNT="$(manifest_value fileCount)"
CREATED_AT="$(manifest_value createdAt)"
[ -n "$EXPECTED_MIGRATION" ] && [ -n "$CRM_DB" ] || fail 3 "the manifest lacks latestMigration or crmDatabase"
printf '%s' "$CREATED_AT" | grep -Eq '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$' || fail 3 "the manifest's createdAt is malformed"

# --- 2. decrypt ----------------------------------------------------------------------------------
for f in "$WORK"/*.age; do
  [ -f "$f" ] || continue
  age -d -i "$IDENTITY" -o "${f%.age}" "$f" || fail 4 "age could not decrypt $(basename "$f")"
done
for required in globals.sql crm.dump env; do
  [ -s "$WORK/$required" ] || fail 3 "the set has no $required"
done

# --- 3. the env copy must not carry the master key (spec §19) ------------------------------------
if grep -Eq '^[[:space:]]*(export[[:space:]]+)?MARKETPLACE_SECRET_ENCRYPTION_KEY=.' "$WORK/env"; then
  fail 6 "the backup's env copy carries MARKETPLACE_SECRET_ENCRYPTION_KEY; it must stay out of backups"
fi
if grep -qF -- "$LIVE_KEY" "$WORK/env"; then
  fail 6 "a line in the backup's env copy holds the live master key's value"
fi
grep -Eq '^POSTGRES_PASSWORD=.+' "$WORK/env" || fail 6 "the backup's env copy has no POSTGRES_PASSWORD line"

# --- 4. throwaway server: no network, limited memory, removed on exit ----------------------------
CONTAINER="unnatify-restore-test-$STAMP"
PASSWORD="$(od -An -tx1 -N16 /dev/urandom | tr -d ' \n')"
docker run -d --name "$CONTAINER" --network none --memory 2g --cpus 1 \
  -e POSTGRES_USER="$RESTORE_ADMIN" -e POSTGRES_PASSWORD="$PASSWORD" "$PG_IMAGE" > /dev/null \
  || fail 5 "could not start the throwaway PostgreSQL container"
# TCP readiness on loopback: the image's init-time server listens on the socket only, so this waits
# for the final server rather than the temporary one.
ready=0
for _ in $(seq 1 90); do
  if docker exec "$CONTAINER" pg_isready -h 127.0.0.1 -U "$RESTORE_ADMIN" -q > /dev/null 2>&1; then ready=1; break; fi
  sleep 2
done
[ "$ready" = 1 ] || fail 5 "the throwaway PostgreSQL did not become ready"

# --- 5. restore roles, then each database with its recorded name, owner and grants ---------------
for name in globals.sql crm.dump unnatividya.dump; do
  [ -f "$WORK/$name" ] || continue
  docker cp "$WORK/$name" "$CONTAINER:/tmp/$name" > /dev/null || fail 5 "docker cp of $name failed"
done
docker exec "$CONTAINER" psql -U "$RESTORE_ADMIN" -d postgres -v ON_ERROR_STOP=1 -q -f /tmp/globals.sql > /dev/null \
  || fail 5 "restoring roles (globals.sql) failed"
docker exec "$CONTAINER" pg_restore -U "$RESTORE_ADMIN" --create --exit-on-error -d postgres /tmp/crm.dump \
  || fail 5 "pg_restore of the CRM database failed"
if [ -f "$WORK/unnatividya.dump" ]; then
  docker exec "$CONTAINER" pg_restore -U "$RESTORE_ADMIN" --create --exit-on-error -d postgres /tmp/unnatividya.dump \
    || fail 5 "pg_restore of the website database failed"
fi
MEM="$(docker stats --no-stream --format '{{.MemUsage}}' "$CONTAINER" 2>/dev/null | tr -cd 'A-Za-z0-9./ ' )"

# --- 6. sanity checks ----------------------------------------------------------------------------
q() { docker exec "$CONTAINER" psql -U "$RESTORE_ADMIN" -d "$CRM_DB" -At -v ON_ERROR_STOP=1 -c "$1" | tr -d '\r'; }
positive() {
  local label="$1" value="$2"
  case "$value" in ''|*[!0-9]*) fail 6 "$label: no valid count" ;; esac
  [ "$value" -gt 0 ] || fail 6 "$label: 0 rows"
}
TENANTS="$(q 'select count(*) from "Tenant"')" || fail 6 "counting Tenant failed"
positive Tenant "$TENANTS"
USERS="$(q 'select count(*) from "User"')" || fail 6 "counting User failed"
positive User "$USERS"
APPLIED="$(q "select count(*) from \"SchemaMigration\" where status = 'APPLIED'")" || fail 6 "counting SchemaMigration failed"
positive SchemaMigration "$APPLIED"
LATEST="$(q "select id from \"SchemaMigration\" where status = 'APPLIED' and id ~ '^[0-9]' order by id desc limit 1")" || fail 6 "reading the latest migration failed"
[ "$LATEST" = "$EXPECTED_MIGRATION" ] || fail 6 "latest applied migration is '$LATEST' but the manifest says '$EXPECTED_MIGRATION'"

# --- 7. files ------------------------------------------------------------------------------------
FILES_CHECKED=0
FILE_ENTRIES=null
if [ "$FILE_DRIVER" = "local" ]; then
  [ -f "$WORK/files.tar.gz" ] || fail 3 "the set was made in local file mode but has no files archive"
  tar -tzf "$WORK/files.tar.gz" > "$WORK/files.list" || fail 6 "the files archive can't be listed"
  FILE_ENTRIES="$(wc -l < "$WORK/files.list" | tr -d ' ')"
  [ "$FILE_ENTRIES" = "$FILE_COUNT" ] || fail 6 "the files archive has $FILE_ENTRIES entries but the manifest says $FILE_COUNT"
  # An expired export's file is deleted on purpose by the exports.processExpiry job (the export is
  # marked EXPIRED; its FileObject row stays as history), so those rows are not expected in the archive.
  KEYS="$(q "select fo.\"storageKey\" from \"FileObject\" fo where fo.\"storageDriver\" = 'local' and fo.\"createdAt\" < '$CREATED_AT'::timestamptz and not exists (select 1 from \"ExportRequest\" er where fo.\"entityType\" = 'EXPORT_REQUEST' and er.id = fo.\"entityId\" and er.status = 'EXPIRED') order by random() limit $SAMPLE_FILES")" \
    || fail 6 "sampling FileObject keys failed"
  MISSING=0
  while IFS= read -r key; do
    [ -n "$key" ] || continue
    FILES_CHECKED=$((FILES_CHECKED + 1))
    grep -Fxq -- "./$key" "$WORK/files.list" || grep -Fxq -- "$key" "$WORK/files.list" || MISSING=$((MISSING + 1))
  done <<EOF
$KEYS
EOF
  [ "$MISSING" = 0 ] || fail 6 "$MISSING of $FILES_CHECKED sampled FileObject files are missing from the archive"
fi

# --- 8. the live master key opens the restored sealed values -------------------------------------
# Samples sealed "v1:" values from columns whose names suggest secrets (secretConfig, webhookToken,
# mfaSecret, config, ...). The temporary function lives only in this throwaway database session.
# psql also prints the CREATE FUNCTION status line, so only "v1:" lines are kept.
SEALED="$(q "create function pg_temp.sealed_samples(max_rows int) returns setof text language plpgsql as \$fn\$
declare r record; v text; n int := 0;
begin
  for r in select c.table_schema, c.table_name, c.column_name from information_schema.columns c
           join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
           where c.table_schema = 'public' and c.data_type in ('text', 'character varying', 'jsonb')
             and c.column_name ~* '(secret|token|key|config|password|seed|header|credential)'
  loop
    for v in execute format('select substring(%I::text from ''v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]*'') from %I.%I where %I::text like ''%%v1:%%'' limit 2',
                            r.column_name, r.table_schema, r.table_name, r.column_name)
    loop
      if v is not null then return next v; n := n + 1; if n >= max_rows then return; end if; end if;
    end loop;
  end loop;
end \$fn\$;
select * from pg_temp.sealed_samples(5);" | { grep -E '^v1:' || true; })" || fail 6 "sampling sealed values failed"
KEY_RESULT="$( { printf '%s\n' "$LIVE_KEY"; [ -z "$SEALED" ] || printf '%s\n' "$SEALED"; } \
  | docker run --rm -i --network none "$CRM_IMAGE_REF" node_modules/.bin/tsx scripts/ops/secret-key-check.ts)" \
  || fail 6 "the live master key does not open the sealed values in this backup"
SEALED_CHECKED="$(printf '%s' "$KEY_RESULT" | tail -1 | sed -n 's/.*"checked":\([0-9]*\).*/\1/p')"
[ -n "$SEALED_CHECKED" ] || fail 6 "the sealed-value check gave no result"
[ "$SEALED_CHECKED" != 0 ] || log "note: the restored database holds no sealed values yet; the key check had nothing to open"

# --- 9. clean up, report -------------------------------------------------------------------------
remove_container
rm -rf "$WORK"
WORK=""
printf '{"ok":true,"prefix":"%s","tenants":%s,"users":%s,"appliedMigrations":%s,"latestMigration":"%s","fileEntries":%s,"filesChecked":%s,"sealedChecked":%s,"memAfterRestore":"%s","seconds":%s}\n' \
  "$PREFIX" "$TENANTS" "$USERS" "$APPLIED" "$LATEST" "$FILE_ENTRIES" "$FILES_CHECKED" "$SEALED_CHECKED" "$MEM" "$(( $(date +%s) - STARTED_EPOCH ))"
heartbeat "$HB_URL"
exit 0
