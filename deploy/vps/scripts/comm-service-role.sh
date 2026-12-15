#!/usr/bin/env bash
# Communications P1 WP-2: the communications service database role (G2 design §3; owner decision:
# not created by a migration). Report: docs/communications-p1/reports/WP-4-WP-2-REPORT.md.
#
#   deploy/vps/scripts/comm-service-role.sh                    # create/repair the role and its grants, then check
#   deploy/vps/scripts/comm-service-role.sh --check            # read-only report; exit 0 if READY, 3 if not
#   deploy/vps/scripts/comm-service-role.sh --enable-login [--connection-limit N]
#                                                              # set the password at a prompt (\password), then LOGIN
#   deploy/vps/scripts/comm-service-role.sh --disable-login    # NOLOGIN and end its sessions (stop switch)
#
# Runs deploy/vps/sql/comm-service-role{,-check}.sql with psql inside the postgres container as the
# admin superuser: POSTGRES_ADMIN_USER from .env.db-admin or .env (crm_admin, whose socket login needs
# no password), else POSTGRES_USER from .env (the superuser crm_app before the restricted-login release).
# The CRM login whose read grant is applied is the DATABASE_URL user in .env (crm_app).
#
# No secret ever passes through this script: the password is typed at psql's \password prompt inside
# the container and leaves psql only as a SCRAM verifier. Put the same password into the service's
# database URL secret file yourself (COMM_DATABASE_URL_FILE; never in .env, a ticket or a command line).
#
# Order with the migrations doesn't matter: before migration 0172 this creates the role and the
# migration applies the grants; after it, this applies them. Run it again after the restricted-login
# release (harden-db-roles.sh): it moves schema comm to crm_owner and grants the new crm_app read access.
#
# Must run on bash 3.2 (the tests use macOS's /bin/bash): no mapfile, associative arrays or ${v,,}.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
VPS_DIR="$(dirname "$SCRIPT_DIR")"
SQL_DIR="$VPS_DIR/sql"
ENV_FILE="$VPS_DIR/.env"
DB_ADMIN_ENV_FILE="$VPS_DIR/.env.db-admin"
DC=(docker compose -f "$VPS_DIR/docker-compose.yml" --env-file "$ENV_FILE")
SERVICE_ROLE="comm_service"

log() { printf '==> %s\n' "$*"; }
fail() { printf '!! comm-service-role: %s\n' "$2" >&2; exit "$1"; }
usage() { echo "Usage: $0 [--check | --enable-login [--connection-limit N] | --disable-login]" >&2; exit 2; }

MODE="apply"
CONNECTION_LIMIT="5"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --check) [ "$MODE" = "apply" ] || usage; MODE="check" ;;
    --enable-login) [ "$MODE" = "apply" ] || usage; MODE="enable" ;;
    --disable-login) [ "$MODE" = "apply" ] || usage; MODE="disable" ;;
    --connection-limit) [ "$#" -ge 2 ] || usage; CONNECTION_LIMIT="$2"; shift ;;
    *) usage ;;
  esac
  shift
done
if [ "$CONNECTION_LIMIT" != "5" ] && [ "$MODE" != "enable" ]; then usage; fi
printf '%s' "$CONNECTION_LIMIT" | grep -Eq '^[1-9][0-9]?$' && [ "$CONNECTION_LIMIT" -le 50 ] \
  || fail 2 "--connection-limit must be a whole number from 1 to 50 (the measured pool budget; placeholder 5 until group 4)"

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
# The user of a postgresql:// URL (the last @ ends the user info).
url_user() {
  local rest
  case "$1" in postgres://*|postgresql://*) ;; *) return 1 ;; esac
  rest="${1#*://}"
  case "$rest" in *@*) ;; *) return 1 ;; esac
  rest="${rest%@*}"
  printf '%s' "${rest%%:*}"
}
valid_identifier() { printf '%s' "$1" | grep -Eq '^[a-z_][a-z0-9_]{0,62}$'; }

[ -f "$ENV_FILE" ] || fail 2 "missing $ENV_FILE"
for file in comm-service-role.sql comm-service-role-check.sql; do
  [ -f "$SQL_DIR/$file" ] || fail 2 "missing $SQL_DIR/$file"
done
POSTGRES_DB="$(env_value "$ENV_FILE" POSTGRES_DB)"
[ -n "$POSTGRES_DB" ] || fail 2 "POSTGRES_DB is not set in .env"
valid_identifier "$POSTGRES_DB" || fail 2 "POSTGRES_DB must be a lower-case identifier"
ADMIN="$(env_value "$DB_ADMIN_ENV_FILE" POSTGRES_ADMIN_USER)"
[ -n "$ADMIN" ] || ADMIN="$(env_value "$ENV_FILE" POSTGRES_ADMIN_USER)"
[ -n "$ADMIN" ] || ADMIN="$(env_value "$ENV_FILE" POSTGRES_USER)"
[ -n "$ADMIN" ] || fail 2 "no admin login: set POSTGRES_ADMIN_USER (crm_admin) in .env.db-admin, or POSTGRES_USER in .env"
valid_identifier "$ADMIN" || fail 2 "the admin login must be a lower-case identifier"
[ "$ADMIN" != "$SERVICE_ROLE" ] || fail 2 "the admin login can't be $SERVICE_ROLE"
APP_ROLE="$(url_user "$(env_value "$ENV_FILE" DATABASE_URL)")" || fail 2 "DATABASE_URL in .env is not a postgresql:// URL with a user"
valid_identifier "$APP_ROLE" || fail 2 "the DATABASE_URL user must be a lower-case identifier"
[ "$APP_ROLE" != "$SERVICE_ROLE" ] || fail 2 "DATABASE_URL must not be the communications service login"

PSQL_VARS=(-v "service_role=$SERVICE_ROLE" -v "app_role=$APP_ROLE")
run_psql() {
  "${DC[@]}" exec -T postgres psql -X -v ON_ERROR_STOP=1 -U "$ADMIN" -d "$POSTGRES_DB" "${PSQL_VARS[@]}" -f -
}

CHECK_OUTPUT=""
run_check() {
  CHECK_OUTPUT="$(run_psql < "$SQL_DIR/comm-service-role-check.sql" 2>&1)"
  local rc=$?
  printf '%s\n' "$CHECK_OUTPUT"
  [ "$rc" -eq 0 ] || fail 1 "comm-service-role-check.sql failed (exit $rc); is the postgres container up, and does $ADMIN exist?"
}
verdict() { printf '%s\n' "$CHECK_OUTPUT" | tr -d '\r' | grep -v '^[[:space:]]*$' | tail -1; }

case "$MODE" in
  check)
    run_check
    [ "$(verdict)" = "READY" ] && exit 0
    exit 3
    ;;
  apply)
    log "Creating or repairing $SERVICE_ROLE and its grants (as $ADMIN, database $POSTGRES_DB, CRM login $APP_ROLE)"
    run_psql < "$SQL_DIR/comm-service-role.sql" || fail 1 "comm-service-role.sql failed; nothing was changed (one transaction). Read the error above"
    log "Check"
    run_check
    if [ "$(verdict)" = "READY" ]; then
      log "READY. The login stays as it was; to enable it: $0 --enable-login [--connection-limit N]"
      exit 0
    fi
    if printf '%s\n' "$CHECK_OUTPUT" | grep -q 'schema comm is not migrated yet'; then
      log "Role created; migration 0172 applies its grants when it runs (deploy.sh). Run --check afterwards."
      exit 0
    fi
    fail 1 "the check doesn't say READY; fix the failing line above"
    ;;
  enable)
    [ -t 0 ] && [ -t 1 ] || fail 2 "--enable-login asks for the password at a prompt: run it in an interactive terminal (tmux), not from a pipe or a script"
    log "Set the password for $SERVICE_ROLE at the prompt (typed twice; it is sent as a SCRAM verifier, never as text)."
    log "Use a fresh random value from the password manager (URL-safe, for example openssl rand -hex 24 in a private terminal)."
    "${DC[@]}" exec postgres psql -X -v ON_ERROR_STOP=1 -U "$ADMIN" -d "$POSTGRES_DB" -c "\\password $SERVICE_ROLE" \
      || fail 1 "setting the password failed; the login was not enabled"
    printf '%s\n' "alter role :\"service_role\" login connection limit $CONNECTION_LIMIT;" | run_psql \
      || fail 1 "enabling the login failed"
    log "Login enabled with connection limit $CONNECTION_LIMIT. Check"
    run_check
    [ "$(verdict)" = "READY" ] || fail 1 "the check doesn't say READY; fix the failing line above"
    log "READY. Write the database URL secret file for the service now (COMM_DATABASE_URL_FILE, mode 0400)."
    exit 0
    ;;
  disable)
    log "Disabling the $SERVICE_ROLE login and ending its sessions"
    printf '%s\n' \
      "alter role :\"service_role\" nologin;" \
      "select count(pg_terminate_backend(pid)) as ended_sessions from pg_stat_activity where usename = :'service_role';" \
      | run_psql || fail 1 "disabling the login failed"
    run_check
    log "Login disabled. Grants are kept; --enable-login turns it back on."
    exit 0
    ;;
esac
