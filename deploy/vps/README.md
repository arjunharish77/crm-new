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
`/api/health`, and reverts if anything fails), then start the remaining services:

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
