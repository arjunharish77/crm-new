#!/usr/bin/env bash
# Phase B B2-5 / B2-6: the restricted CRM database login (owner decision D5 = A; Communications P0
# group 2, decision 3). Operator runbook: docs/runbooks/RESTRICTED_LOGIN_RELEASE.md.
#
#   deploy/vps/scripts/harden-db-roles.sh             # check, harden, check (the last line must say HARDENED)
#   deploy/vps/scripts/harden-db-roles.sh --check     # read-only report; exit 0 if HARDENED, 3 if not
#   deploy/vps/scripts/harden-db-roles.sh --rollback  # back to today's shape (app login superuser and owner)
#
# Runs deploy/vps/sql/{check-db-roles,harden-db-roles,harden-db-roles-rollback}.sql with psql inside
# the postgres container, as POSTGRES_ADMIN_USER (crm_admin; its socket login needs no password).
# Everything is read from the env files, so the database ends up with exactly the logins the
# services will use:
#   deploy/vps/.env           POSTGRES_DB; DATABASE_URL and DIRECT_DATABASE_URL, both the app login
#                             (crm_app, with its NEW password; ml-service reads DIRECT_DATABASE_URL
#                             first, so it must not be the owner); UNNATIVIDYA_POSTGRES_DB/_USER
#   deploy/vps/.env.db-admin  POSTGRES_ADMIN_USER (crm_admin); DIRECT_DATABASE_URL, the owner login
#                             (crm_owner) that only the `migrate` service reads
# Passwords go to psql on stdin (`\set`), never on a command line, and are never printed.
#
# Must run on bash 3.2 (the tests use macOS's /bin/bash): no mapfile, associative arrays or ${v,,}.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
VPS_DIR="$(dirname "$SCRIPT_DIR")"
SQL_DIR="$VPS_DIR/sql"
ENV_FILE="$VPS_DIR/.env"
DB_ADMIN_ENV_FILE="$VPS_DIR/.env.db-admin"
DC=(docker compose -f "$VPS_DIR/docker-compose.yml" --env-file "$ENV_FILE")

log() { printf '==> %s\n' "$*"; }
fail() { printf '!! harden-db-roles: %s\n' "$2" >&2; exit "$1"; }

usage() { echo "Usage: $0 [--check | --rollback]" >&2; exit 2; }
MODE="harden"
case "${1:-}" in
  "") ;;
  --check) MODE="check" ;;
  --rollback) MODE="rollback" ;;
  *) usage ;;
esac
[ "$#" -le 1 ] || usage

# Read one key from an env file without sourcing it. The last occurrence wins; one pair of
# surrounding quotes is removed.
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

# postgresql://user:password@host:port/database?options -> one field.
url_field() {
  local url="$1" field="$2" rest userinfo
  case "$url" in postgres://*|postgresql://*) ;; *) return 1 ;; esac
  rest="${url#*://}"
  case "$rest" in *@*) ;; *) return 1 ;; esac
  # The LAST @ ends the user info, as in Node's URL parser (an unescaped @ in a password then fails
  # the password check instead of silently splitting it).
  userinfo="${rest%@*}"
  case "$field" in
    user) printf '%s' "${userinfo%%:*}" ;;
    password) case "$userinfo" in *:*) printf '%s' "${userinfo#*:}" ;; esac ;;
    database) rest="${rest##*@}"; rest="${rest#*/}"; printf '%s' "${rest%%\?*}" ;;
  esac
}

valid_identifier() { printf '%s' "$1" | grep -Eq '^[a-z_][a-z0-9_]{0,62}$'; }
# The same rule the SQL enforces: URL-safe, so the password can sit in DATABASE_URL unescaped, and
# never the env-file placeholders (replace-with-...), which would otherwise pass.
valid_password() {
  printf '%s' "$1" | grep -Eq '^[A-Za-z0-9._~-]{24,}$' || return 1
  ! printf '%s' "$1" | grep -qi 'replace-with'
}

[ -f "$ENV_FILE" ] || fail 2 "missing $ENV_FILE"
for file in check-db-roles.sql harden-db-roles.sql harden-db-roles-rollback.sql; do
  [ -f "$SQL_DIR/$file" ] || fail 2 "missing $SQL_DIR/$file"
done

POSTGRES_DB="$(env_value "$ENV_FILE" POSTGRES_DB)"
[ -n "$POSTGRES_DB" ] || fail 2 "POSTGRES_DB is not set in .env"
ADMIN="$(env_value "$DB_ADMIN_ENV_FILE" POSTGRES_ADMIN_USER)"
[ -n "$ADMIN" ] || ADMIN="$(env_value "$ENV_FILE" POSTGRES_ADMIN_USER)"
APP_URL="$(env_value "$ENV_FILE" DATABASE_URL)"
APP_ROLE="$(url_field "$APP_URL" user)" || fail 2 "DATABASE_URL in .env is not a postgresql:// URL with a user"
APP_DB="$(url_field "$APP_URL" database)"
OWNER_URL="$(env_value "$DB_ADMIN_ENV_FILE" DIRECT_DATABASE_URL)"
OWNER_ROLE="crm_owner"
if [ -n "$OWNER_URL" ]; then
  OWNER_ROLE="$(url_field "$OWNER_URL" user)" || fail 2 "DIRECT_DATABASE_URL in .env.db-admin is not a postgresql:// URL with a user"
fi
WEBSITE_DB="$(env_value "$ENV_FILE" UNNATIVIDYA_POSTGRES_DB)"
WEBSITE_ROLE="$(env_value "$ENV_FILE" UNNATIVIDYA_POSTGRES_USER)"

valid_identifier "$APP_ROLE" || fail 2 "the DATABASE_URL user must be a lower-case identifier"
valid_identifier "$OWNER_ROLE" || fail 2 "the .env.db-admin DIRECT_DATABASE_URL user must be a lower-case identifier"
[ "$APP_DB" = "$POSTGRES_DB" ] || fail 2 "DATABASE_URL names database '$APP_DB', but POSTGRES_DB is '$POSTGRES_DB'"
[ -z "$WEBSITE_DB" ] || valid_identifier "$WEBSITE_DB" || fail 2 "UNNATIVIDYA_POSTGRES_DB must be a lower-case identifier"
[ -z "$WEBSITE_ROLE" ] || valid_identifier "$WEBSITE_ROLE" || fail 2 "UNNATIVIDYA_POSTGRES_USER must be a lower-case identifier"

if [ "$MODE" = "check" ] && [ -z "$ADMIN" ]; then ADMIN="$(env_value "$ENV_FILE" POSTGRES_USER)"; fi
[ -n "$ADMIN" ] || fail 2 "POSTGRES_ADMIN_USER is not set (deploy/vps/.env.db-admin); it names the admin superuser, crm_admin"
valid_identifier "$ADMIN" || fail 2 "POSTGRES_ADMIN_USER must be a lower-case identifier"
if [ "$MODE" != "check" ]; then
  [ "$ADMIN" != "$APP_ROLE" ] || fail 2 "POSTGRES_ADMIN_USER is the app login ($APP_ROLE); it must be the separate admin superuser (crm_admin)"
  [ "$ADMIN" != "$OWNER_ROLE" ] || fail 2 "POSTGRES_ADMIN_USER is the owner login ($OWNER_ROLE); it must be the separate admin superuser (crm_admin)"
fi

PSQL_VARS=(-v "app_role=$APP_ROLE" -v "owner_role=$OWNER_ROLE" -v "admin_role=$ADMIN" -v "website_db=$WEBSITE_DB" -v "website_role=$WEBSITE_ROLE")

# psql inside the postgres container, reading the SQL (and any \set preamble) from stdin.
run_psql() {
  "${DC[@]}" exec -T postgres psql -X -v ON_ERROR_STOP=1 -U "$ADMIN" -d "$POSTGRES_DB" "${PSQL_VARS[@]}" -f -
}

CHECK_OUTPUT=""
run_check() {
  CHECK_OUTPUT="$(run_psql < "$SQL_DIR/check-db-roles.sql" 2>&1)"
  local rc=$?
  printf '%s\n' "$CHECK_OUTPUT"
  [ "$rc" -eq 0 ] || fail 1 "check-db-roles.sql failed (exit $rc); is the postgres container up, and does $ADMIN exist?"
}
verdict() { printf '%s\n' "$CHECK_OUTPUT" | tr -d '\r' | grep -v '^[[:space:]]*$' | tail -1; }

case "$MODE" in
  check)
    run_check
    [ "$(verdict)" = "HARDENED" ] && exit 0
    exit 3
    ;;
  rollback)
    log "Rolling back: $APP_ROLE becomes a superuser and the owner again; PUBLIC gets TEMP and CONNECT back"
    run_psql < "$SQL_DIR/harden-db-roles-rollback.sql" || fail 1 "the rollback failed; nothing was changed (one transaction)"
    log "After the rollback"
    run_check
    log "Rolled back. Keep the current .env (crm_app's password there still works); start web, worker and ml-service again."
    exit 0
    ;;
esac

# --- harden ----------------------------------------------------------------------------------------
APP_PASSWORD="$(url_field "$APP_URL" password)"
DIRECT_URL="$(env_value "$ENV_FILE" DIRECT_DATABASE_URL)"
[ -n "$OWNER_URL" ] || fail 2 "DIRECT_DATABASE_URL (the owner login, $OWNER_ROLE) is not set in .env.db-admin"
OWNER_PASSWORD="$(url_field "$OWNER_URL" password)"
[ "$(url_field "$OWNER_URL" database)" = "$POSTGRES_DB" ] || fail 2 "the .env.db-admin DIRECT_DATABASE_URL must name database $POSTGRES_DB"
if [ -n "$DIRECT_URL" ] && [ "$(url_field "$DIRECT_URL" user)" != "$APP_ROLE" ]; then
  fail 2 "DIRECT_DATABASE_URL in .env must be the app login ($APP_ROLE), like DATABASE_URL: ml-service reads it first. The owner login belongs in .env.db-admin only"
fi
[ "$OWNER_ROLE" != "$APP_ROLE" ] || fail 2 "the owner login and the app login must differ"
valid_password "$APP_PASSWORD" || fail 2 "crm_app's password in DATABASE_URL must be a new password, not the placeholder, of at least 24 characters of A-Z a-z 0-9 . _ ~ - (generate: openssl rand -hex 24)"
valid_password "$OWNER_PASSWORD" || fail 2 "crm_owner's password in .env.db-admin must be a new password, not the placeholder, of at least 24 characters of A-Z a-z 0-9 . _ ~ - (generate: openssl rand -hex 24)"
[ "$APP_PASSWORD" != "$OWNER_PASSWORD" ] || fail 2 "the app and owner passwords must differ"
if [ -f "$DB_ADMIN_ENV_FILE" ] && [ "$(ls -l "$DB_ADMIN_ENV_FILE" | cut -c5-10)" != "------" ]; then
  printf 'warning: .env.db-admin should be mode 0600 (chmod 600 %s)\n' "$DB_ADMIN_ENV_FILE" >&2
fi

log "Before (as $ADMIN, database $POSTGRES_DB; app $APP_ROLE, owner $OWNER_ROLE)"
run_check
log "Hardening"
{
  printf '\\set app_password %s\n' "'$APP_PASSWORD'"
  printf '\\set owner_password %s\n' "'$OWNER_PASSWORD'"
  cat "$SQL_DIR/harden-db-roles.sql"
} | run_psql || fail 1 "harden-db-roles.sql failed; nothing was changed (it runs in one transaction). Read the error above"
log "After"
run_check
if [ "$(verdict)" != "HARDENED" ]; then
  fail 1 "the check doesn't say HARDENED. Fix the failing line, or roll back: $0 --rollback"
fi
log "HARDENED. Start web, worker and ml-service, then run the checks in docs/runbooks/RESTRICTED_LOGIN_RELEASE.md"
