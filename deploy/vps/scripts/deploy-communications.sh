#!/usr/bin/env bash
# Communications P1 (WP-3; p1-1 Task P1-1.7): deploy ONLY the communications containers
# (communications-sender, communications-events and, if it isn't running, comm-redis; Compose
# profile `comm`). It never stops, recreates or pulls web, worker, the website, voice-bot,
# ml-service, postgres, redis or caddy, and it runs no migration (migrations go through deploy.sh).
# Run it inside tmux, from the VPS checkout:
#
#   deploy/vps/scripts/deploy-communications.sh sha-1a2b3c4             # pull COMM_IMAGE:sha-1a2b3c4
#   deploy/vps/scripts/deploy-communications.sh sha-1a2b3c4 --build     # build it on this server instead
#   deploy/vps/scripts/deploy-communications.sh sha-1a2b3c4 --allow-unready crm_ping
#   deploy/vps/scripts/deploy-communications.sh sha-1a2b3c4 --with-provisioner   # P2 only, see below
#
# 1. Sets COMM_VERSION in deploy/vps/.env, then pulls (or with --build, builds the Dockerfile target
#    `communications`) the image. A failure here changes nothing and puts the version back.
# 2. Makes sure comm-redis is up and healthy (`up -d --no-deps --wait`; a running, unchanged
#    comm-redis is left alone, so queued work survives).
# 3. Recreates communications-events and communications-sender on the new version with
#    `up -d --no-deps --wait` (their /livez healthchecks), then asks each one's /readyz.
# 4. Not live, or not ready: the previous COMM_VERSION is started again (or, on a first deploy or a
#    redeploy of the same version, the two containers are stopped: they fail closed) and the script
#    exits non-zero. A signal (Ctrl-C, dropped SSH) does the same.
#
# --allow-unready a,b   readiness checks that may fail without a revert (their codes are still
#                       printed). Typical for a dark bring-up before P1 release step 4:
#                       `crm_ping` (CRM internal API still off). Names are the /readyz check names,
#                       e.g. crm_ping, db, redis, file.comm_aws_ses_sender.
# --with-provisioner   also pull/recreate/check communications-provisioner (P2 domain setup) with the
#                       other two, and include it in a revert. Without the flag (the default) the
#                       provisioner is never pulled, started, stopped or checked: P2 is not active in P1.
#                       Its own key rotation stays a single-container recreate:
#                       `--profile comm up -d --no-deps --force-recreate communications-provisioner`.
# The history line (deploy/vps/.deploy-history-comm) is "<UTC time> <version> <ready|ready-with-allowed>".
set -euo pipefail

VPS_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="$VPS_DIR/.env"
HISTORY="$VPS_DIR/.deploy-history-comm"
DC=(docker compose -f "$VPS_DIR/docker-compose.yml" --env-file "$ENV_FILE" --profile comm)
APP_SERVICES="communications-events communications-sender"

usage() {
  echo "Usage: $0 <version> [--build] [--allow-unready check1,check2] [--with-provisioner]" >&2
  exit 2
}

VERSION=""
BUILD=0
ALLOW=""
WITH_PROVISIONER=0
while [ $# -gt 0 ]; do
  case "$1" in
    --build) BUILD=1 ;;
    --with-provisioner) WITH_PROVISIONER=1 ;;
    --allow-unready)
      [ $# -ge 2 ] || usage
      ALLOW="$2"; shift ;;
    -*) usage ;;
    *) [ -z "$VERSION" ] || usage; VERSION="$1" ;;
  esac
  shift
done
[ -n "$VERSION" ] || usage
printf '%s' "$VERSION" | grep -Eq '^[A-Za-z0-9._-]{1,128}$' || { echo "!! Invalid version: use letters, digits, '.', '_' or '-'." >&2; exit 2; }
if [ -n "$ALLOW" ]; then
  printf '%s' "$ALLOW" | grep -Eq '^[A-Za-z0-9._-]+(,[A-Za-z0-9._-]+)*$' || { echo "!! --allow-unready takes a comma list of check names" >&2; exit 2; }
fi
[ -f "$ENV_FILE" ] || { echo "!! $ENV_FILE is missing" >&2; exit 2; }
# P2: the provisioner joins the same pull/recreate/readiness/revert path only when asked for.
if [ "$WITH_PROVISIONER" = 1 ]; then APP_SERVICES="$APP_SERVICES communications-provisioner"; fi

current_version() { grep -E '^COMM_VERSION=' "$ENV_FILE" | tail -1 | cut -d= -f2- || true; }
set_version() {
  local tmp; tmp="$(mktemp)"
  grep -vE '^COMM_VERSION=' "$ENV_FILE" > "$tmp" || true
  printf 'COMM_VERSION=%s\n' "$1" >> "$tmp"
  cat "$tmp" > "$ENV_FILE"; rm -f "$tmp"
}

# /readyz inside the container (no published port). Prints the checks and codes (booleans and
# stable codes only; the endpoint never returns values) and exits 0 only when every failing check is
# in the allowed list. Exit 3 = ready only because of allowed failures.
READY_JS='
const allowed = new Set((process.argv[1] || "").split(",").filter(Boolean));
fetch("http://127.0.0.1:8080/readyz").then(r => r.json()).then(body => {
  const codes = body.codes || {};
  const blocking = Object.keys(codes).filter(name => !allowed.has(name));
  console.log(JSON.stringify({ ready: body.ready === true, checks: body.checks || {}, codes }));
  process.exit(blocking.length ? 1 : Object.keys(codes).length ? 3 : 0);
}).catch(error => { console.error("readyz unreachable: " + (error && error.name)); process.exit(1); });
'
READY_STATE="ready"
check_ready() {
  local service="$1" rc=0
  "${DC[@]}" exec -T "$service" node -e "$READY_JS" "$ALLOW" || rc=$?
  if [ "$rc" = 3 ]; then READY_STATE="ready-with-allowed"; return 0; fi
  return "$rc"
}

PREVIOUS="$(current_version)"
echo "==> Deploying communications $VERSION (running now: ${PREVIOUS:-none})"

# Puts COMM_VERSION back as it was (removed again on a first deploy, so Compose's default applies).
restore_version() {
  if [ -n "$PREVIOUS" ]; then set_version "$PREVIOUS"; return; fi
  local tmp; tmp="$(mktemp)"
  grep -vE '^COMM_VERSION=' "$ENV_FILE" > "$tmp" || true
  cat "$tmp" > "$ENV_FILE"; rm -f "$tmp"
}

# Failed before the communications containers were touched: put the version back and exit.
abort() {
  echo "!! $1" >&2
  restore_version
  exit 1
}

revert() {
  trap '' INT TERM HUP
  echo "!! $1" >&2
  restore_version
  if [ -n "$PREVIOUS" ] && [ "$PREVIOUS" != "$VERSION" ]; then
    echo "==> Starting the communications containers again on $PREVIOUS" >&2
    # shellcheck disable=SC2086
    "${DC[@]}" up -d --no-deps --wait --wait-timeout 180 $APP_SERVICES \
      || echo "!! They didn't come up cleanly on $PREVIOUS either; check: ${DC[*]} logs --tail 100 $APP_SERVICES" >&2
  else
    echo "==> No other version to go back to: stopping the communications containers (fail closed; queued work waits)" >&2
    # shellcheck disable=SC2086
    "${DC[@]}" stop $APP_SERVICES || echo "!! Couldn't stop them; check: ${DC[*]} ps" >&2
  fi
  exit 1
}

# The compose file must know the services (an old checkout would silently do something else).
SERVICES="$("${DC[@]}" config --services 2>&1)" || { echo "!! docker compose config failed; nothing was changed: $SERVICES" >&2; exit 1; }
for service in comm-redis $APP_SERVICES; do
  grep -qx "$service" <<< "$SERVICES" || { echo "!! docker-compose.yml has no '$service' service (profile comm). Update the VPS checkout; nothing was changed." >&2; exit 1; }
done

set_version "$VERSION"
if [ "$BUILD" = 1 ]; then
  echo "==> Building the communications image (Dockerfile target communications)"
  # Both containers run the same image tag; building it once through the sender is enough.
  "${DC[@]}" build communications-sender || abort "The image build failed; nothing was changed."
else
  echo "==> Pulling the communications image"
  # shellcheck disable=SC2086
  "${DC[@]}" pull $APP_SERVICES || abort "Couldn't pull $VERSION; nothing was changed. Is COMM_IMAGE/the version right (or build it here with --build)?"
fi

echo "==> Making sure comm-redis is up"
"${DC[@]}" up -d --no-deps --wait --wait-timeout 180 comm-redis || abort "comm-redis isn't healthy (check COMM_REDIS_PASSWORD_HOST_FILE); the communications containers were not changed."

trap 'revert "Interrupted by a signal."' INT TERM HUP
echo "==> Recreating $APP_SERVICES on $VERSION"
# shellcheck disable=SC2086
"${DC[@]}" up -d --no-deps --wait --wait-timeout 180 $APP_SERVICES || revert "The communications containers didn't become healthy (/livez). See: ${DC[*]} logs --tail 100 $APP_SERVICES"

for service in $APP_SERVICES; do
  echo "==> Readiness of $service"
  check_ready "$service" || revert "$service isn't ready (codes above). Allowed to fail: ${ALLOW:-none}."
done
trap - INT TERM HUP

printf '%s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$VERSION" "$READY_STATE" >> "$HISTORY"
echo "==> Deployed communications $VERSION ($READY_STATE)"
