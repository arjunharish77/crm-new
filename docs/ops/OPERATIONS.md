# Operations

How production runs: the VPS, the deploy procedure, backups and restore tests, AWS, environment files, secrets, emergency switches. Owner rules for all of this are in [../WORKING_RULES.md](../WORKING_RULES.md). Detailed step-by-step runbooks stay in [../runbooks/](../runbooks/): [BACKUP_AND_RESTORE.md](../runbooks/BACKUP_AND_RESTORE.md), [REBUILD_ON_NEW_HOST.md](../runbooks/REBUILD_ON_NEW_HOST.md), [RESTRICTED_LOGIN_RELEASE.md](../runbooks/RESTRICTED_LOGIN_RELEASE.md), [SECRET_KEYS.md](../runbooks/SECRET_KEYS.md), [MONITORING.md](../runbooks/MONITORING.md), [COMM_SES_EVENTS_DLQ.md](../runbooks/COMM_SES_EVENTS_DLQ.md) (bounces and complaints that got stuck). Steps of past releases: [PAST_RELEASES.md](PAST_RELEASES.md).

## 1. The server

- One VPS (hostname `srv1626934`), 4 vCPU / 16 GB / 200 GB NVMe (audit decision 7: keep it, upgrade later). Repo checkout at `/opt/unnatify-crm` (owned by the `deploy` user; never `sudo git`). Docker Compose v5.3.1 (≥ 2.24 needed). AWS CLI v2 installed (15 Dec 2026). Disk: 73 GB of 193 GB used after the clean-up of 25 Dec 2026 (§2.0); look with `df -h /` before a release.
- Public hosts: `app.unnatify.com` (CRM), `api.unnatify.com` (same API), `unnatividya.com` (website, separate app and database), verified tenant subdomains via on-demand TLS.
- Services and networks: see [../crm/CRM.md](../crm/CRM.md) (Containers). Caddy shows a static maintenance page when web is down; public `/api/internal/*` is 404.
- Cron (`/etc/cron.d/unnatify-crm`, root, times in UTC): nightly backup `30 21 * * *` (03:00 IST) and weekly restore test `0 23 * * 6` (Sunday 04:30 IST); logs `/var/log/unnatify-backup.log`, `/var/log/unnatify-restore-test.log` (logrotate weekly ×8). Website crons: scheduled-article publishing every 5 minutes (`deploy/vps/scripts/publish-scheduled-articles.sh`), weekly source check Monday 04:00 UTC (`weekly-unnatividya-source-check.sh`).

### 1.1 Baseline measurement (B2-1, owner, read-only)

Run before changing limits, and again after a busy day. Paste the output (it has no secrets) for the ledger.

```sh
cd /opt/unnatify-crm
free -m; nproc; df -h /; swapon --show
sudo docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}'
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T postgres psql -X -U crm_admin -d crm -At -c "show max_connections" -c "show shared_buffers" -c "select count(*) from pg_stat_activity" -c "select pg_size_pretty(pg_database_size(current_database()))"
printf 'AUTH %s\nINFO memory\n' "$(sudo grep '^REDIS_PASSWORD=' deploy/vps/.env | tail -1 | cut -d= -f2-)" | sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T redis redis-cli | grep -E '^(used_memory_human|used_memory_peak_human|maxmemory_human):'
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T postgres postgres --version
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T redis redis-server --version
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T caddy caddy version
timedatectl | grep -E 'synchronized|NTP'
```

### 1.2 Applying the limits and tuning (B2-2, owner, after the release that contains them)

`deploy.sh` restarts only web and worker. The other services pick up their new limits when recreated (the Communications containers, which already had limits, get log rotation at their next `deploy-communications.sh`); PostgreSQL and Redis restart once (a short outage, seconds): do it outside the 02:30–04:00 IST backup window, at a quiet time.

```sh
cd /opt/unnatify-crm
# pull the pinned images first: a tag that doesn't exist fails here, before anything restarts
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env pull postgres redis caddy
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env up -d --no-build
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env ps
sudo docker inspect --format '{{.Name}} {{.HostConfig.Memory}}' $(sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env ps -q)
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T postgres psql -X -U crm_admin -d crm -At -c "show shared_buffers" -c "show max_connections"
curl -fsS https://app.unnatify.com/api/health
```

### 1.3 Swap and clock sync (host, owner, once)

The 22 Dec baseline showed the clock already synchronised (NTP active), so only the swap lines are needed; install chrony only if `timedatectl` ever shows `synchronized: no`.

```sh
sudo fallocate -l 4G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-unnatify-swap.conf && sudo sysctl -p /etc/sysctl.d/99-unnatify-swap.conf
sudo apt-get install -y chrony && sudo systemctl enable --now chrony
swapon --show; timedatectl | grep synchronized
```

## 2. Deploying the CRM (owner, one step at a time)

Images are built **on the VPS** (owner never publishes to GHCR; CI publishes only when `PUBLISH_IMAGE=true`, which is off). Never deploy in the **02:30–04:00 IST** backup window. Run inside tmux, in bash, from `/opt/unnatify-crm`.

1. Commit and push from the laptop (owner, when asked: `git add -A` in `/Users/arjunh/Documents/crm/crm`), wait for CI green.
2. On the VPS, update the checkout without sudo: `git fetch origin && git reset --hard origin/main` (as `deploy`; the 16 Dec release used this after repairing root-owned `.git` objects with `chown -R deploy:deploy .git`).
3. Build the CRM image for the commit (the image tag is `unnatify-crm:${CRM_VERSION}`; web and worker share it):

   ```bash
   DC="docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env"
   V=sha-$(git rev-parse --short HEAD)
   sudo CRM_VERSION=$V $DC build web
   ```

   (This is the command given to the owner for the 21 Dec releases and the one `deploy.sh` names in its LOCAL_IMAGE comment: `sudo CRM_VERSION=$SHA docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env build web`. Check `docker images unnatify-crm` afterwards.)
   The build may use up to 6 GB of memory beside the live CRM (it needed about 4.5 GB on 28 Dec 2026; the limit is in the `Dockerfile`). Look at `free -h` first: **available** should be 7 GB or more. With less, ask before building.
4. Deploy: `sudo LOCAL_IMAGE=1 deploy/vps/scripts/deploy.sh $V`. `deploy.sh` checks the image exists locally (no pull), refuses if the G5 keyring isn't configured, asks the image which migrations are pending (DRIFT stops it), and with pending migrations takes an off-server pre-deploy backup, holds the backup lock, stops web and worker (Caddy maintenance page), migrates with `crm_owner` (`migrate` service), starts the new version, waits for health, and starts the previous version again on failure. History in `deploy/vps/.deploy-history`.
5. Read back: `curl -s https://app.unnatify.com/api/health` shows the version; paste output to the ledger.
6. After the release: any post-release steps from the module doc (for example a secrets rewrap: dry run → `--apply` → dry run) and from §2.2.

Rules learned in production:
- `sudo` is needed for build and deploy (since B2-6 `.env.db-admin` is root 600); never `sudo` for git.
- After a pull that changes the Caddyfile: validate in a throwaway container, then `sudo $DC up -d --no-deps --force-recreate caddy` (reload re-reads the old inode). Compare host and container file hashes first.
- Going back to the previous version: `sudo LOCAL_IMAGE=1 deploy/vps/scripts/rollback.sh` (without `LOCAL_IMAGE=1` it tries to download an image that exists only on the server, and stops). Roll forward only after 0186/0195/0197; `rollback.sh` is not safe across those. Never deploy an image older than G5 step 1.
- **What a stop does (since release A of January 2027, deployed 1 Jan 2027):** web closes the live connections, lets running requests finish (up to 20 s) and then exits; the worker takes no new jobs and waits up to 100 s for the running ones. Docker allows 30 s and 120 s (`stop_grace_period`). `deploy.sh` stops the worker first, while web still answers, and prints how many jobs were running and how many did not finish. Never stop them with a shorter `-t`.
- **What goes into an image build:** `.dockerignore` keeps `.env*` files, backups and logs out at every depth; `tests/docker-context.test.ts` checks it and that everything a Dockerfile copies is still there. `voice-bot` and `ml-service` build from their own folders.
- **Request sizes:** a new address that receives files must be added to both lists in the Caddyfile (`@uploads` and `@notUploads`).
- Recreate a single service to load a changed `.env`: `sudo $DC up -d --no-deps --no-build --pull never --force-recreate web` (add `worker` when it reads the same setting).
- Keep the last two images for rollback. Which version runs and which is the rollback stands in one place only: "Currently running" in the [LEDGER](../LEDGER.md#production-release-history). Old images can be removed with the owner's approval.

### 2.0 Disk clean-up after a release is accepted (25 Dec 2026)

Every release leaves a 2 GB image and its build cache on the server. On 25 Dec 2026 the disk was at 136 GB of 193 GB, nearly all of it Docker (`/var/lib/containerd`); the clean-up below brought it to 73 GB. After a release is accepted:

```bash
sudo docker images --format 'table {{.Repository}}\t{{.Tag}}\t{{.Size}}\t{{.CreatedSince}}'
sudo docker rmi unnatify-crm:sha-<each tag older than the rollback>
sudo docker builder prune --filter until=72h
df -h /
```

Keep: the running CRM image and its rollback, both `unnatify-comm` images, `vps-voice-bot` and `voice-bot-previous`, the two website images, `vps-ml-service`, the pinned `caddy`, `postgres` and `redis`, and `alpine` (the backup script uses it). `docker rmi` without `-f` refuses an image a container uses. Never run `docker volume prune` or `docker system prune --volumes` here: remove volumes only by name, after looking at what they hold.

### 2.1 Checks on the laptop before a release (25 Dec 2026)

- `npm run db:lint-migrations -- --since <the production commit>`: names, numbers, statements that remove data or lock for long; released files unchanged. A new migration that removes data, rewrites a table or builds an index on an existing table needs a comment directly above the statement: `-- migration-lint: allow <rule>: <reason>`. CI runs the same check.
- **All of CI's database job, not only its big loop.** A plain run of `scripts/*-smoke.ts` leaves out what `ci.yml` runs in steps of their own: the five checks on an empty cluster (`comm-credit-ledger-smoke`, `comm-routing-rules-smoke`, `comm-template-catalogue-smoke`, `comm-sent-snapshot-smoke`, `comm-composer-email-e2e`), `tenant-branding-smoke` in both modes, the API regression and `access-matrix-smoke`. Also `npx tsx scripts/communications-p0-isolation-check.ts --run --check-notification-ids`, which lists each table its restricted login may use: a new table that sign-in, sessions or passwords touch must be added there. And all of the first job: `node scripts/check-lockfile.js`, `npm run env:check`, `npm run db:lint-migrations`, both type checks, `npm run lint:crm`, the unit tests. Run these too before telling the owner a tree is safe to commit (steps missed on 26 Dec 2026 turned CI red twice).
- `npm run release:notes`: prints migrations, settings, scheduled jobs, new checks, CI and deploy changes, and the rollback steps that follow from them. Paste it into the LEDGER entry and add what only people know.
- Browser checks: 56 scripted checks of the screens (`scripts/ui-*.cjs`), about ten minutes, against a production build of the tree running locally with the demo workspace on its own database (never the shared development database, never production). Playwright is not part of the project; give its folder:

  ```
  CRM_UI_BASE_URL=http://localhost:<port> CRM_UI_EMAIL=<demo admin> CRM_UI_PASSWORD=<the demo password> \
  CRM_PLAYWRIGHT_MODULE=<Playwright folder> CRM_CHROMIUM_PATH=<headless browser> bash scripts/ui-smokes.sh
  ```

  One line per check and a total; exit code 0 only when nothing failed; a log and a picture of the last page for each failure. One check alone: `bash scripts/ui-smokes.sh settings-smoke`. Only local addresses are accepted. Four checks that ask the AI assistant real questions are skipped unless `CRM_UI_AI=1`; run them only for a release that changes the AI assistant (owner, 25 Dec 2026). The checks test 320 px at normal text size and 200% text at desktop width; the two are not combined (owner, 25 Dec 2026). When a check fails because the screen was changed on purpose, bring the script up to date in the same change; otherwise fix the screen.
- A paused job queue (Super Admin › Failed jobs) must be resumed before a rollback to a version older than 25 Dec 2026.

### 2.2 Steps for one release

The steps of releases that are live already (migrations 0212 to 0236, 25 Dec 2026 to 1 Jan 2027) are in [PAST_RELEASES.md](PAST_RELEASES.md). They are a record, not a procedure.

**Before every deploy**, after the pull:

- `npm run release:notes` on the laptop says what the release changes: migrations, settings, jobs, containers.
- *Did the Caddyfile change?* Check it in a throwaway container with made-up domains. It must end with "Valid configuration":

  ```bash
  sudo docker run --rm -v "$PWD/deploy/vps/caddy/Caddyfile:/etc/caddy/Caddyfile:ro" \
    -e APP_DOMAIN=app.example.com -e API_DOMAIN=api.example.com -e UNNATIVIDYA_DOMAIN=www.example.com -e ACME_EMAIL=ops@example.com \
    caddy:2.11.4-alpine caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
  ```
- *Does a migration build an index on a large table?* Look at the size of the table first; the query and the way to build the index beforehand are in [PAST_RELEASES.md](PAST_RELEASES.md), migration 0212.

**After every deploy** (`deploy.sh` restarts only web and worker; everything else is by hand):

1. `/api/health` shows the new version, and `sudo $DC ps` shows web and worker healthy.
2. `sudo $DC logs worker --since 5m`: jobs complete, none fails; new jobs of the release show up.
3. *Caddyfile changed:* recreate Caddy: `sudo $DC up -d --no-deps --no-build --pull never --force-recreate caddy`. The sites are away for a few seconds.
4. *`voice-bot/` or `ml-service/` changed:* build and restart that container (§6, "Voice-bot container release").
5. *`apps/communications/` or `packages/communication-contracts/` changed:* `deploy-communications.sh` ("Communications containers" below).
6. *`apps/unnatividya/` changed:* the website's own image and container ([UNNATIVIDYA.md](../unnatividya/UNNATIVIDYA.md#deploy)).
7. In the docs: a row in the release table of the [LEDGER](../LEDGER.md#production-release-history) and its "Currently running" line, the "Release" cells of the module docs, and in [What's new](../../src/help/articles/start/whats-new.md) the date over the changes that went out.

After a rollback and a roll-forward, run the repair of "Waiting for a reply" once more: `sudo $DC exec -T worker node_modules/.bin/tsx scripts/ops/whatsapp-waiting-repair.ts`.

**Next: release B of the January 2027 audit** (being finished on the laptop, 1 Jan 2027; two migrations, 0237 and 0238, each needing the owner's own approval for production; no new setting). CRM and Caddy; the website and the Communications containers stay as they are. Release A is live, so nothing else has to go first.

- *Before the deploy, each with its own yes, all read-only:*
  - how many repeated rows 0237 deletes (only repeats; the earliest of each visit and step stays, so the drop-off report's figures don't change):

    ```sql
    select count(*) as rows_now, count(*) - count(distinct ("formId", "sessionId", "tabId")) as repeats_to_delete from "FormProgressEvent";
    ```
  - leads longer than the guard of 0238. Not 0: shorten them first, because afterwards such a lead can't be saved:

    ```sql
    select count(*) as too_long from "Lead" where length(name) > 1000 or length(email) > 320 or length(phone) > 100 or length(company) > 1000 or length(source) > 1000;
    ```
  - workspaces without a limit for the AI assistant that spent 15 US dollars or more this month (from the deploy on they stop at 25 until an admin sets a limit):

    ```sql
    select u."tenantId", round(sum(u."estimatedCostUsd"), 2) as usd_this_month from "AiUsageLog" u left join "AiProviderSettings" s on s."tenantId" = u."tenantId" where u."createdAt" >= date_trunc('month', now()) and s."monthlySpendLimitUsd" is null group by 1 having sum(u."estimatedCostUsd") >= 15;
    ```
  - workspaces that come near 500 messages a day after form entries on a normal day (a long series of messages counts each one). WhatsApp templates and calls aren't in this figure. For a workspace it names: raise its number in Held messages & calls > Limits right after the deploy, or let its forms ask for a code:

    ```sql
    select o."tenantId", o."createdAt"::date as day, count(*)
      from "CommunicationOutbox" o
      left join "Opportunity" p on o."entityType" = 'OPPORTUNITY' and p.id = o."entityId" and p."tenantId" = o."tenantId"
     where o."createdAt" > now() - interval '30 days' and o."sourceType" in ('WORKFLOW', 'AUTOMATION', 'FIRST_CALL')
       and exists (select 1 from "FormSubmission" s where s."tenantId" = o."tenantId" and s."leadId" = coalesce(p."leadId", o."entityId") and s."createdAt" <= o."createdAt")
     group by 1, 2 having count(*) >= 250 order by 3 desc limit 20;
    ```
  - whether a timer on the server itself opens one of the timed-job addresses. They aren't reachable from outside any more; the worker runs these jobs. No output is the expected answer:

    ```bash
    crontab -l 2>/dev/null | grep -E "process-|retry-failed"; sudo grep -rE "process-|retry-failed" /etc/cron* /etc/systemd/system 2>/dev/null
    ```
- *After the pull:* check the new Caddyfile in a throwaway container (command above).
- *A migration stopped by a lock* (`lock timeout`) has changed nothing: run it again.
- *Order:* CRM image, `deploy.sh`, then recreate Caddy once.
- *What changes without anybody switching something on:* running sign-in locks end and all counters start again once; a public form asks for a code while a flood comes in; messages and calls that unproven entries set off are limited per day, and what is above waits for a person; codes by SMS and WhatsApp go to the workspace's own country only; an incoming bot call above the limits ends after one sentence; a wrong email from outside is left out instead of refusing the lead; the AI assistant has a standard monthly limit of 25 US dollars.
- *After the deploy:* `sudo $DC logs worker --since 5m` shows the new job `entries.held`. Without it nothing that waits ever ends, so web and worker always go out together (`deploy.sh` does that).
- *The firewall rule of [UNDER_ATTACK.md](../runbooks/UNDER_ATTACK.md)* (at most 200 open connections from one address) is a step of its own, on a quiet day.
- *On a rollback* both migrations can stay. Release nothing more in Held messages & calls, and wait until this answers 0, because the older version would run the rest of those automations a second time (what still waits stays where it is and goes on after the next deploy; the 72 hours go on):

  ```sql
  select count(*) from "AutomationQueue" where status in ('PENDING', 'RUNNING') and (record -> '__entryHold' ->> 'only' = 'true' or record -> '__entryHold' ->> 'waits' = 'true');
  ```

  Before going back, take the key `enquiry` out of the `settings` of every portal that has it (a production database change, its own yes): the older version can't read it and would show that portal with default settings. Backup codes for two-factor made after the deploy don't work on the older version; the codes of the app do.

### Communications containers
Deployed separately with `sudo deploy/vps/scripts/deploy-communications.sh <sha> --build` (built on the VPS from the same checkout; `--with-provisioner` includes the provisioner; `--allow-unready crm_ping` before the internal API is on). Running image: `unnatify-comm:sha-f99273c` (22 Dec 2026; previous `sha-f0458a2`). Settings in `deploy/vps/.env.communications` (from `communications.env.example`); secrets in `/opt/unnatify-secrets/comm/` (uid 10010, 0400) switched on by `COMM_*_HOST_FILE` lines in `.env`. Readiness: `readyz() { sudo $DC --profile comm exec -T "$1" node -e "fetch('http://127.0.0.1:8080/readyz').then(r=>r.text()).then(console.log)"; }`. Credential check: `apps/communications/src/ops/credential-check.ts` in the container. Every stop switch is in [§6](#61-stopping-email-narrowest-switch-first); among them `COMM_SES_SEND_MODE=off`, `COMM_TENANT_SEND_ENABLED=false`, `COMM_TENANT_DISPATCH_ENABLED=false`, platform route back to SMTP in the P1-4.7 console, per-workspace routing, the platform emergency stop.

### Website
Separate image and database; follow [../unnatividya/UNNATIVIDYA.md](../unnatividya/UNNATIVIDYA.md#deploy). Website deploys also avoid the backup window.

## 3. Backups and restore tests

- **Nightly encrypted off-server backup** (`backup-offsite.sh`, `backup` compose service, phase B B1): `globals.sql`, `crm.dump`, `unnatividya.dump`, `files-in-s3.txt` (app files are in S3 since 13 Dec 2026, protected by bucket versioning) or a files tarball in local mode, `env.age` (without the master key or signing secret), `manifest.json`; each file `age`-encrypted, uploaded with SSE-KMS to `unnatify-crm-backups-433464105528` (Object Lock governance 30 days; backup IAM user can't delete). Last 2 sets also kept in `deploy/vps/backups/staging/`.
- **Weekly automatic restore test** (`backup-restore-test.sh`) into a throwaway PostgreSQL: checks tenants/users counts, applied migrations, sealed values open with the live keyring (canary key ids `k202612`, `legacyv1`). It runs every Sunday; the result is in `/var/log/unnatify-restore-test.log` and the heartbeat in Better Stack. It took 49 s on 21 Dec 2026.
- The restore test removes its throwaway container **and its data volume** (`docker rm -f -v`, fixed 25 Dec 2026, on the server since 27 Dec 2026). `sudo docker volume ls -qf dangling=true` should list nothing (the six `vps_` volumes are never in that list while their containers exist).
- Pre-deploy backups `predeploy/<stamp>-<tag>` are taken by `deploy.sh`.
- Targets: RPO 24 h; RTO 4 h (target only — the timed rebuild rehearsal was skipped by the owner on 13 Dec 2026, risk accepted). Point-in-time recovery (WAL archiving) deferred until about 10 customers.
- Heartbeats to Better Stack (`BACKUP_HEARTBEAT_URL`, `RESTORE_HEARTBEAT_URL` in `.env.backup`) are set (22 Dec 2026); the Better Stack monitors and heartbeats are live — see [../runbooks/MONITORING.md](../runbooks/MONITORING.md).
- Not backed up on purpose: Redis, Caddy certificates, Docker images (built on the server), the keyring and other secret files, `.env.backup`, `.env.db-admin`, the `age` key, ml-service `scoring-models/` (gap: fix before model scoring is switched on).
- Details: [BACKUP_AND_RESTORE.md](../runbooks/BACKUP_AND_RESTORE.md); full rebuild: [REBUILD_ON_NEW_HOST.md](../runbooks/REBUILD_ON_NEW_HOST.md).

## 4. AWS

Account **433464105528**, region **ap-south-1**, CLI profile **`unnatify-production`** (never the laptop `default` profile, which is account 183631350701). AWS is closed for provisioning: every change needs explicit approval. Resources:
- S3: `unnatify-crm-backups-433464105528` (backups; Object Lock, SSE-KMS), `unnatify-crm-files-433464105528` (app files; versioning 30 days).
- IAM users: `unnatify-crm-backup`, `unnatify-crm-app-files`, `unnatify-prod-comm-send`, `unnatify-prod-comm-events`, `unnatify-prod-comm-provision` (+ managed policy `unnatify-prod-comm-provision-tenant-create`), `unnatify-prod-comm-send-tenant`.
- SES (production access; quota 100,000/24 h, 14/s, read 22 Dec 2026; 200,000/50 was requested 16 Dec), native tenants `unnatify-platform` and per-workspace `unnatify-prod-tenant-*`, configuration sets `unnatify-prod-platform-*` / `unnatify-prod-tenant-*-tx|-mkt`; SNS `unnatify-ses-events` (SignatureVersion 2); SQS `unnatify-ses-events-queue`, DLQs `unnatify-ses-events-dlq`, `unnatify-prod-ses-sns-dlq`; alarms → SNS `unnatify-prod-alerts` (email confirmed).
- Budget: only "My Zero-Spend Budget" (USD 1) as of 13 Dec (adjust when the alert email is chosen).
- Read-only verification: `bash deploy/aws/p1/verify-event-pipeline.sh` (see `deploy/aws/p1/README.md`).
- Key rotation: AWS access keys every 90 days (G5 Q2). Comm keys due 13 Mar 2027 (send/events) and 15 Mar 2027 (provisioner, tenant sender); reminder 3 Mar 2027. Backup and app-files keys were also created 13 Dec 2026.

### Virus scanner for files from portals (prepared 30 Dec 2026; needs the owner's yes)

Until this is done, live portals take no files; everything else works. The scanner is AWS GuardDuty Malware Protection for S3 (owner, 29 Dec 2026). Price in Mumbai: $0.1125 per GB and $0.271 per 1,000 files, the first 1 GB and 1,000 files a month free.

1. AWS console, account 433464105528, region **ap-south-1**, GuardDuty › **Malware Protection for S3** › **Enable** (under "Protected buckets"). The rest of GuardDuty isn't needed.
2. Bucket `unnatify-crm-files-433464105528`. Prefix: "Objects beginning with a specific prefix", **`portals-incoming/`**. If `FILE_STORAGE_S3_PREFIX` is set in `deploy/vps/.env`, put that in front: `<prefix>/portals-incoming/`.
3. **Tag scanned objects: Tag objects.** The CRM reads this tag; without it every file stays "Checking".
4. Service access: **Create and use a new service role**. Then **Enable**, and wait until the bucket's status is "Active".
5. IAM user `unnatify-crm-app-files`: add `s3:GetObjectTagging` for that folder. Don't give it `s3:PutObjectTagging`, so the CRM's own key can't mark a file as clean.
6. VPS, `deploy/vps/.env`: `FILE_SCANNER=guardduty`, then start web and worker again.
7. Test on staging with a normal PDF (opens after a short "Checking") and the harmless EICAR test file (is refused).

To go back: empty `FILE_SCANNER` and start web and worker again; live portals then take no files.

## 5. Environment files

| File | Where | Used by | Notes |
|---|---|---|---|
| `deploy/vps/.env` | VPS only, from `.env.example` (`cp -n`, never overwrite) | every service in Compose | `APP_DOMAIN`, `API_DOMAIN`, `ACME_EMAIL`, database URLs (restricted `crm_app`), `JWT_SECRET`, `ML_SERVICE_SECRET`, `FILE_DOWNLOAD_SIGNING_SECRET`, `CRM_SECRET_KEYRING_HOST_FILE`, `SECRET_WRITE_FORMAT=v2`, `FILE_STORAGE_DRIVER=s3` + bucket settings, `MODEL_SCORING_ENABLED` (unset/false), comm switches (`COMM_INTERNAL_API_ENABLED`, `COMM_TENANT_DISPATCH_ENABLED`, `COMM_PROVISIONING_API_ENABLED`, `COMM_CLICK_TRACKING`, `PLATFORM_AUTH_EMAIL_ROUTE`, `PLATFORM_INVITATION_EMAIL`), `COMM_*_HOST_FILE` lines, `TENANT_CUSTOM_DOMAINS_ENABLED=true` (also switches on the addresses of portals), `FILE_SCANNER` (empty until the virus scanner is set up, section 4), `SYSTEM_SMTP_*` (SMTP rollback path), Sentry DSN, voice-bot secret, website settings (`UNNATIVIDYA_*`, `GROQ_API_KEY`/`GROQ_MODEL` for the website). The master key `MARKETPLACE_SECRET_ENCRYPTION_KEY` was **removed** in G5 step 4 (it lives only in the keyring) |
| `deploy/vps/.env.communications` | VPS | comm containers | from `communications.env.example`: `COMM_SERVICE_ENABLED`, `COMM_EVENTS_ENABLED`, `COMM_SES_SEND_MODE=live`, `COMM_SES_LIVE_CONFIRM`, `COMM_DISPATCH_WORKLOADS=auth,interactive,transactional,campaign`, `COMM_TENANT_SEND_ENABLED`, `COMM_TENANT_PROVISIONING_ENABLED`, `COMM_TENANT_CONFIGURATION_SETS_ENABLED`, account/topic/queue, Reply-To (empty until `support@unnatify.com` exists) |
| `deploy/vps/.env.backup` | VPS, root 600 | `backup` service | from `backup.env.example`: bucket, backup IAM key, `age` recipient, heartbeat URLs |
| `deploy/vps/.env.db-admin` | VPS, root 600 | `migrate`, backups | from `db-admin.env.example`: `crm_admin` / `crm_owner` URLs |
| `/opt/unnatify-secrets/crm/*` | VPS, root-only folder | web, worker | `secret_keyring`, optional `aws_app_files`, `comm_signing_keys` (uid 1001) |
| `/opt/unnatify-secrets/comm/*` | VPS, root-only folder | comm containers | AWS key files with `.created` dates, DB/Redis URLs, signing keys (uid 10010) |
| `crm/.env` / `.env.local` | laptop | local dev | dev placeholders; production start refuses them (use scratch launch scripts with test values) |
| `apps/unnatividya/.env` | laptop | website dev | see website doc |
| `ml-service/.env.example` | template | ml-service dev | reads the CRM `.env` in dev |

`npm run env:check` (`scripts/check-env-documented.js`) verifies every setting the code reads is documented (72 CRM + 30 service settings on 1 Jan 2027). On the VPS, `sudo python3 deploy/vps/scripts/check-upgrade-env.py` checks secret files, modes, rotation dates (warns from day 80) and shared values without printing any value.

### Removing the old SMTP account (prepared 29 Dec 2026; needs the owner's yes, from 30 Dec 2026)

Password-reset links, invitations and two-step verification notices go through SES since 16 Dec 2026. The platform's own SMTP account (`SYSTEM_SMTP_*`) was kept for 14 days as the way back (P1 Q7). This takes it off the server. It doesn't touch the SMTP connectors of workspaces (Settings › Integrations) or the website's own email settings. Do it after the release that contains this section, outside 02:30–04:00 IST; web and worker restart, about a minute.

1. **Check first.** Both lines must say `intent`, and Platform admin › Communications › Platform email must show "Current route: SES". If not, stop here.

   ```sh
   cd /opt/unnatify-crm
   DC="docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env"
   sudo $DC exec -T web printenv PLATFORM_AUTH_EMAIL_ROUTE PLATFORM_INVITATION_EMAIL
   ```

2. **Take the lines out** (a copy of the file stays beside it, readable by root only, never in Git), and restart. The last command prints 0.

   ```sh
   sudo sed -i.before-smtp-removal -E '/^(SYSTEM_SMTP_[A-Z]+|SYSTEM_EMAIL_FROM)=/d' deploy/vps/.env
   sudo chmod 600 deploy/vps/.env.before-smtp-removal
   sudo $DC up -d --no-deps --no-build --pull never --force-recreate --wait web worker
   sudo $DC exec -T web sh -c 'env | grep -c "^SYSTEM_SMTP_"'
   ```

3. **Check after.** `curl -s https://app.unnatify.com/api/health` is ok; "Forgot password?" on the sign-in page sends you a link; the Platform email page says "SES is the only route".
4. **A few days later:** `sudo rm deploy/vps/.env.before-smtp-removal` (it holds secrets), and close the mail account or change its password at the mail provider. First make sure nothing else uses that account, such as the website.

**Way back:** put the removed lines back into `deploy/vps/.env` from the copy and repeat the restart. Don't copy the whole old file over the new one after a later deploy: it also holds the version number.

**Later, in code (needs a migration, so its own approval):** remove the SMTP branch itself and the routes `SMTP` and `SES_CANARY`, whose name is still the default of the settings row.

## 6. Emergency switches

- **Module emergency suspension** (any module, one or all tenants), even without the UI: `EMERGENCY="$DC run --rm --no-deps worker npx tsx scripts/module-emergency.ts"`; always `--dry-run` first; `--actor <active platform admin email> --reason "<incident>"`; `suspend` / `lift` restore each tenant's previous status; new tenants don't inherit a suspension (re-run). Details: [../crm/modules/platform-admin.md](../crm/modules/platform-admin.md).
- **Communications emergency stop:** Platform admin › Communications › Controls (typed confirmation, reason); platform auth mail continues.
- **Platform email route:** P1-4.7 console (SES ↔ SMTP; switching back cancels queued SES intents). Once the SMTP account is removed (section 5), SES is the only route and the console offers no other.
- **Workspace email routing:** Platform admin › Email routing (LEGACY / SES_CANARY / SES / BLOCKED). Going back to the old route is only possible within 14 days of a switch; for Unnati Vidya that closed on 29 Dec 2026.
- **Custom domains:** `TENANT_CUSTOM_DOMAINS_ENABLED=false` + recreate web.
- **Voice bots:** module off by default; disable per workspace.
- **Voice-bot container release:** `deploy.sh` does **not** rebuild the voice-bot service (its Compose entry has no image tag). After a release that changes `voice-bot/`, rebuild and restart it on its own, outside 02:30–04:00 IST: `sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env build voice-bot` then `sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env up -d --no-deps voice-bot`, then check `ps voice-bot` shows healthy. Calls in progress drop when it restarts. Rollback: put the previous release back in the checkout (the owner's usual git step) and run the same two commands. The voice-bot `/health` is internal only; the public `/voice-bot/health` 404 is expected.
- **Model scoring:** `MODEL_SCORING_ENABLED` unset (off).

### 6.1 Stopping email: narrowest switch first

Copied from the archived Communications runbooks and compared with the code on 1 Jan 2027; not rehearsed since. `DCC="$DC --profile comm"`; settings of the service are in `deploy/vps/.env.communications`, those of the CRM in `deploy/vps/.env` (edit with `sudoedit`).

**Never:** empty the SQS queue while events run; change or delete rows of routing, campaigns or the `comm` schema by hand; send a message again whose result is unknown (`UNKNOWN_ACCEPTANCE`); delete anything in AWS.

| Stops | How | What happens |
|---|---|---|
| One campaign | Campaign page: **Pause** or **Cancel** (author or admin) | Messages not yet taken are held or cancelled; what Amazon has accepted is gone |
| All campaigns of a workspace | Super Admin › Communications controls: `COMMUNICATIONS_EMAIL_CAMPAIGNS` off | Runs are held at the start and between parts |
| One workspace's email | The same screen: `COMMUNICATIONS_EMAIL` off, or Reputation › Pause | Off: waiting messages are cancelled. Pause: they wait |
| **All workspaces' email** | The same screen: **Stop** (type `STOP`, give a reason); `RESUME` starts again | Waiting messages are held; sign-in and password emails go on |
| The same, at the service | `COMM_TENANT_SEND_ENABLED=false` in `.env.communications`, then recreate `communications-sender`. Also possible: `COMM_TENANT_DISPATCH_ENABLED=false` in `.env`, then recreate web | Held, nothing reaches Amazon |
| **Every email, sign-in emails too** | `COMM_SES_SEND_MODE=off` in `.env.communications`, then `sudo $DCC up -d --no-deps --force-recreate --wait communications-sender` | Everything is held in the database. Bounces and complaints still come in |
| The sender itself | `sudo $DCC stop communications-sender` | Finishes what it has for up to 45 s |
| Everything between the CRM and the service | `COMM_INTERNAL_API_ENABLED=false` in `.env`, recreate web | The service can't fetch anything to send |
| The service's database login | `sudo deploy/vps/scripts/comm-service-role.sh --disable-login` (back: `--enable-login`) | Its connections end |
| Reading bounces and complaints | `COMM_EVENTS_ENABLED=false` in `.env.communications`, recreate `communications-events` | They wait in the queue for 7 days |
| Setting up sending domains | `COMM_TENANT_PROVISIONING_ENABLED=false`, recreate `communications-provisioner`; and `COMM_PROVISIONING_API_ENABLED=false` in `.env`, recreate web | Domains stay as they are |
| Counting opens and clicks | `COMM_CLICK_TRACKING=off` in `.env`, recreate web and worker | Links in emails already sent go on working |
| Automatic pauses for bad reputation | `COMM_REPUTATION_ENFORCE=observe` in `.env`, recreate web and worker | A pause already set needs the Super Admin |
| A leaked sending key | [SECRET_KEYS.md §5.3](../runbooks/SECRET_KEYS.md#53-the-four-email-keys-every-90-days-or-at-once-on-suspicion): deactivate it in IAM first | |
| A bad version of the service | Put the checkout on the commit of the version before, then `sudo deploy/vps/scripts/deploy-communications.sh <version before> --build --with-provisioner` | The CRM version stays |

Afterwards: `readyz` of the containers (§2), `/api/health`, the messages with an unknown result in Platform admin › Email health, and a line in the LEDGER with the time, the switch and the reason.

## 7. Monitoring

- `/api/health` (database, redis, worker, version). `deploy/vps/scripts/healthcheck.sh`.
- Sentry (hosted) for web, worker and browser: user id only, and emails, phone numbers and tokens masked in the error texts (deployed 30 Dec 2026). Alert rules: [MONITORING.md](../runbooks/MONITORING.md) section 5, set by the owner in Sentry.
- Platform admin: Module Health, Email health (heartbeats, queue ages, quota headroom, quarantine/DLQ jobs, stuck UNKNOWN/manual-decision counts, credit reconciliation, per-tenant route and reputation).
- AWS CloudWatch alarms for SES bounce/complaint rates, queue age and DLQs → email.
- **Ops check and alerts (B3-0/1/2, deployed in `f99273c` and installed 22 Dec 2026; alerts proven):** `deploy/vps/scripts/ops-check.sh` every 5 minutes from root cron; one heartbeat to Better Stack (D3) with short reasons on failure; restarts `web`/`worker` once after 3 unhealthy checks (never postgres, redis, caddy or the comm containers); app numbers from `scripts/ops/ops-metrics.ts --check` in the worker container (since 28 Dec 2026 also urgent email problems). Owner setup, install, proof and the meaning of every reason: [runbooks/MONITORING.md](../runbooks/MONITORING.md).
- **Container limits and PostgreSQL tuning (B2-2, built 22 Dec 2026, **deployed and applied** 22 Dec in `f99273c`; swap 4 GB on):** every service in `docker-compose.yml` rotates logs (10 MB × 5) and has a memory limit; PostgreSQL `mem_limit` 5g (no swap, `oom_score_adj -500`) with tuned flags (`shared_buffers=1536MB`, `max_connections=150`, …); Redis `--maxmemory 512mb --maxmemory-policy noeviction`; web/worker 2g with `NODE_OPTIONS=--max-old-space-size=1536`. Adjusted to the 22 Dec B2-1 baseline (website 1536m, voice bot 2g, PostgreSQL reservation 2g); images pinned to PostgreSQL 16.14, Redis 7.4.9 (both Redis services), Caddy 2.11.4. Applying them restarts PostgreSQL and Redis once (a short outage): see §1.2.
- Still not built (phase B B3): Caddy access logs with 180-day shipping (B3-4), breach runbook (B3-5).

## 8. Third-party setup still to provide

Items the owner provides when the related work starts. The steps are written into the module doc of that work then; the old set-up guide (archived) is out of date in many places:
- Messaging Channels: India DLT registration (SMS), SMS provider test accounts (MSG91, Gupshup, Twilio, Exotel, Kaleyra), Meta WhatsApp Cloud API app or BSP accounts.
- Payment gateways (Razorpay, Cashfree, PayU, Stripe, Juspay) test accounts.
- Platform OAuth apps for connectors (Google, Microsoft 365, Meta, LinkedIn, Google Ads, Slack, Teams/Chat, Zoom/Calendly, accounting, e-signature, storage/SSO, automation platforms) and workspace test accounts (lead sources, telephony, KYC, data quality, BI, education systems, DigiLocker).
- Voice bots: a CRM-only Groq account, Google Cloud Text-to-Speech project with a ₹1 budget alert, Azure Speech F0, Plivo India KYC and a normal-series number, and (decision 36, 22 Dec 2026) a Sarvam account with an API subscription key for bots set to hear callers with Sarvam; keys entered in the CRM (never in chat).
- Website: Search Console / Bing ownership, production Groq key, ZeptoMail.

## Older sources

`VPS_DEPLOYMENT.md` (first-install/wipe runbook, historical), `VPS_UPGRADE_2026_09.md` (9c3b95f upgrade, historical), `VPS_MODULE_EMERGENCY.md`, `SETUP_REQUIREMENTS_GUIDE.md`, `19_ENV_FILES_REFERENCE.md`, `08`–`11` VPS migration docs, `phase-b/b1`–`b3`, `PHASE_B_PLAN.md`, `communications-p1/RELEASE_RUNBOOK.md`, `communications-p2/RELEASE_RUNBOOK_P2_P3.md`, `communications-p1/p1-5-aws-runbook.md`, `deploy/vps/README.md` (kept, refreshed), memory `aws-accounts`.
