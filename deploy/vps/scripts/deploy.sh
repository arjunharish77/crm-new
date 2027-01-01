#!/usr/bin/env bash
# Round-2 plan O4, phase B B2-4 (OPS-5): deploy a version that GitHub Actions has built, tested and
# published. Run it inside tmux (or screen): a dropped SSH session mid-migration is handled (see
# the signal trap below), but tmux lets the deploy simply finish.
#
#   deploy/vps/scripts/deploy.sh sha-1a2b3c4     # a version from the Actions run or GHCR
#   deploy/vps/scripts/deploy.sh latest          # newest build of main
#   LOCAL_IMAGE=1 deploy/vps/scripts/deploy.sh sha-1a2b3c4   # an image built on this server (no pull)
#
# 1. Pull the image. If that fails, nothing else happens.
# 2. Ask the new image which migrations are pending (scripts/check-migrations-applied.js). A DRIFT
#    entry (an applied file changed since) stops the deploy before anything changes. A FAILED entry
#    (a file that failed on an earlier run) counts as pending: the runner retries it. Recovery after
#    a failed migration: fix the migration, publish a new image and deploy it; the FAILED row is
#    replaced when the file applies.
# 3. No pending migration: stop the worker (its running jobs get up to 2 minutes; web keeps answering),
#    then start the new web and worker (a quick swap).
# 4. Pending migrations (the owner's rule, phase A HANDOFF §5):
#    a. an off-server backup first: backup-offsite.sh --label predeploy --tag <version>. If it fails,
#       or off-server backups aren't set up (.env.backup missing), the deploy stops before anything
#       is stopped. PREDEPLOY_BACKUP=local takes an on-server dump (backup-postgres.sh) instead;
#       SKIP_PREDEPLOY_BACKUP=1 skips the backup (only when one was just taken by hand);
#    b. take the backup lock (backups/.offsite.lock, the one backup-offsite.sh uses) and hold it until
#       the migration is over, so the nightly backup can't dump a half-migrated database (it fails
#       with exit 6 and alerts instead; don't deploy in the 02:30-04:00 IST backup window);
#    c. stop the worker as in 3, then web (voice-bot, ml-service and the website keep running; Caddy shows the
#       maintenance page). From here a signal (Ctrl-C, a dropped SSH session) starts the previous
#       version again instead of leaving the CRM down;
#    d. migrate with the migration login (the `migrate` compose service, whose DIRECT_DATABASE_URL
#       comes from .env.db-admin after the restricted-login release). Each file is its own
#       transaction with a lock timeout, so a failure leaves earlier files applied and the failing
#       one rolled back; the previous version is then started again (migrations only add);
#    e. start the new web and worker.
# 5. Wait for both to be healthy and check /api/health. If that fails, the previous version is
#    started again and the script exits non-zero. Unnatividya isn't touched.
#
# 1b. G5 (secret keyring): an image that ships scripts/secrets-rewrap.ts refuses to start in
#    production without the keyring file, so the deploy stops right after the pull, before anything
#    is stopped or migrated, when CRM_SECRET_KEYRING_HOST_FILE isn't set in .env (or the image can't
#    be inspected). Set it up first: docs/runbooks/SECRET_KEYS.md (keyring-init.sh).
# SKIP_MIGRATE=1 skips steps 2 and 4 entirely (used by rollback.sh).
# The deploy history line ends with migrated, no-migrations or migrations-skipped.
set -euo pipefail

VPS_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="$VPS_DIR/.env"
HISTORY="$VPS_DIR/.deploy-history"
LOCK_DIR="$VPS_DIR/backups/.offsite.lock"
DC=(docker compose -f "$VPS_DIR/docker-compose.yml" --env-file "$ENV_FILE")

VERSION="${1:-}"
if [ -z "$VERSION" ]; then
  echo "Usage: $0 <version>   e.g. sha-1a2b3c4 or latest" >&2
  exit 2
fi

current_version() { grep -E '^CRM_VERSION=' "$ENV_FILE" | tail -1 | cut -d= -f2- || true; }
env_value() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | sed -e 's/^["'"'"']//' -e 's/["'"'"']$//' || true; }
set_version() {
  local tmp; tmp="$(mktemp)"
  grep -vE '^CRM_VERSION=' "$ENV_FILE" > "$tmp" || true
  printf 'CRM_VERSION=%s\n' "$1" >> "$tmp"
  cat "$tmp" > "$ENV_FILE"; rm -f "$tmp"
}
healthy() {
  "${DC[@]}" exec -T web node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>r.json()).then(j=>{console.log(JSON.stringify(j));process.exit(j.database==='ok'&&j.redis==='ok'?0:1)}).catch(e=>{console.error(e.message);process.exit(1)})"
}

PREVIOUS="$(current_version)"
STOPPED=0
LOCK_HELD=0
release_lock() {
  if [ "$LOCK_HELD" = 1 ]; then rm -rf "$LOCK_DIR"; LOCK_HELD=0; fi
}
trap release_lock EXIT
echo "==> Deploying $VERSION (running now: ${PREVIOUS:-unknown})"

# Something failed after web/worker may have changed: start the previous version (or, if web and
# worker were stopped and there's no other version, this one) and exit non-zero.
revert() {
  trap '' INT TERM HUP
  echo "!! $1" >&2
  local target="${PREVIOUS:-$VERSION}"
  set_version "$target"
  if [ "$target" != "$VERSION" ] || [ "$STOPPED" = 1 ]; then
    echo "==> Starting web and worker again on $target" >&2
    "${DC[@]}" up -d --no-deps --wait --wait-timeout 300 web worker || echo "!! web and worker didn't come up cleanly either; check: ${DC[*]} logs --tail 100 web worker" >&2
  fi
  exit 1
}
# Something failed before anything was stopped or migrated: put the version back and exit.
abort() {
  echo "!! $1" >&2
  set_version "${PREVIOUS:-$VERSION}"
  exit 1
}

# The worker stops first, while web still answers: its running jobs get up to 120 seconds (`-t` as well as
# stop_grace_period in docker-compose.yml, because a container keeps the stop time it was created with).
# Then one line with how many jobs were running, when the worker wrote it (src/lib/server/worker-shutdown.ts).
stop_worker() {
  echo "==> Stopping the worker (running jobs get up to 2 minutes to finish)"
  "${DC[@]}" stop -t 120 worker || return 1
  local line running unfinished
  line="$("${DC[@]}" logs --no-log-prefix --tail 5 worker 2>/dev/null | grep -F '"msg":"worker.stopped"' | tail -1 || true)"
  running="$(sed -n 's/.*"running":\([0-9][0-9]*\).*/\1/p' <<< "$line")"
  unfinished="$(sed -n 's/.*"unfinished":\([0-9][0-9]*\).*/\1/p' <<< "$line")"
  if [ -n "$running" ]; then
    [ "${unfinished:-0}" = 0 ] || running="$running (not finished in time: $unfinished; the new worker starts those again)"
    echo "    Jobs running when the worker stopped: $running"
  fi
}

set_version "$VERSION"
IMAGE_REF="$(env_value CRM_IMAGE)"; IMAGE_REF="${IMAGE_REF:-unnatify-crm}:$VERSION"
if [ "${LOCAL_IMAGE:-0}" = "1" ]; then
  # Images built on this server (no registry): LOCAL_IMAGE=1 skips the pull and requires the image
  # to exist here already, e.g. built with
  #   sudo CRM_VERSION=<version> docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env build web
  echo "==> Using the locally built image $IMAGE_REF (LOCAL_IMAGE=1, no pull)"
  docker image inspect "$IMAGE_REF" > /dev/null 2>&1 \
    || abort "LOCAL_IMAGE=1 but $IMAGE_REF isn't on this server; build it first. Nothing was changed."
else
  echo "==> Pulling the image"
  "${DC[@]}" pull web worker || abort "Couldn't pull $VERSION; nothing was changed. Is the version right, and is this server logged in to ghcr.io? (For an image built on this server, use LOCAL_IMAGE=1.)"
fi

# G5: a keyring-era image needs the keyring file (step 1b above).
IMAGE_KIND="$(docker run --rm --network none --entrypoint sh "$IMAGE_REF" -c 'if [ -f scripts/secrets-rewrap.ts ]; then echo G5_IMAGE; else echo PRE_G5_IMAGE; fi' 2>/dev/null | tail -1 || true)"
case "$IMAGE_KIND" in
  G5_IMAGE)
    [ -n "$(env_value CRM_SECRET_KEYRING_HOST_FILE)" ] \
      || abort "$VERSION uses the G5 secret keyring, but CRM_SECRET_KEYRING_HOST_FILE is not set in $ENV_FILE: web and worker would refuse to start. Create the keyring first (docs/runbooks/SECRET_KEYS.md, keyring-init.sh). Nothing was changed." ;;
  PRE_G5_IMAGE) ;;
  *) abort "Couldn't inspect $IMAGE_REF to tell whether it needs the G5 secret keyring; nothing was changed." ;;
esac

MIGRATIONS="migrations-skipped"
if [ "${SKIP_MIGRATE:-0}" != "1" ]; then
  # The `migrate` service (profile ops) runs the new image with the migration login. Only when the
  # compose file has no such service AND there is no .env.db-admin (before the restricted-login
  # release) does the web service's own DIRECT_DATABASE_URL stand in, as before.
  SERVICES="$("${DC[@]}" --profile ops config --services 2>&1)" || abort "docker compose config failed; nothing was changed: $SERVICES"
  if grep -qx migrate <<< "$SERVICES"; then
    MIGRATE_SERVICE="migrate"
  elif [ -f "$VPS_DIR/.env.db-admin" ]; then
    abort ".env.db-admin exists but docker-compose.yml has no 'migrate' service, so migrations would run with the wrong login. Update the VPS checkout; nothing was changed."
  else
    MIGRATE_SERVICE="web"
    echo "    (no 'migrate' service in docker-compose.yml; using the web service's database login, which only works until the restricted-login release)"
  fi
  MIGRATE_RUN=("${DC[@]}" --profile ops run --rm --no-deps -T "$MIGRATE_SERVICE")

  echo "==> Checking the migration ledger with the new image"
  CHECK_RC=0
  CHECK_OUTPUT="$("${MIGRATE_RUN[@]}" node scripts/check-migrations-applied.js 2>&1)" || CHECK_RC=$?
  printf '%s\n' "$CHECK_OUTPUT" | sed 's/^/    /'
  if grep -Eq 'DRIFT: ' <<< "$CHECK_OUTPUT"; then
    abort "Migration ledger problem: $(grep -Eo 'DRIFT: [^ ]+' <<< "$CHECK_OUTPUT" | head -3 | tr '\n' ' ')- an applied migration file has changed since. Nothing was changed. Investigate before deploying."
  fi
  if grep -Eq 'FAILED: ' <<< "$CHECK_OUTPUT"; then
    echo "==> These failed on an earlier run and will be retried: $(grep -Eo 'FAILED: [^ ]+' <<< "$CHECK_OUTPUT" | sed 's/^FAILED: //' | tr '\n' ' ')"
  fi
  PENDING="$(grep -Eo '(PENDING|FAILED): [^ ]+' <<< "$CHECK_OUTPUT" | sed -E 's/^(PENDING|FAILED): //' || true)"
  if [ -z "$PENDING" ] && [ "$CHECK_RC" -ne 0 ]; then
    abort "Couldn't read the migration ledger (exit $CHECK_RC); nothing was changed."
  fi

  if [ -z "$PENDING" ]; then
    MIGRATIONS="no-migrations"
    echo "==> No pending migrations"
  else
    MIGRATIONS="migrated"
    echo "==> Pending migrations: $(printf '%s' "$PENDING" | tr '\n' ' ')"

    if [ "${SKIP_PREDEPLOY_BACKUP:-0}" = "1" ]; then
      echo "==> Skipping the pre-deploy backup (SKIP_PREDEPLOY_BACKUP=1)"
    else
      # The database still belongs to the running version, so the set records that version; the tag
      # names the version being deployed.
      BACKUP_TAG="$(printf '%s' "$VERSION" | tr -c 'A-Za-z0-9._-' '-' | cut -c1-40)"
      [ -z "$PREVIOUS" ] || set_version "$PREVIOUS"
      BACKUP_RC=0
      if [ -f "$VPS_DIR/.env.backup" ]; then
        echo "==> Off-server backup before migrating (predeploy, tag $BACKUP_TAG)"
        "$VPS_DIR/scripts/backup-offsite.sh" --label predeploy --tag "$BACKUP_TAG" || BACKUP_RC=$?
      elif [ "${PREDEPLOY_BACKUP:-}" = "local" ]; then
        echo "==> On-server dump before migrating (PREDEPLOY_BACKUP=local; off-server backups aren't set up)"
        "$VPS_DIR/scripts/backup-postgres.sh" || BACKUP_RC=$?
      else
        abort "Off-server backups aren't set up ($VPS_DIR/.env.backup is missing), so the pre-deploy backup can't run. Nothing was stopped. Set them up (docs/runbooks/BACKUP_AND_RESTORE.md §1), or take an on-server dump for this deploy: PREDEPLOY_BACKUP=local $0 $VERSION"
      fi
      set_version "$VERSION"
      if [ "$BACKUP_RC" -ne 0 ]; then
        abort "The pre-deploy backup failed (exit $BACKUP_RC; 6 means another backup run is active, so retry after it). Nothing was stopped or migrated."
      fi
    fi

    # The backup script released its lock when it finished; take it now and hold it through the migration.
    mkdir -p "$VPS_DIR/backups"
    mkdir "$LOCK_DIR" 2>/dev/null || abort "A backup run holds $LOCK_DIR (it started after the pre-deploy backup); retry when it has finished. Nothing was stopped or migrated."
    LOCK_HELD=1

    STOPPED=1
    trap 'revert "Interrupted by a signal; the previous version was started again. Migrations that completed stay applied."' INT TERM HUP
    stop_worker || revert "Couldn't stop the worker; nothing was migrated."
    echo "==> Stopping web for the migration (Caddy shows the maintenance page)"
    "${DC[@]}" stop web worker || revert "Couldn't stop web and worker; nothing was migrated."

    echo "==> Applying migrations"
    "${MIGRATE_RUN[@]}" node scripts/db-migrate-local.js --upgrade \
      || revert "Migrations failed; the previous version was started again on the partly migrated schema (additive migrations only). Each file is its own transaction: earlier files stay applied, the failing one was rolled back and is retried on the next deploy."
    release_lock
  fi
fi

if [ "$STOPPED" = 0 ]; then
  # Without this, `up` would stop both and start web only after the worker's last job.
  STOPPED=1
  trap 'revert "Interrupted by a signal; the previous version was started again."' INT TERM HUP
  stop_worker || revert "Couldn't stop the worker."
fi

echo "==> Starting web and worker"
"${DC[@]}" up -d --no-deps --wait --wait-timeout 300 web worker || revert "web or worker didn't become healthy. See: ${DC[*]} logs --tail 100 web worker"
trap - INT TERM HUP

echo "==> Checking /api/health"
healthy || revert "/api/health isn't healthy."

printf '%s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$VERSION" "$MIGRATIONS" >> "$HISTORY"
echo "==> Deployed $VERSION ($MIGRATIONS)"
