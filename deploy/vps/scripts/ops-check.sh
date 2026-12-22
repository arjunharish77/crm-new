#!/usr/bin/env bash
# Phase B B3-2 (built 22 Dec 2026; OPS-3): the 5-minute host check.
#
# Run by root's cron every 5 minutes (docs/runbooks/MONITORING.md):
#   */5 * * * * /opt/unnatify-crm/deploy/vps/scripts/ops-check.sh >> /var/log/unnatify-ops-check.log 2>&1
#
# It checks disk, memory, container health, PostgreSQL connections and long transactions, Redis memory,
# clock sync and the app's queue/outbox numbers (scripts/ops/ops-metrics.ts --check, run in the worker
# container), then sends ONE heartbeat to the external monitor (Better Stack, owner decision D3):
#   all fine  -> GET  $OPS_HEARTBEAT_URL
#   problems  -> POST $OPS_HEARTBEAT_URL/fail with the reasons ("disk:/:91%; container:worker:unhealthy"), max 1 KB.
# Alerts are delivered by the monitor, never by this server; a dead server simply stops the heartbeat.
#
# Restart rule: only web and worker, and only after OPS_RESTART_AFTER consecutive "unhealthy" checks
# (default 3 = 15 minutes): one `docker compose restart <svc>`, reported as "restarted:<svc>". PostgreSQL,
# Redis, Caddy and the Communications containers are never restarted automatically. The Docker socket is
# never mounted into a container; the restart runs here on the host.
#
# Settings: deploy/vps/.env.ops (mode 0600, git-ignored; template deploy/vps/ops.env.example).
# Reasons never contain personal data. bash 3.2-compatible (the tests run it with macOS's /bin/bash).
set -u

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
VPS_DIR="$(dirname "$SCRIPT_DIR")"
COMPOSE_FILE="$VPS_DIR/docker-compose.yml"
ENV_FILE="$VPS_DIR/.env"
OPS_ENV_FILE="${OPS_ENV_FILE:-$VPS_DIR/.env.ops}"
DB_ADMIN_ENV_FILE="$VPS_DIR/.env.db-admin"
STATE_DIR="$VPS_DIR/backups"
STATE_FILE="$STATE_DIR/.ops-state"
LOCK_DIR="$STATE_DIR/.ops-check.lock"

log() { printf '%s ops-check: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# Read one key from an env file without sourcing it; the last occurrence wins; one pair of quotes removed.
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

# A setting: the environment first (tests, one-off runs), then .env.ops, then the default.
setting() {
  local key="$1" default="$2" value
  eval "value=\${$key:-}"
  [ -n "$value" ] || value="$(env_value "$OPS_ENV_FILE" "$key")"
  [ -n "$value" ] || value="$default"
  printf '%s' "$value"
}

HB_URL="$(setting OPS_HEARTBEAT_URL "")"
if [ -z "$HB_URL" ]; then
  log "OPS_HEARTBEAT_URL is required (set it in $OPS_ENV_FILE; never paste it into chat)"
  exit 2
fi
DISK_WARN_PCT="$(setting OPS_DISK_WARN_PCT 80)"
MEM_MIN_MB="$(setting OPS_MEM_MIN_AVAILABLE_MB 750)"
DB_CONN_MAX_PCT="$(setting OPS_DB_CONN_MAX_PCT 80)"
LONG_TX_SECONDS="$(setting OPS_LONG_TX_SECONDS 300)"
REDIS_MAX_PCT="$(setting OPS_REDIS_MAX_PCT 80)"
RESTART_AFTER="$(setting OPS_RESTART_AFTER 3)"
SERVICES="$(setting OPS_SERVICES "postgres redis web worker caddy communications-sender communications-events communications-provisioner comm-redis")"
MEMINFO_FILE="$(setting OPS_MEMINFO_FILE /proc/meminfo)"
COMM_READY_SERVICES="$(setting OPS_COMM_READY_SERVICES "communications-sender communications-events communications-provisioner")"

# Never read the terminal (22 Dec 2026): `timeout` runs each command in its own process group, and
# `docker compose exec` keeps stdin open, so a run started by hand from a shell got stopped by the
# terminal (SIGTTIN) at every container step until its 60-second limit. Cron has no terminal; a
# manual run now behaves the same as cron.
exec </dev/null

mkdir -p "$STATE_DIR"
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  # A previous run is still going (or died and left the lock): give it 10 minutes, then take over.
  if [ -n "$(find "$LOCK_DIR" -maxdepth 0 -mmin +10 2>/dev/null)" ]; then
    rm -rf "$LOCK_DIR"; mkdir "$LOCK_DIR" 2>/dev/null || exit 0
  else
    log "previous run still active; skipping"
    exit 0
  fi
fi
trap 'rm -rf "$LOCK_DIR"' EXIT

with_timeout() {
  local seconds="$1"; shift
  if command -v timeout >/dev/null 2>&1; then timeout "$seconds" "$@"; else "$@"; fi
}
dc() { with_timeout 60 docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"; }

BREACHES=""
breach() { if [ -z "$BREACHES" ]; then BREACHES="$1"; else BREACHES="$BREACHES; $1"; fi; }
is_number() { case "$1" in ''|*[!0-9]*) return 1 ;; *) return 0 ;; esac; }

# --- 1. disk -------------------------------------------------------------------------------------
check_mount() {
  local mount="$1" pct
  pct="$(df -P "$mount" 2>/dev/null | awk 'NR==2 { gsub(/%/, "", $5); print $5 }')"
  if ! is_number "$pct"; then breach "disk:$mount:unreadable"; return; fi
  if [ "$pct" -gt "$DISK_WARN_PCT" ]; then breach "disk:$mount:$pct%"; fi
}
check_mount /
DOCKER_ROOT="$(with_timeout 20 docker info -f '{{.DockerRootDir}}' 2>/dev/null || true)"
if [ -n "$DOCKER_ROOT" ] && [ "$DOCKER_ROOT" != "/" ]; then
  root_dev="$(df -P / 2>/dev/null | awk 'NR==2 { print $1 }')"
  docker_dev="$(df -P "$DOCKER_ROOT" 2>/dev/null | awk 'NR==2 { print $1 }')"
  if [ -n "$docker_dev" ] && [ "$docker_dev" != "$root_dev" ]; then check_mount "$DOCKER_ROOT"; fi
fi

# --- 2. memory -----------------------------------------------------------------------------------
avail_kb="$(awk '/^MemAvailable:/ { print $2 }' "$MEMINFO_FILE" 2>/dev/null)"
if is_number "$avail_kb"; then
  avail_mb=$((avail_kb / 1024))
  if [ "$avail_mb" -lt "$MEM_MIN_MB" ]; then breach "memory:available<${MEM_MIN_MB}MB(${avail_mb}MB)"; fi
else
  breach "memory:unreadable"
fi

# --- 3. containers -------------------------------------------------------------------------------
# --profile comm: the Communications containers live in that compose profile; without it they aren't listed.
PS_OUT="$(dc --profile comm ps -a --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null)"
PS_RC=$?
if [ "$PS_RC" -ne 0 ]; then breach "docker:compose-ps-failed"; fi
service_status() { printf '%s\n' "$PS_OUT" | awk -v s="$1" '$1 == s { print $2 " " $3; exit }'; }
WEB_UNHEALTHY=0
WORKER_UNHEALTHY=0
WORKER_RUNNING=0
for svc in $SERVICES; do
  status="$(service_status "$svc")"
  state="${status%% *}"
  health=""
  case "$status" in *" "*) health="${status#* }" ;; esac
  if [ "$PS_RC" -ne 0 ]; then continue; fi
  if [ -z "$status" ]; then breach "container:$svc:missing"; continue; fi
  if [ "$state" != "running" ]; then breach "container:$svc:$state"; continue; fi
  [ "$svc" = "worker" ] && WORKER_RUNNING=1
  if [ "$health" = "unhealthy" ]; then
    breach "container:$svc:unhealthy"
    [ "$svc" = "web" ] && WEB_UNHEALTHY=1
    [ "$svc" = "worker" ] && WORKER_UNHEALTHY=1
  fi
done

# --- 4. PostgreSQL -------------------------------------------------------------------------------
POSTGRES_DB="$(env_value "$ENV_FILE" POSTGRES_DB)"
ADMIN="$(env_value "$DB_ADMIN_ENV_FILE" POSTGRES_ADMIN_USER)"
[ -n "$ADMIN" ] || ADMIN="$(env_value "$ENV_FILE" POSTGRES_ADMIN_USER)"
[ -n "$ADMIN" ] || ADMIN="$(env_value "$ENV_FILE" POSTGRES_USER)"
if [ -n "$POSTGRES_DB" ] && [ -n "$ADMIN" ]; then
  DB_OUT="$(dc exec -T postgres psql -X -U "$ADMIN" -d "$POSTGRES_DB" -At -F ' ' -c \
    "select (select count(*) from pg_stat_activity), current_setting('max_connections')::int, (select count(*) from pg_stat_activity where state <> 'idle' and xact_start < now() - interval '$LONG_TX_SECONDS seconds')" 2>/dev/null | tail -1)"
  set -- $DB_OUT
  if [ "$#" -eq 3 ] && is_number "$1" && is_number "$2" && is_number "$3" && [ "$2" -gt 0 ]; then
    conn_pct=$(( $1 * 100 / $2 ))
    if [ "$conn_pct" -gt "$DB_CONN_MAX_PCT" ]; then breach "db:connections:$conn_pct%"; fi
    if [ "$3" -gt 0 ]; then breach "db:long-transactions:$3"; fi
  else
    breach "db:unreadable"
  fi
else
  breach "db:settings-missing"
fi

# --- 5. Redis memory (only once a maxmemory is set; B2-2 sets it) -------------------------------
# The redis container has no REDIS_PASSWORD in its environment (compose interpolates it into the command only),
# so the password is read from .env here and sent on stdin: never on a command line or in `ps`.
REDIS_PW="$(env_value "$ENV_FILE" REDIS_PASSWORD)"
REDIS_OUT="$(printf 'AUTH %s\nINFO memory\n' "$REDIS_PW" | dc exec -T redis redis-cli 2>/dev/null | tr -d '\r')"
REDIS_PW=""
used="$(printf '%s\n' "$REDIS_OUT" | awk -F: '$1 == "used_memory" { print $2 }')"
max="$(printf '%s\n' "$REDIS_OUT" | awk -F: '$1 == "maxmemory" { print $2 }')"
if is_number "$used" && is_number "$max"; then
  if [ "$max" -gt 0 ]; then
    redis_pct=$(( used * 100 / max ))
    if [ "$redis_pct" -gt "$REDIS_MAX_PCT" ]; then breach "redis:memory:$redis_pct%"; fi
  fi
else
  breach "redis:unreadable"
fi

# --- 6. clock ------------------------------------------------------------------------------------
if command -v timedatectl >/dev/null 2>&1; then
  synced="$(timedatectl show -p NTPSynchronized --value 2>/dev/null)"
  if [ "$synced" != "yes" ]; then breach "clock:not-synchronised"; fi
fi

# --- 7. queues and outboxes (inside the worker container) ---------------------------------------
if [ "$WORKER_RUNNING" = 1 ]; then
  METRICS_OUT="$(dc exec -T worker node_modules/.bin/tsx scripts/ops/ops-metrics.ts --check 2>/dev/null)"
  METRICS_RC=$?
  if [ "$METRICS_RC" -eq 1 ]; then
    while IFS= read -r line; do
      case "$line" in ''|*[!A-Za-z0-9:._\>%/-]*) continue ;; esac
      breach "$line"
    done <<EOF
$METRICS_OUT
EOF
  elif [ "$METRICS_RC" -ne 0 ]; then
    breach "metrics:unavailable"
  fi
fi

# --- 8. Communications readiness (review fix 22 Dec 2026, finding 2) -----------------------------
# /livez never fails on an SES pause, so the containers stay "healthy"; /readyz names failing checks
# (stable codes, never values) and the sender reports workspaces paused on their own (tenantPauses).
COMM_READY_JS="fetch('http://127.0.0.1:8080/readyz').then(async r=>{const b=await r.json().catch(()=>({}));const c=Object.entries(b.codes||{}).map(([k,v])=>k+'='+v).join(',');process.stdout.write((r.ok?'ready':'not-ready')+' '+(Number(b.tenantPauses)||0)+' '+c)}).catch(()=>process.stdout.write('unreachable 0'))"
for svc in $COMM_READY_SERVICES; do
  case " $SERVICES " in *" $svc "*) ;; *) continue ;; esac
  status="$(service_status "$svc")"
  [ "${status%% *}" = "running" ] || continue
  out="$(dc --profile comm exec -T "$svc" node -e "$COMM_READY_JS" 2>/dev/null | tr -cd 'A-Za-z0-9_=,. -')"
  set -- $out
  state="${1:-unreachable}"; paused_workspaces="${2:-0}"; codes="${3:-}"
  case "$state" in
    ready) ;;
    not-ready) breach "comm:$svc:not-ready${codes:+:$codes}" ;;
    *) breach "comm:$svc:readyz-unreachable" ;;
  esac
  if is_number "$paused_workspaces" && [ "$paused_workspaces" -gt 0 ]; then breach "comm:$svc:workspaces-paused:$paused_workspaces"; fi
done

# --- restart rule (web and worker only) ----------------------------------------------------------
count_for() { awk -v s="$1" '$1 == s { print $2; exit }' "$STATE_FILE" 2>/dev/null; }
WEB_COUNT="$(count_for web)"; is_number "$WEB_COUNT" || WEB_COUNT=0
WORKER_COUNT="$(count_for worker)"; is_number "$WORKER_COUNT" || WORKER_COUNT=0
if [ "$WEB_UNHEALTHY" = 1 ]; then WEB_COUNT=$((WEB_COUNT + 1)); else WEB_COUNT=0; fi
if [ "$WORKER_UNHEALTHY" = 1 ]; then WORKER_COUNT=$((WORKER_COUNT + 1)); else WORKER_COUNT=0; fi
if [ "$WEB_COUNT" -ge "$RESTART_AFTER" ]; then
  log "web unhealthy for $WEB_COUNT checks: restarting it once"
  if dc restart web >/dev/null 2>&1; then breach "restarted:web"; else breach "restart-failed:web"; fi
  WEB_COUNT=0
fi
if [ "$WORKER_COUNT" -ge "$RESTART_AFTER" ]; then
  log "worker unhealthy for $WORKER_COUNT checks: restarting it once"
  if dc restart worker >/dev/null 2>&1; then breach "restarted:worker"; else breach "restart-failed:worker"; fi
  WORKER_COUNT=0
fi
printf 'web %s\nworker %s\n' "$WEB_COUNT" "$WORKER_COUNT" > "$STATE_FILE.tmp" && mv "$STATE_FILE.tmp" "$STATE_FILE"

# --- heartbeat -----------------------------------------------------------------------------------
if [ -z "$BREACHES" ]; then
  if curl -fsS -m 10 --retry 2 -o /dev/null "$HB_URL" >/dev/null 2>&1; then log "ok"; else log "warning: heartbeat not delivered"; fi
else
  body="$(printf '%s' "$BREACHES" | cut -c1-1000)"
  log "problems: $body"
  if ! curl -fsS -m 10 --retry 2 -o /dev/null --data-raw "$body" "$HB_URL/fail" >/dev/null 2>&1; then log "warning: failure heartbeat not delivered"; fi
fi
exit 0
