> **Existing VPS upgrades:** use [VPS_UPGRADE_2026_09.md](../../docs/VPS_UPGRADE_2026_09.md). The historical first-install/wipe instructions below are not an upgrade procedure and must not be used on the live database.

# CRM VPS Deployment

This deployment runs the CRM on a VPS with direct Postgres, a separate worker process, and Caddy as the HTTPS reverse proxy.

**For a full start-to-finish runbook** (removing a prior app, OS/firewall/SSH hardening,
DNS, first deploy, backups, rollback), see [`docs/VPS_DEPLOYMENT.md`](../../docs/VPS_DEPLOYMENT.md).
This file is the quicker reference for someone who's already done it once.

## First Setup

`cp -n` (no-clobber) is used deliberately here — this must never overwrite an existing
`deploy/vps/.env`, since it holds real secrets for both the CRM and the Unnati Vidya
website once either has been deployed. Safe to run even if you're unsure whether the file
already exists:

```bash
cd /opt/unnatify-crm
cp -n deploy/vps/.env.example deploy/vps/.env
```

Edit `deploy/vps/.env` and set:

- `APP_DOMAIN` / `API_DOMAIN`
- `ACME_EMAIL`
- `POSTGRES_PASSWORD`
- `DATABASE_URL`
- `DIRECT_DATABASE_URL`
- `JWT_SECRET`
- all cron/webhook secrets

The database host inside Docker Compose is `postgres`.

## Start

Run the image GitHub Actions published (it pulls, migrates, starts web and worker, checks
`/api/health`, and reverts if anything fails), then start the remaining services. Run deploys
inside `tmux` (`tmux new -s deploy`): a release with migrations stops web and worker while it
migrates, and a dropped SSH session would otherwise interrupt it (the script then starts the
previous version again, but tmux lets it finish). Don't deploy during the 03:00 IST backup.

```bash
deploy/vps/scripts/deploy.sh sha-xxxxxxx      # or: latest
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env up -d
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env ps
deploy/vps/scripts/healthcheck.sh
```

## Import Existing Data

For an initial restore, place a `pg_dump -Fc` backup on the VPS and run:

```bash
deploy/vps/scripts/restore-postgres.sh /absolute/path/to/supabase-or-local.dump crm
```

The target database is required. Restoring into the configured production database
(`POSTGRES_DB`) also needs `RESTORE_ALLOW_PRODUCTION_TARGET=yes`; rehearse into a scratch name first.

For SQL dumps, use `psql` manually against the `postgres` service, then run the app migration scripts if needed.

## Apply App Migrations

After restoring the base CRM schema/data, apply checked-in SQL migrations through the app image:

```bash
deploy/vps/scripts/migrate-postgres.sh
```

This runs `node scripts/db-migrate-local.js` inside the `web` image with the VPS `.env`. The script name is historical; it uses `DIRECT_DATABASE_URL` or `DATABASE_URL` and is safe for VPS Postgres.

## Worker

The `worker` service is a BullMQ worker backed by Redis. It registers repeatable jobs using `WORKER_REPEAT_MS`, consumes one-off export jobs, and executes server processors directly rather than polling app APIs:

- automations
- task reminders
- report rollup jobs
- report schedules
- communications outbox
- export file generation

The worker logs job completion/failure events:

```bash
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env logs -f worker
```

## Unnati Vidya Website

The `unnatividya-web` service is a separate Next.js app with its own Postgres database
(`UNNATIVIDYA_POSTGRES_DB`, distinct from the CRM's `POSTGRES_DB`). After the containers
are up, create its database/role and apply all of its migrations (tracked in a
`schema_migration` table, so this is safe to re-run):

```bash
deploy/vps/scripts/setup-unnatividya-db.sh
```

Then create the first CMS admin (idempotent -- safe to re-run, skips if the email already exists):

```bash
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env run --rm unnatividya-web node scripts/create-admin.js --email you@example.com --password 'a-real-password'
```

Log in at `https://<UNNATIVIDYA_DOMAIN>/admin/login`. Two-factor (email OTP via ZeptoMail) is
enabled by default for every admin this script creates.

## Backup

Nightly encrypted off-server backups and a weekly automatic restore test (phase B B1):

```bash
deploy/vps/scripts/backup-offsite.sh            # root cron, 03:00 IST: an age-encrypted set to the S3 backup bucket
deploy/vps/scripts/backup-restore-test.sh       # root cron, weekly: restore the newest set into a throwaway PostgreSQL
```

Setup (bucket, keys, `deploy/vps/.env.backup` from `backup.env.example`), cron lines, alerts and
restores: [docs/runbooks/BACKUP_AND_RESTORE.md](../../docs/runbooks/BACKUP_AND_RESTORE.md).
Rebuilding on a new server: [docs/runbooks/REBUILD_ON_NEW_HOST.md](../../docs/runbooks/REBUILD_ON_NEW_HOST.md).

`deploy/vps/scripts/backup-postgres.sh` still makes a manual on-host dump (CRM and, when
`UNNATIVIDYA_POSTGRES_DB` is set, the website) in `deploy/vps/backups`, mounted at `/backups` in
the Postgres container. Don't schedule it; the nightly path is `backup-offsite.sh`.

## Secret Files (Communications P0 group 5)

The master-key keyring and, optionally, the app-files AWS key live outside this repo in
`/opt/unnatify-secrets/crm` (root-only), mounted into web and worker only. They are switched on by
`CRM_SECRET_KEYRING_HOST_FILE` / `CRM_AWS_APP_FILES_HOST_FILE` in `deploy/vps/.env`; without those
lines nothing changes. Create, rotate, verify and restore them with `keyring-init.sh`,
`keyring-add-key.sh`, `keyring-verify.sh` and `check-upgrade-env.py`:
[docs/runbooks/SECRET_KEYS.md](../../docs/runbooks/SECRET_KEYS.md).

## Communications Service (P1, not deployed yet)

`communications-sender`, `communications-events` and `comm-redis` are in the Compose profile `comm`:
`up -d` and `deploy.sh` never start them. One image (Dockerfile target `communications`, user uid
10010) runs both roles (`COMM_ROLE`). Settings: `deploy/vps/.env.communications` (from
`communications.env.example`). Secrets: files in `/opt/unnatify-secrets/comm` switched on by the
`COMM_*_HOST_FILE` lines in `.env` (see the `secrets:` block in `docker-compose.yml` for owners,
modes and which container gets which file). With the default `COMM_SERVICE_ENABLED=false` they only
answer `/livez` and `/readyz`. Bring up / check / prove credentials (only during the P1 release):

```bash
docker compose -f docker-compose.yml --profile comm up -d --no-deps --wait comm-redis communications-events communications-sender
docker compose -f docker-compose.yml --profile comm exec communications-sender node -e "fetch('http://127.0.0.1:8080/readyz').then(r=>r.text()).then(console.log)"
docker compose -f docker-compose.yml --profile comm exec communications-sender node_modules/.bin/tsx --tsconfig apps/communications/tsconfig.json apps/communications/src/ops/credential-check.ts
```

Rotate one role's file by moving a new file over the old path, then recreate only that container
(`--profile comm up -d --no-deps --force-recreate communications-sender`); its `/readyz` shows
`stale_credentials` until then. Design and limits: `docs/communications-p1/reports/WP-1-REPORT.md`.

Signed CRM internal API (WP-3). `web` is on the internal `comm-net` network with the sender, which
calls `http://web:3000/api/internal/communications/*` (Caddy answers 404 for `/api/internal/*`
publicly). The CRM's copy of the signing keys is the file `/opt/unnatify-secrets/crm/comm_signing_keys`
(uid 1001, mode 0400, the same JSON as the sender's `signing_keys`), switched on with
`CRM_COMM_SIGNING_KEYS_HOST_FILE` in `.env` and mounted into web only. Every such route answers 404
until `COMM_INTERNAL_API_ENABLED=true` in `.env` (then recreate web). The sender's `/readyz` check
`crm_ping` proves the whole path. Deploy only the communications containers (never web or worker):

```bash
deploy/vps/scripts/deploy-communications.sh sha-1a2b3c4                 # pull; --build builds here
deploy/vps/scripts/deploy-communications.sh sha-1a2b3c4 --allow-unready crm_ping   # before the API is on
```

Details: `docs/communications-p1/reports/WP-3-REPORT.md`.

## Restore Rehearsal

The weekly `backup-restore-test.sh` is the automatic rehearsal. To check one local dump by hand,
in a disposable database that is dropped afterwards:

```bash
deploy/vps/scripts/verify-backup-restore.sh /opt/unnatify-crm/deploy/vps/backups/crm-example.dump
```

`restore-postgres.sh` takes the dump **and** the target database:

```bash
deploy/vps/scripts/restore-postgres.sh /opt/unnatify-crm/deploy/vps/backups/crm-example.dump crm_scratch
deploy/vps/scripts/restore-postgres.sh /opt/unnatify-crm/deploy/vps/backups/unnatividya-example.dump unnatividya_scratch
deploy/vps/scripts/healthcheck.sh
```

A real disaster restore into production follows the runbook (web and worker stopped,
`RESTORE_ALLOW_PRODUCTION_TARGET=yes`).

## Local Development

Local development does not require Docker:

```bash
npm install
npm run db:setup:local
npm run db:migrate:local
npm run db:seed:local
npm run dev
```


## Tenant logos and custom CRM subdomains

Tenant branding and one tenant-owned CRM subdomain per tenant have an additive migration
(`0198_tenant_branding_domains.sql`) and an opt-in environment flag,
`TENANT_CUSTOM_DOMAINS_ENABLED=false` by default. Keep APP_URL canonical. Logo uploads and
branded canonical login links do not require custom-domain activation.

Follow [Tenant branding and custom domains](../../docs/TENANT_BRANDING_AND_CUSTOM_DOMAINS.md)
for the tenant DNS wizard, Caddy permission endpoint, activation commands, acceptance and
rollback. Read [the current handoff](../../docs/TENANT_BRANDING_HANDOFF.md) for shared release
check limits before deployment. This documentation does not mean a real domain has been
connected or that the independent website needs a rebuild.
